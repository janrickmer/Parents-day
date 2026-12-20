#!/usr/bin/env node
// build.mjs – baut die Seite für den eigenen Server (Caddy liefert sie dort aus einem root gehörenden Ordner aus, docs/SERVER.md).
//   node server/build.mjs --ziel <Verzeichnis> --stand <40 Hex-Zeichen>
// Ein relativer Zielpfad gilt ab dem Wurzelverzeichnis dieses Repositorys (dem Ordner über server/) – gleich, aus welchem
// Verzeichnis der Aufruf kommt. Quelle ist immer dieses Repository. Auf dem Server läuft der Bau als eigener Benutzer ohne Netz;
// root prüft den gebauten Baum danach noch einmal (nur Dateien und Verzeichnisse).
//
// Was gebaut wird:
//   - kopiert NUR index.html, 404.html, impressum.html, favicon.svg und die Ordner css/, js/, fonts/, img/ (ohne *.json – das
//     sind Angaben für die Werkzeuge, nicht für die Seite) und vendor/. Alles andere (server/, worker/, docs/, tests/,
//     package.json …) gehört nicht zur ausgelieferten Seite.
//   - verweigert Verknüpfungen (Symlinks), andere Sonderdateien und Namen mit „..“: Caddy folgt Verknüpfungen – ein eingecheckter
//     Link könnte sonst Dateien des Servers veröffentlichen.
//   - index.html: fügt direkt nach <meta charset="utf-8" /> die Markierung <meta name="parentsday-dienst" content="eigen" /> ein
//     (js/config.js schaltet damit auf den Dienst unter derselben Adresse um) und setzt connect-src auf 'self'. Steht die
//     Markierung schon in der Quelle, fehlt die Stelle zum Einfügen oder ist das Ergebnis nicht eindeutig: Abbruch.
//   - impressum.html: behält nur die Abschnitte für den eigenen Server. In der Quelle stehen sie als Kommentar
//     <!-- dienst:eigen … --> (auf GitHub Pages unsichtbar); die Abschnitte für GitHub Pages und Cloudflare stehen zwischen
//     <!-- dienst:github --> und <!-- /dienst:github --> und fallen weg.
//   - schreibt version.json: { "stand": "<Commit>" } (Gesundheitsprüfung und /v1/health zeigen ihn).
// Das Ziel entsteht erst in einem neuen Nachbarordner und wird am Ende umbenannt. Ein vorhandenes Ziel wird nur ersetzt, wenn es
// selbst ein früherer Bau ist (version.json und nur die gebauten Einträge) – sonst Abbruch, nichts wird gelöscht.
// Exit-Codes: 0 gebaut, 1 Fehler beim Bauen, 2 ungültiger Aufruf.
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Wurzel des Repositorys, in dem diese Datei liegt (Quelle des Baus) */
export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
/** Markierung für den eigenen Server – js/config.js liest sie (OWN_SERVICE) */
export const MARKER = '<meta name="parentsday-dienst" content="eigen" />';
export const FILES = ['index.html', '404.html', 'impressum.html', 'favicon.svg'];
export const DIRS = ['css', 'js', 'fonts', 'img', 'vendor'];
/** Ordner, aus denen *.json nicht mitkommt */
const WITHOUT_JSON = new Set(['img']);
const STAND_RE = /^[0-9a-f]{40}$/;
const BUILT = new Set([...FILES, ...DIRS, 'version.json']);

/** Fehler beim Bauen → Exit-Code 1 */
export class BuildError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BuildError';
  }
}
/** Ungültiger Aufruf → Exit-Code 2 */
export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

const count = (text, re) => (text.match(re) || []).length;

/* ---------- index.html ---------- */

// jede Form der Markierung zählt (auch mit anderen Anführungszeichen oder Attributen davor)
const MARKER_RE = /<meta\b[^>]*\bname\s*=\s*["']?parentsday-dienst\b/gi;
const CHARSET_RE = /^([ \t]*)<meta charset="utf-8" \/>[ \t]*(\r?\n)/gm;
const CSP_RE = /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")([^"]*)(")/gi;

/** index.html für den eigenen Server: Markierung nach der charset-Angabe, connect-src 'self'. Wirft BuildError. */
export function serverIndex(html) {
  const text = String(html);
  if (count(text, MARKER_RE) > 0) throw new BuildError('index.html enthält die Markierung „parentsday-dienst“ schon – sie darf nur beim Bauen eingefügt werden (sonst schaltete auch GitHub Pages um).');
  const anchors = count(text, CHARSET_RE);
  if (anchors !== 1) throw new BuildError(`index.html: <meta charset="utf-8" /> ${anchors ? 'steht mehrfach' : 'fehlt'} – die Markierung lässt sich nicht eindeutig einfügen.`);
  let out = text.replace(CHARSET_RE, (line, indent, nl) => `${line}${indent}${MARKER}${nl}`);
  const policies = count(out, CSP_RE);
  if (policies !== 1) throw new BuildError(`index.html: ${policies ? 'mehrere' : 'keine'} Content-Security-Policy gefunden.`);
  out = out.replace(CSP_RE, (all, start, content, end) => {
    const parts = content.split(';');
    const at = parts.map((p) => p.trim().split(/\s+/)[0]).flatMap((name, i) => (name === 'connect-src' ? [i] : []));
    if (at.length !== 1) throw new BuildError(`index.html: connect-src steht ${at.length ? 'mehrfach' : 'nicht'} in der Content-Security-Policy.`);
    const lead = /^\s*/.exec(parts[at[0]])[0];
    parts[at[0]] = `${lead}connect-src 'self'`;
    return `${start}${parts.join(';')}${end}`;
  });
  // Ergebnis prüfen: genau eine Markierung, connect-src genau 'self'
  if (count(out, MARKER_RE) !== 1) throw new BuildError('index.html: Die Markierung steht nach dem Bauen nicht genau einmal darin.');
  const csp = [...out.matchAll(CSP_RE)][0][2];
  const connect = csp.split(';').map((p) => p.trim().split(/\s+/)).find((p) => p[0] === 'connect-src');
  if (!connect || connect.length !== 2 || connect[1] !== "'self'") throw new BuildError("index.html: connect-src ist nach dem Bauen nicht 'self'.");
  return out;
}

/* ---------- impressum.html ---------- */

// Kennzeichen der Abschnitte (alles andere, was mit „<!-- dienst:“ bzw. „<!-- /dienst:“ beginnt, ist ein Fehler)
const BLOCK_TOKEN_RE = /<!--\s*\/?\s*dienst:/g;
const GITHUB_START = '<!-- dienst:github -->';
const GITHUB_END = '<!-- /dienst:github -->';
const EIGEN_START_RE = /^<!-- dienst:eigen(?=\s)/;

/**
 * impressum.html für den eigenen Server: Abschnitte <!-- dienst:github --> … <!-- /dienst:github --> fallen weg, Abschnitte
 * <!-- dienst:eigen … --> werden ausgepackt. → { html, github, eigen } (Anzahl der Abschnitte). Wirft BuildError.
 */
export function serverImpressum(html) {
  const text = String(html);
  let out = '';
  let pos = 0;
  let github = 0;
  let eigen = 0;
  BLOCK_TOKEN_RE.lastIndex = 0;
  for (let m = BLOCK_TOKEN_RE.exec(text); m; m = BLOCK_TOKEN_RE.exec(text)) {
    const at = m.index;
    if (at < pos) throw new BuildError('impressum.html: Kennzeichen „dienst:“ innerhalb eines anderen Abschnitts.');
    const line = lineOf(text, at);
    if (text.startsWith(GITHUB_START, at)) {
      const end = text.indexOf(GITHUB_END, at + GITHUB_START.length);
      if (end < 0) throw new BuildError(`impressum.html, Zeile ${line}: <!-- dienst:github --> ohne <!-- /dienst:github -->.`);
      const inner = text.slice(at + GITHUB_START.length, end);
      if (/<!--\s*\/?\s*dienst:/.test(inner)) throw new BuildError(`impressum.html, Zeile ${line}: Abschnitte dürfen nicht ineinander stehen.`);
      out += text.slice(pos, at);
      pos = end + GITHUB_END.length;
      if (text[pos] === '\n') pos += 1; // die Zeile des Endkennzeichens ganz entfernen
      else if (text.startsWith('\r\n', pos)) pos += 2;
      github += 1;
    } else if (EIGEN_START_RE.test(text.slice(at, at + 32))) {
      const start = at + '<!-- dienst:eigen'.length;
      const end = text.indexOf('-->', start);
      if (end < 0) throw new BuildError(`impressum.html, Zeile ${line}: <!-- dienst:eigen ohne -->.`);
      let inner = text.slice(start, end);
      // im Kommentar (auf GitHub Pages unsichtbar) darf nichts stehen, was ihn früher beendet oder verschachtelt
      if (/<!--|--!>|dienst:/.test(inner)) throw new BuildError(`impressum.html, Zeile ${line}: Im Abschnitt <!-- dienst:eigen … --> stehen „<!--“, „--!>“ oder ein weiteres Kennzeichen.`);
      inner = inner.replace(/^(\r?\n|[ \t])/, '').replace(/(\r?\n|[ \t])$/, '');
      if (!inner.trim()) throw new BuildError(`impressum.html, Zeile ${line}: leerer Abschnitt <!-- dienst:eigen -->.`);
      out += text.slice(pos, at) + inner;
      pos = end + 3;
      eigen += 1;
    } else {
      throw new BuildError(`impressum.html, Zeile ${line}: unbekanntes oder falsch geschriebenes Kennzeichen „dienst:“ (erlaubt: <!-- dienst:github -->, <!-- /dienst:github -->, <!-- dienst:eigen … -->).`);
    }
    BLOCK_TOKEN_RE.lastIndex = pos;
  }
  out += text.slice(pos);
  if (!eigen) throw new BuildError('impressum.html enthält keinen Abschnitt <!-- dienst:eigen … --> – der eigene Server bräuchte eigene Angaben.');
  if (/dienst:(github|eigen)/.test(out)) throw new BuildError('impressum.html: Nach dem Bauen steht noch ein Kennzeichen „dienst:“ darin.');
  return { html: out, github, eigen };
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

/* ---------- Dateien ---------- */

/* reguläre Datei lesen – nie über eine Verknüpfung (O_NOFOLLOW), nur eine echte Datei (fstat) */
function readRegular(path, label) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK || 0));
  } catch (err) {
    if (err?.code === 'ELOOP') throw new BuildError(`${label} ist eine Verknüpfung (Symlink) – nicht erlaubt.`);
    if (err?.code === 'ENOENT') throw new BuildError(`${label} fehlt.`);
    throw new BuildError(`${label} lässt sich nicht lesen (${err?.code || 'Fehler'}).`);
  }
  try {
    if (!fstatSync(fd).isFile()) throw new BuildError(`${label} ist keine gewöhnliche Datei – nicht erlaubt.`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function checkName(name, label) {
  if (name.includes('..') || name.includes('/') || name.includes('\\') || name.includes('\0')) throw new BuildError(`${label}: Name mit „..“ oder Pfadzeichen – nicht erlaubt.`);
}

/* Ordner rekursiv kopieren: nur Verzeichnisse und gewöhnliche Dateien */
function copyTree(src, dst, rel, { withoutJson }) {
  const st = lstatSync(src, { throwIfNoEntry: false });
  if (!st) throw new BuildError(`${rel}/ fehlt.`);
  if (st.isSymbolicLink()) throw new BuildError(`${rel} ist eine Verknüpfung (Symlink) – nicht erlaubt.`);
  if (!st.isDirectory()) throw new BuildError(`${rel} ist kein Verzeichnis.`);
  mkdirSync(dst, { mode: 0o755 });
  let files = 0;
  for (const entry of readdirSync(src, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const label = `${rel}/${entry.name}`;
    checkName(entry.name, label);
    const from = join(src, entry.name);
    const to = join(dst, entry.name);
    if (entry.isSymbolicLink()) throw new BuildError(`${label} ist eine Verknüpfung (Symlink) – nicht erlaubt.`);
    if (entry.isDirectory()) {
      files += copyTree(from, to, label, { withoutJson });
    } else if (entry.isFile()) {
      if (withoutJson && entry.name.toLowerCase().endsWith('.json')) continue;
      writeFileSync(to, readRegular(from, label), { flag: 'wx', mode: 0o644 });
      files += 1;
    } else {
      throw new BuildError(`${label} ist weder Datei noch Verzeichnis – nicht erlaubt.`);
    }
  }
  return files;
}

/* Ein vorhandenes Ziel darf nur ein früherer Bau sein */
function previousBuild(target) {
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (!st) return false;
  if (st.isSymbolicLink() || !st.isDirectory()) throw new BuildError(`Das Ziel ${target} ist kein Verzeichnis (oder eine Verknüpfung) – nichts geändert.`);
  const entries = readdirSync(target);
  if (!entries.length) return true;
  if (!entries.includes('version.json') || entries.some((e) => !BUILT.has(e))) {
    throw new BuildError(`Das Ziel ${target} ist kein früherer Bau (version.json fehlt oder es enthält andere Einträge) – nichts geändert.`);
  }
  return true;
}

const inside = (child, parent) => {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};

/**
 * Baut die Seite. source: Repository (Vorgabe: dieses), target: Zielverzeichnis, stand: 40 Hex-Zeichen.
 * → { target, stand, files } (Anzahl kopierter Dateien ohne version.json). Wirft UsageError bzw. BuildError.
 */
export function buildSite({ source = REPO_ROOT, target, stand }) {
  if (typeof stand !== 'string' || !STAND_RE.test(stand)) throw new UsageError('--stand braucht den Commit als 40 Hex-Zeichen (Kleinbuchstaben).');
  if (typeof target !== 'string' || !target) throw new UsageError('--ziel fehlt.');
  const src = realpathSync(source);
  const dst = resolve(src, target);
  // nicht in die Quelle hinein bauen und die Quelle nicht ersetzen
  if (inside(src, dst)) throw new BuildError('Das Ziel darf nicht das Repository selbst oder ein Ordner darüber sein.');
  for (const d of DIRS) if (inside(dst, join(src, d))) throw new BuildError(`Das Ziel darf nicht in ${d}/ liegen (der Ordner wird mitkopiert).`);
  for (const f of FILES) if (dst === join(src, f)) throw new BuildError(`Das Ziel darf nicht ${f} sein.`);

  const replace = previousBuild(dst);
  mkdirSync(dirname(dst), { recursive: true });
  const tmp = mkdtempSync(join(dirname(dst), `.${basename(dst)}.bau-`));
  let files = 0;
  try {
    for (const f of FILES) {
      checkName(f, f);
      let data = readRegular(join(src, f), f);
      if (f === 'index.html') data = Buffer.from(serverIndex(data.toString('utf8')), 'utf8');
      if (f === 'impressum.html') data = Buffer.from(serverImpressum(data.toString('utf8')).html, 'utf8');
      writeFileSync(join(tmp, f), data, { flag: 'wx', mode: 0o644 });
      files += 1;
    }
    for (const d of DIRS) files += copyTree(join(src, d), join(tmp, d), d, { withoutJson: WITHOUT_JSON.has(d) });
    writeFileSync(join(tmp, 'version.json'), `${JSON.stringify({ stand })}\n`, { flag: 'wx', mode: 0o644 });
    // mkdtemp legt 0700 an – die gebaute Seite ist für alle lesbar (root setzt die Rechte auf dem Server ohnehin neu)
    chmodSync(tmp, 0o755);
    if (replace) rmSync(dst, { recursive: true, force: true });
    renameSync(tmp, dst);
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  return { target: dst, stand, files };
}

/* ---------- Befehlszeile ---------- */

/** --ziel <Verzeichnis> --stand <Commit> (auch --name=Wert) → { ziel, stand }. Wirft UsageError (nennt nie einen Wert). */
export function parseBuildArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    const m = /^--(ziel|stand)(?:=(.*))?$/.exec(a);
    if (!m) {
      const name = /^--[A-Za-z][\w-]{0,30}/.exec(a);
      throw new UsageError(`Unbekannter Parameter: ${name ? name[0] : '(ein Wert ohne Parameternamen)'} (erlaubt: --ziel, --stand).`);
    }
    if (m[1] in out) throw new UsageError(`Parameter --${m[1]} doppelt angegeben.`);
    const v = m[2] !== undefined ? m[2] : argv[++i];
    if (v === undefined || v === '' || String(v).startsWith('--')) throw new UsageError(`Parameter --${m[1]} braucht einen Wert.`);
    out[m[1]] = String(v);
  }
  if (!out.ziel) throw new UsageError('--ziel fehlt.');
  if (!out.stand) throw new UsageError('--stand fehlt.');
  return out;
}

/* als Programm aufgerufen? (Node löst Verknüpfungen des Hauptmoduls auf – deshalb beide Pfade echt vergleichen) */
function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    const { ziel, stand } = parseBuildArgs(process.argv.slice(2));
    const result = buildSite({ target: ziel, stand });
    console.log(`ParentsDay gebaut: ${result.files} Dateien und version.json in ${result.target} (Stand ${stand.slice(0, 12)})`);
  } catch (err) {
    const known = err instanceof BuildError || err instanceof UsageError;
    console.error(`Bauen gescheitert: ${known ? err.message : `${err?.name || 'Fehler'}${err?.code ? ` (${err.code})` : ''}`}`);
    process.exit(err instanceof UsageError ? 2 : 1);
  }
}
