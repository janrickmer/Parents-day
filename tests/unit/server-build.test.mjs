// server/build.mjs: Markierung und connect-src in index.html, Abschnitte von impressum.html, nur die erlaubten Dateien,
// keine Verknüpfungen (Symlinks), Sonderdateien oder Namen mit „..“, Ziel nur ersetzen, wenn es ein früherer Bau ist, Exit-Codes.
// Gebaut wird aus einer Kopie der Seite in einem temporären Verzeichnis – nie im Repository selbst.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSite, serverIndex, serverImpressum, parseBuildArgs, BuildError, UsageError, MARKER, FILES, DIRS } from '../../server/build.mjs';
import { MAILBOX_URL, OWN_SERVICE } from '../../js/config.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const BUILD = path.join(ROOT, 'server/build.mjs');
const STAND = 'ab'.repeat(20);
const INDEX = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const IMPRESSUM = fs.readFileSync(path.join(ROOT, 'impressum.html'), 'utf8');

const dirs = [];
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-bau-test-'));
  dirs.push(d);
  return d;
}
/** Kopie der Seite (nur was gebaut wird) und server/build.mjs in einem neuen Verzeichnis → Pfad */
function sourceCopy() {
  const src = path.join(tmp(), 'repo');
  fs.mkdirSync(path.join(src, 'server'), { recursive: true });
  for (const f of FILES) fs.copyFileSync(path.join(ROOT, f), path.join(src, f));
  for (const d of DIRS) fs.cpSync(path.join(ROOT, d), path.join(src, d), { recursive: true });
  fs.copyFileSync(BUILD, path.join(src, 'server/build.mjs'));
  fs.writeFileSync(path.join(src, 'package.json'), '{"type":"module"}\n');
  return src;
}
function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p, base) : [path.relative(base, p)];
  });
}
function cspOf(html) {
  const content = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html)[1];
  return Object.fromEntries(
    content
      .split(';')
      .map((p) => p.trim().split(/\s+/))
      .filter((p) => p[0])
      .map(([n, ...v]) => [n, v]),
  );
}
/** sichtbarer Text (ohne Kommentare und Tags) – grob wie im Browser */
const visible = (html) =>
  html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
const leftovers = (dir) => fs.readdirSync(dir).filter((n) => n.includes('.bau-'));

/* ---------- index.html ---------- */

test('index.html: Markierung direkt nach der charset-Angabe, connect-src nur noch \'self\', sonst unverändert', () => {
  const out = serverIndex(INDEX);
  assert.equal(out.split(MARKER).length, 2, 'genau eine Markierung');
  assert.match(out, /^ {4}<meta charset="utf-8" \/>\n {4}<meta name="parentsday-dienst" content="eigen" \/>\n/m);
  const before = cspOf(INDEX);
  const csp = cspOf(out);
  assert.deepEqual(csp['connect-src'], ["'self'"]);
  assert.deepEqual({ ...csp, 'connect-src': null }, { ...before, 'connect-src': null }, 'alle anderen Angaben der CSP bleiben');
  // außer Markierung und connect-src kein Unterschied
  assert.equal(out.replace(`    ${MARKER}\n`, '').replace("connect-src 'self';", ''), INDEX.replace(/connect-src [^;]*;/, ''));
  // Repository (GitHub Pages): keine Markierung, workers.dev in connect-src, MAILBOX_URL dorthin
  assert.ok(!/name="parentsday-dienst"/.test(INDEX));
  assert.equal(OWN_SERVICE, false);
  assert.equal(MAILBOX_URL, 'https://parentsday-briefkasten.feindt.workers.dev');
  assert.ok(before['connect-src'].includes(MAILBOX_URL));
});

test('index.html: Markierung schon vorhanden, Stelle fehlt oder doppelt, CSP fehlt oder unklar → Abbruch', () => {
  const doubled = serverIndex(INDEX);
  assert.throws(() => serverIndex(doubled), (e) => e instanceof BuildError && /schon/.test(e.message));
  assert.throws(() => serverIndex(INDEX.replace('<meta charset="utf-8" />', `<meta charset="utf-8" />\n    <meta content="eigen" name='parentsday-dienst'>`)), BuildError);
  assert.throws(() => serverIndex(INDEX.replace('<meta charset="utf-8" />', '<meta charset="UTF-8">')), (e) => e instanceof BuildError && /fehlt/.test(e.message));
  assert.throws(() => serverIndex(INDEX.replace('<meta charset="utf-8" />\n', '<meta charset="utf-8" />\n<meta charset="utf-8" />\n')), (e) => e instanceof BuildError && /mehrfach/.test(e.message));
  assert.throws(() => serverIndex(INDEX.replace(/<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/, '')), (e) => e instanceof BuildError && /keine Content-Security-Policy/.test(e.message));
  assert.throws(() => serverIndex(INDEX.replace("connect-src 'self'", "connect-src 'self'; connect-src 'self'")), (e) => e instanceof BuildError && /mehrfach/.test(e.message));
  assert.throws(() => serverIndex(INDEX.replace(/connect-src [^;]*;/, '')), (e) => e instanceof BuildError && /connect-src/.test(e.message));
});

/* ---------- impressum.html ---------- */

test('impressum.html: auf GitHub Pages nur die bisherigen Angaben sichtbar, gebaut nur die für den eigenen Server', () => {
  const pages = visible(IMPRESSUM);
  assert.match(pages, /2\. Aufruf der Website \(GitHub Pages\)/);
  assert.match(pages, /4\. Digitaler Briefkasten und Cloud-Sicherung \(Cloudflare\)/);
  assert.match(pages, /spätestens drei Tage nach dem letzten Versuch/);
  assert.match(pages, /Stand: Oktober 2026/);
  assert.doesNotMatch(pages, /IONOS|26 Stunden|vier Wochen|eigener Server|Dezember 2026/);

  const { html, github, eigen } = serverImpressum(IMPRESSUM);
  assert.ok(github >= 5 && eigen >= 5, `Abschnitte: ${github} für GitHub Pages, ${eigen} für den eigenen Server`);
  assert.doesNotMatch(html, /dienst:/);
  const own = visible(html);
  assert.doesNotMatch(own, /Cloudflare|GitHub|workers\.dev|USA|Data Privacy Framework|drei Tage/);
  assert.match(own, /2\. Aufruf der Website \(eigener Server bei IONOS\)/);
  assert.match(own, /IONOS SE, Elgendorfer Str\. 57, 56410 Montabaur, Deutschland/);
  assert.match(own, /Rechenzentrum in Berlin/);
  assert.match(own, /Ein Zugriffsprotokoll wird nicht geführt/);
  assert.match(own, /AES-256-GCM/);
  assert.match(own, /spätestens 26 Stunden nach dem letzten Versuch gelöscht/);
  assert.match(own, /bis zu vier Wochen enthalten sein/);
  assert.match(own, /Stand: Dezember 2026/);
  // gleiche Gliederung: Überschriften 1–7 je einmal, Impressum und Rechte unverändert
  assert.deepEqual([...html.matchAll(/<h3>(\d)\./g)].map((m) => m[1]), ['1', '2', '3', '4', '5', '6', '7']);
  assert.deepEqual([...IMPRESSUM.replace(/<!-- dienst:eigen[\s\S]*?-->/g, '').matchAll(/<h3>(\d)\./g)].map((m) => m[1]), ['1', '2', '3', '4', '5', '6', '7']);
  for (const kept of ['Angaben gemäß § 18 Abs. 1 Medienstaatsvertrag', 'Widerspruchsrecht', 'Art. 22 DSGVO']) assert.ok(own.includes(kept), kept);
  // keine Leerzeilen-Reste der entfernten Abschnitte
  assert.doesNotMatch(html, /\n\s*\n\s*\n/);
});

test('impressum.html: fehlerhafte Abschnitte → Abbruch', () => {
  const page = (body) => `<!doctype html>\n<p>A</p>\n${body}\n<p>Z</p>\n`;
  const ok = page('<!-- dienst:github -->\n<p>G</p>\n<!-- /dienst:github -->\n<!-- dienst:eigen\n<p>E</p>\n-->');
  assert.equal(serverImpressum(ok).html, '<!doctype html>\n<p>A</p>\n<p>E</p>\n<p>Z</p>\n');
  // innerhalb einer Zeile
  assert.equal(serverImpressum('<p>bei <!-- dienst:github -->Cloudflare<!-- /dienst:github --><!-- dienst:eigen dem Server --> ab</p>').html, '<p>bei dem Server ab</p>');
  const bad = [
    ['<!-- dienst:github -->\n<p>G</p>\n<!-- dienst:eigen\n<p>E</p>\n-->', /ohne <!-- \/dienst:github -->|ineinander/],
    ['<!-- dienst:github -->\n<!-- dienst:github -->\n<!-- /dienst:github -->\n<!-- dienst:eigen <p>E</p> -->', /ineinander/],
    ['<!-- /dienst:github -->\n<!-- dienst:eigen <p>E</p> -->', /unbekanntes/],
    ['<!-- dienst:pages -->\n<!-- dienst:eigen <p>E</p> -->', /unbekanntes/],
    ['<!--dienst:eigen <p>E</p> -->', /unbekanntes/],
    ['<!-- dienst:eigen\n<p>E <!-- x --> </p>\n-->', /<!--/],
    ['<!-- dienst:eigen\n<p>E --!> F</p>\n-->', /--!>/],
    ['<!-- dienst:eigen\n<p>E</p>', /ohne -->/],
    ['<!-- dienst:eigen   -->', /leerer/],
    ['<!-- dienst:github -->\n<p>G</p>\n<!-- /dienst:github -->', /keinen Abschnitt <!-- dienst:eigen/],
  ];
  for (const [body, re] of bad) assert.throws(() => serverImpressum(page(body)), (e) => e instanceof BuildError && re.test(e.message), body);
});

/* ---------- Bau ---------- */

test('Bau: nur die erlaubten Dateien (ohne img/*.json), version.json, Markierung und Server-Impressum', () => {
  const src = sourceCopy();
  fs.mkdirSync(path.join(src, 'docs'));
  fs.writeFileSync(path.join(src, 'docs/geheim.md'), 'nicht ausliefern');
  const target = path.join(tmp(), 'public');
  const result = buildSite({ source: src, target, stand: STAND });
  assert.equal(result.target, target);
  assert.deepEqual(fs.readdirSync(target).sort(), [...FILES, ...DIRS, 'version.json'].sort());
  assert.equal(fs.readFileSync(path.join(target, 'version.json'), 'utf8'), `{"stand":"${STAND}"}\n`);
  const files = walk(target);
  assert.equal(result.files, files.length - 1);
  assert.ok(!files.some((f) => f.endsWith('.json') && f !== 'version.json'), 'keine Werkzeug-JSON');
  assert.ok(files.includes(path.join('img', 'start', 'flur.webp')));
  assert.ok(files.includes(path.join('vendor', 'jspdf.umd.min.js')));
  assert.ok(!files.some((f) => /^(server|docs|worker|tests)\b|package\.json/.test(f)));
  // Dateien unverändert – außer index.html und impressum.html
  for (const f of ['404.html', 'favicon.svg', 'js/config.js', 'js/app.js', 'css/base.css']) assert.ok(fs.readFileSync(path.join(target, f)).equals(fs.readFileSync(path.join(src, f))), f);
  assert.equal(fs.readFileSync(path.join(target, 'index.html'), 'utf8'), serverIndex(INDEX));
  assert.equal(fs.readFileSync(path.join(target, 'impressum.html'), 'utf8'), serverImpressum(IMPRESSUM).html);
  assert.equal(fs.statSync(target).mode & 0o777, 0o755, 'gebaute Seite lesbar');
  // nur Dateien und Verzeichnisse
  const special = [];
  (function check(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) check(path.join(d, e.name));
      else if (!e.isFile()) special.push(e.name);
    }
  })(target);
  assert.deepEqual(special, []);
  assert.deepEqual(leftovers(path.dirname(target)), []);
});

test('Bau: Verknüpfungen, Sonderdateien und Namen mit „..“ werden verweigert – es entsteht nichts', () => {
  const cases = [
    ['Datei-Verknüpfung in js/', (src) => fs.symlinkSync('/etc/passwd', path.join(src, 'js/passwort.js')), /js\/passwort\.js ist eine Verknüpfung/],
    ['Verzeichnis-Verknüpfung in img/', (src) => fs.symlinkSync('/etc', path.join(src, 'img/etc')), /img\/etc ist eine Verknüpfung/],
    ['Verknüpfung als Ordner', (src) => {
      fs.renameSync(path.join(src, 'vendor'), path.join(src, 'vendor-echt'));
      fs.symlinkSync(path.join(src, 'vendor-echt'), path.join(src, 'vendor'));
    }, /vendor ist eine Verknüpfung/],
    ['Verknüpfung als Datei', (src) => {
      fs.rmSync(path.join(src, 'favicon.svg'));
      fs.symlinkSync('/etc/hostname', path.join(src, 'favicon.svg'));
    }, /favicon\.svg ist eine Verknüpfung/],
    ['Verknüpfung als index.html', (src) => {
      fs.renameSync(path.join(src, 'index.html'), path.join(src, 'echt.html'));
      fs.symlinkSync(path.join(src, 'echt.html'), path.join(src, 'index.html'));
    }, /index\.html ist eine Verknüpfung/],
    ['Name mit ..', (src) => fs.writeFileSync(path.join(src, 'css/a..b.css'), ''), /„\.\.“/],
    ['Pipe (FIFO)', (src) => spawnSync('mkfifo', [path.join(src, 'fonts/rohr')]), /fonts\/rohr ist weder Datei noch Verzeichnis/],
  ];
  for (const [label, prepare, re] of cases) {
    const src = sourceCopy();
    prepare(src);
    const out = tmp();
    const target = path.join(out, 'public');
    assert.throws(() => buildSite({ source: src, target, stand: STAND }), (e) => e instanceof BuildError && re.test(e.message), label);
    assert.deepEqual(fs.readdirSync(out), [], `${label}: kein Ziel, keine Reste`);
  }
});

test('Bau: Ziel nur ersetzen, wenn es ein früherer Bau ist; nie in die Quelle hinein', () => {
  const src = sourceCopy();
  const out = tmp();
  const target = path.join(out, 'public');
  buildSite({ source: src, target, stand: STAND });
  fs.writeFileSync(path.join(target, 'js/alt.js'), 'alt');
  buildSite({ source: src, target, stand: 'cd'.repeat(20) });
  assert.ok(!fs.existsSync(path.join(target, 'js/alt.js')), 'früherer Bau ersetzt');
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'version.json'))).stand, 'cd'.repeat(20));
  assert.deepEqual(leftovers(out), []);
  // leeres Verzeichnis ist in Ordnung
  const empty = path.join(out, 'leer');
  fs.mkdirSync(empty);
  buildSite({ source: src, target: empty, stand: STAND });
  // fremdes Verzeichnis bleibt unberührt
  const foreign = path.join(out, 'fremd');
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, 'wichtig.txt'), 'bleibt');
  assert.throws(() => buildSite({ source: src, target: foreign, stand: STAND }), (e) => e instanceof BuildError && /kein früherer Bau/.test(e.message));
  assert.equal(fs.readFileSync(path.join(foreign, 'wichtig.txt'), 'utf8'), 'bleibt');
  // früherer Bau mit zusätzlichem Eintrag zählt nicht als Bau
  fs.writeFileSync(path.join(target, 'notiz.txt'), 'x');
  assert.throws(() => buildSite({ source: src, target, stand: STAND }), /kein früherer Bau/);
  // Verknüpfung als Ziel
  const link = path.join(out, 'verweis');
  fs.symlinkSync(empty, link);
  assert.throws(() => buildSite({ source: src, target: link, stand: STAND }), /Verknüpfung/);
  // Quelle selbst, ein Ordner darüber, ein mitkopierter Ordner
  assert.throws(() => buildSite({ source: src, target: src, stand: STAND }), /Repository selbst/);
  assert.throws(() => buildSite({ source: src, target: path.dirname(src), stand: STAND }), /Repository selbst/);
  assert.throws(() => buildSite({ source: src, target: path.join(src, 'js/public'), stand: STAND }), /nicht in js\//);
  assert.ok(!fs.existsSync(path.join(src, 'js/public')));
  // relativer Pfad gilt ab der Quelle
  buildSite({ source: src, target: 'public', stand: STAND });
  assert.ok(fs.existsSync(path.join(src, 'public/version.json')));
  // ungültiger Stand
  for (const stand of [undefined, '', 'abc', 'AB'.repeat(20), `${STAND}0`]) assert.throws(() => buildSite({ source: src, target: path.join(out, 'x'), stand }), UsageError);
});

test('Befehlszeile: Exit 0 gebaut, 1 Fehler beim Bauen (doppelte Markierung), 2 ungültiger Aufruf – ohne Werte in der Meldung', () => {
  assert.deepEqual(parseBuildArgs(['--ziel', 'public', `--stand=${STAND}`]), { ziel: 'public', stand: STAND });
  assert.throws(() => parseBuildArgs(['--ziel', 'public']), /--stand fehlt/);
  assert.throws(() => parseBuildArgs(['--ziel', 'a', '--ziel', 'b', '--stand', STAND]), /doppelt/);

  const src = sourceCopy();
  const run = (...args) => spawnSync(process.execPath, [path.join(src, 'server/build.mjs'), ...args], { cwd: os.tmpdir(), encoding: 'utf8' });
  const ok = run('--ziel', 'public', '--stand', STAND);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /ParentsDay gebaut: \d+ Dateien und version\.json in .*public \(Stand abababababab\)/);
  assert.ok(fs.existsSync(path.join(src, 'public/index.html')), 'relativ zum Repository, nicht zum Arbeitsverzeichnis');

  // index.html mit Markierung → Exit 1, nichts gebaut
  fs.writeFileSync(path.join(src, 'index.html'), serverIndex(INDEX));
  const doubled = run('--ziel', 'public2', '--stand', STAND);
  assert.equal(doubled.status, 1);
  assert.match(doubled.stderr, /Bauen gescheitert: index\.html enthält die Markierung „parentsday-dienst“ schon/);
  assert.ok(!fs.existsSync(path.join(src, 'public2')));

  const usage = run('--ziel', 'x', '--stand', 'GEHEIM-123');
  assert.equal(usage.status, 2);
  assert.ok(!usage.stderr.includes('GEHEIM-123'));
  const unknown = run('--passwort=GEHEIM-456');
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unbekannter Parameter: --passwort/);
  assert.ok(!unknown.stderr.includes('GEHEIM-456'));
});
