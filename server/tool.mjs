#!/usr/bin/env node
// tool.mjs – Werkzeuge für die Datenbank des eigenen Servers (docs/SERVER.md). Alle Befehle außer „last“ brauchen den gestoppten
// Dienst: Sie nehmen die Sperrdatei laeuft.pid im Datenverzeichnis (läuft ParentsDay noch, verweigern sie die Arbeit).
//
//   node server/tool.mjs pruefen        --daten <Verzeichnis> --umgebung <Datei> [--stand <stand.json>]
//        Kennung des Schutzes, PRAGMA integrity_check, jeder versiegelte Wert öffnet sich; mit --stand zusätzlich die Zahlen
//        gegen den Stand bei Cloudflare (server/migrate.mjs abholen stand) – nach dem Umzug, bevor der Dienst startet.
//   node server/tool.mjs versiegeln     --daten <Verzeichnis> --umgebung <Datei>
//        Schlüsselwechsel PD_SEAL_KEYS: neuen Schlüssel hinten anhängen → versiegeln (alles mit dem neuen) → alten entfernen.
//   node server/tool.mjs neu-indizieren --daten <Verzeichnis> --umgebung <Datei>
//        Schlüsselwechsel PD_INDEX_KEYS: neuen Schlüssel hinten anhängen → neu-indizieren. Jede gespeicherte Kennung bekommt einen
//        HMAC mit dem neuen Schlüssel dazu (die Kette idx wird weitergerechnet), alles, dessen Kontext eine Kennung enthält, wird
//        neu versiegelt, die Zähler werden gelöscht – in EINER Transaktion. Den alten Schlüssel NICHT entfernen (die Kette braucht ihn).
//   node server/tool.mjs last           [--umgebung <Datei>] [--ordner <Verzeichnis>]
//        Lasttest in einem eigenen temporären Ordner mit Wegwerf-Schlüsseln: füllt einen Briefkasten bis MAX_BOX_BYTES mit
//        Rückmeldungen größter Länge, ruft ihn ab und gibt eine JSON-Zeile aus (Speicher des Dienstes, Dauer). Rührt keine echten
//        Daten an.
// Ausgabe: eine JSON-Zeile nur mit Zahlen (stdout); Meldungen (stderr) nennen nie einen Schlüssel oder gespeicherten Wert.
// Exit-Codes: 0 in Ordnung, 1 Abweichung oder Fehler, 2 ungültige Angaben, 3 Schutzprüfung gescheitert (Schlüssel fehlen oder
// passen nicht, ein Wert öffnet sich nicht).
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createProtection, newKey, ProtectionError, CANARY_KEY } from './protection.mjs';
import { DEFAULTS, SettingsError, parseEnvFile } from './settings.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const DB_FILE = 'db.sqlite';
const ROW_BATCH = 200;
/** Werte, die die Werkzeuge lesen (Prozessumgebung, die Umgebungsdatei gewinnt) */
const VALUES = ['PD_SEAL_KEYS', 'PD_INDEX_KEYS', 'SYNC_MAX_TOTAL_CHARS', 'PD_MAX_DB_BYTES', 'MAX_BOX_BYTES'];

/** Fehler eines Werkzeugs: klasse (Wort für den Bericht), code (Exit-Code). Die Meldung nennt nie einen Wert. */
export class ToolError extends Error {
  constructor(message, klasse = 'fehler', code = 1) {
    super(message);
    this.name = 'ToolError';
    this.klasse = klasse;
    this.code = code;
  }
}

/** Die Warnung „SQLite is an experimental feature“ von Node 22 nicht ausgeben (nur Befehlszeile; wie server/start.mjs). */
export function quietSqliteWarning() {
  const listeners = process.listeners('warning').slice();
  process.removeAllListeners('warning');
  process.on('warning', (warning) => {
    if (warning?.name === 'ExperimentalWarning' && /SQLite/i.test(String(warning.message))) return;
    for (const listener of listeners) listener(warning);
  });
}

/** Befehlszeile → { name: Wert } bzw. { schalter: true }. Meldungen nennen nur Namen, nie Werte. */
export function parseToolArgs(argv, { flags = [], switches = [] } = {}) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    const m = /^--([a-z][a-z-]*)$/.exec(a);
    if (!m || (!flags.includes(m[1]) && !switches.includes(m[1]))) {
      const name = /^--[a-z][a-z-]{0,30}/.exec(a);
      throw new ToolError(`Unbekannter Parameter: ${name ? name[0] : '(ein Wert ohne Parameternamen)'}.`, 'argumente', 2);
    }
    if (m[1] in out) throw new ToolError(`Parameter --${m[1]} doppelt angegeben.`, 'argumente', 2);
    if (switches.includes(m[1])) {
      out[m[1]] = true;
      continue;
    }
    const v = argv[++i];
    if (v === undefined || v === '' || String(v).startsWith('--')) throw new ToolError(`Parameter --${m[1]} braucht einen Wert.`, 'argumente', 2);
    out[m[1]] = String(v);
  }
  return out;
}

/** Kleine Datei lesen, ohne einer Verknüpfung zu folgen; nur reguläre Dateien bis max Byte. */
export function readSmallFile(path, max, label = 'Datei') {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if (err?.code === 'ELOOP') throw new ToolError(`${label} ist eine Verknüpfung – nicht erlaubt.`, 'ungueltig');
    throw new ToolError(`${label} lässt sich nicht öffnen (${err?.code || 'Fehler'}).`, 'unvollstaendig');
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new ToolError(`${label} ist keine reguläre Datei.`, 'ungueltig');
    if (st.size > max) throw new ToolError(`${label} ist zu groß.`, 'ungueltig');
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally {
    closeSync(fd);
  }
}

/**
 * Werte aus der Prozessumgebung und der Umgebungsdatei (sie gewinnt). Die Datei darf für andere Benutzer nicht lesbar sein.
 * → { PD_SEAL_KEYS, PD_INDEX_KEYS, SYNC_MAX_TOTAL_CHARS, PD_MAX_DB_BYTES, MAX_BOX_BYTES } (Zahlen mit Vorgaben aus settings.mjs)
 */
export function readValues({ envFile = null, env = process.env } = {}) {
  const values = {};
  for (const n of VALUES) if (typeof env[n] === 'string' && env[n] !== '') values[n] = env[n];
  if (envFile) {
    let st;
    try {
      st = lstatSync(envFile);
    } catch (err) {
      throw new ToolError(`Die Umgebungsdatei lässt sich nicht lesen (${err?.code || 'Fehler'}).`, 'argumente', 2);
    }
    if (!st.isFile()) throw new ToolError('Die Umgebungsdatei ist keine reguläre Datei.', 'argumente', 2);
    if (st.mode & 0o007) throw new ToolError('Die Umgebungsdatei ist für andere Benutzer zugänglich (chmod 600 oder 640).', 'argumente', 2);
    let parsed;
    try {
      parsed = parseEnvFile(readSmallFile(envFile, 64 * 1024, 'Die Umgebungsdatei').toString('utf8'));
    } catch (err) {
      if (err instanceof SettingsError) throw new ToolError(err.message, 'argumente', 2);
      throw err;
    }
    for (const n of VALUES) if (parsed[n] !== undefined && parsed[n] !== '') values[n] = parsed[n];
  }
  for (const n of ['SYNC_MAX_TOTAL_CHARS', 'PD_MAX_DB_BYTES', 'MAX_BOX_BYTES']) {
    if (values[n] === undefined) values[n] = DEFAULTS[n];
    if (!/^[1-9][0-9]{0,14}$/.test(values[n])) throw new ToolError(`${n} muss eine positive ganze Zahl sein.`, 'argumente', 2);
    values[n] = Number(values[n]);
  }
  return values;
}

/** Schlüssel aus den Werten (fehlen sie: ProtectionError → Exit-Code 3) */
export function keysOf(values) {
  if (!values.PD_SEAL_KEYS || !values.PD_INDEX_KEYS) throw new ProtectionError('PD_SEAL_KEYS und PD_INDEX_KEYS fehlen (--umgebung).');
  return { PD_SEAL_KEYS: values.PD_SEAL_KEYS, PD_INDEX_KEYS: values.PD_INDEX_KEYS };
}

/** Datenverzeichnis: vorhanden, ein Verzeichnis (keine Verknüpfung), nur für den Benutzer zugänglich */
export function checkDataDir(dir) {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    throw new ToolError('Das Datenverzeichnis fehlt.', 'argumente', 2);
  }
  if (!st.isDirectory()) throw new ToolError('Das Datenverzeichnis ist kein Verzeichnis (oder eine Verknüpfung).', 'argumente', 2);
  if (st.mode & 0o077) throw new ToolError('Das Datenverzeichnis ist für Gruppe oder andere zugänglich (chmod 700).', 'argumente', 2);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new ToolError('Das Datenverzeichnis gehört einem anderen Benutzer.', 'argumente', 2);
}

/** Datenbankdatei: vorhanden und eine reguläre Datei (die Werkzeuge legen keine neue an) */
function checkDbFile(path) {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    throw new ToolError('Im Datenverzeichnis gibt es keine Datenbank (db.sqlite).', 'unvollstaendig');
  }
  if (!st.isFile()) throw new ToolError('db.sqlite ist keine reguläre Datei.', 'ungueltig');
}

/** Gespeicherte Kennung des Schutzes lesen → { depth } | null (keine Kennung) */
export function readCanary(db) {
  const hasMeta = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  if (!hasMeta) return null;
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(CANARY_KEY);
  if (!row) return null;
  try {
    const value = JSON.parse(row.value);
    return Number.isInteger(value?.depth) && value.depth > 0 ? { depth: value.depth } : { depth: 0 };
  } catch {
    return { depth: 0 };
  }
}

const tableSet = (db) => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));

/**
 * Zahlen der Klartext-Spalten (Zeitstempel, Fassungen, Größen) – dieselben wie im Stand bei Cloudflare (worker/briefkasten.js,
 * umzugStand). Kennungen und Inhalte sind auf dem Server HMAC bzw. versiegelt; ihre Zahlen ändern sich nicht.
 */
export function aggregates(db) {
  const t = tableSet(db);
  const one = (table, sql, fields) => {
    const row = t.has(table) ? db.prepare(sql).get() : null;
    return Object.fromEntries(fields.map((f) => [f, Number(row?.[f] ?? 0)]));
  };
  return {
    messages: one('messages', 'SELECT COUNT(*) AS anzahl, COALESCE(MAX(created_at), 0) AS maxZeit, COALESCE(SUM(created_at % 1000000000), 0) AS summe FROM messages', ['anzahl', 'maxZeit', 'summe']),
    directory: one('directory', 'SELECT COUNT(*) AS anzahl, COALESCE(MAX(updated_at), 0) AS maxZeit, COALESCE(SUM(updated_at % 1000000000), 0) AS summe FROM directory', ['anzahl', 'maxZeit', 'summe']),
    backups: one(
      'backups',
      'SELECT COUNT(*) AS anzahl, COALESCE(MAX(MAX(updated_at, seen_at)), 0) AS maxZeit, COALESCE(SUM(version), 0) AS summe, COALESCE(SUM(chunks), 0) AS stuecke, COALESCE(SUM(size), 0) AS groesse FROM backups',
      ['anzahl', 'maxZeit', 'summe', 'stuecke', 'groesse'],
    ),
    backup_chunks: one('backup_chunks', 'SELECT COUNT(*) AS anzahl FROM backup_chunks', ['anzahl']),
  };
}

/** Stand-Datei (abholen stand) lesen und grob prüfen */
export function readStand(path) {
  let stand;
  try {
    stand = JSON.parse(readSmallFile(path, 64 * 1024, 'Die Stand-Datei').toString('utf8'));
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError('Die Stand-Datei ist kein JSON.', 'ungueltig');
  }
  const t = stand?.tabellen;
  const num = (v) => Number.isSafeInteger(v) && v >= 0;
  const ok =
    stand?.v === 1 &&
    t &&
    ['anzahl', 'maxZeit', 'summe'].every((f) => num(t.messages?.[f]) && num(t.directory?.[f])) &&
    ['anzahl', 'maxZeit', 'summe', 'stuecke', 'groesse'].every((f) => num(t.backups?.[f])) &&
    ['anzahl', 'laenge'].every((f) => num(t.backup_chunks?.[f]));
  if (!ok) throw new ToolError('Die Stand-Datei hat nicht das erwartete Format.', 'ungueltig');
  return stand;
}

/**
 * Zahlen der Server-Datenbank gegen den Stand bei Cloudflare → Liste der Abweichungen (nur Tabelle.Feld). Stücke: eingespielt
 * werden genau die, die zu einer Sicherung gehören (Summe der chunks).
 */
export function compareWithStand(agg, stand) {
  const t = stand.tabellen;
  const pairs = [
    ...['anzahl', 'maxZeit', 'summe'].flatMap((f) => [
      [`messages.${f}`, agg.messages[f], t.messages[f]],
      [`directory.${f}`, agg.directory[f], t.directory[f]],
    ]),
    ...['anzahl', 'maxZeit', 'summe', 'stuecke', 'groesse'].map((f) => [`backups.${f}`, agg.backups[f], t.backups[f]]),
    ['backup_chunks.anzahl', agg.backup_chunks.anzahl, t.backups.stuecke],
  ];
  return pairs.filter(([, a, b]) => a !== b).map(([name]) => name);
}

/* Sperrdatei des Dienstes nehmen (läuft er noch: Abbruch) */
async function lockService(dataDir) {
  const { acquireLock } = await import('./runtime.mjs');
  try {
    return acquireLock(dataDir);
  } catch (err) {
    throw new ToolError(`Der Dienst läuft noch oder startet gerade – erst stoppen. (${err?.message?.includes('Prozess') ? 'Sperrdatei belegt' : 'Sperrdatei'})`, 'laeuft');
  }
}

/* ---------- pruefen ---------- */

/**
 * Prüft die Datenbank (nur lesend). → { ok, leer, integritaet, werte: {messages, directory, backups, chunks}, abweichungen }
 * Wirft ProtectionError (Schlüssel passen nicht, ein Wert öffnet sich nicht) bzw. ToolError.
 */
export async function pruefen({ dataDir, values, standFile = null }) {
  checkDataDir(dataDir);
  const stand = standFile ? readStand(standFile) : null;
  const protection = await createProtection(keysOf(values));
  const release = await lockService(dataDir);
  try {
    const path = join(dataDir, DB_FILE);
    checkDbFile(path);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      const integrity = db.prepare('PRAGMA integrity_check').all();
      const integritaet = integrity.length === 1 && integrity[0].integrity_check === 'ok' ? 'ok' : 'fehler';
      const canary = readCanary(db);
      const agg = aggregates(db);
      const filled = agg.messages.anzahl + agg.directory.anzahl + agg.backups.anzahl + agg.backup_chunks.anzahl;
      let werte = { messages: 0, directory: 0, backups: 0, chunks: 0 };
      if (!canary) {
        if (filled > 0) throw new ProtectionError(`Die Kennung des Schutzes (meta „${CANARY_KEY}“) fehlt, die Datenbank enthält aber Daten.`);
      } else {
        await protection.check(db); // liest nur (die Zeile gibt es)
        werte = await protection.scan(db);
      }
      const abweichungen = stand ? compareWithStand(agg, stand) : [];
      if (integritaet !== 'ok') abweichungen.push('integrity_check');
      return { ok: abweichungen.length === 0, leer: !canary, integritaet, werte, ...(stand ? { standGleich: abweichungen.filter((a) => a !== 'integrity_check').length === 0 } : {}), abweichungen };
    } finally {
      db.close();
    }
  } finally {
    release();
  }
}

/* ---------- versiegeln und neu-indizieren ---------- */

/* Versiegelte Spalten: Tabelle, Spalte, Auffüllung, Kontext aus der Zeile (mit den gespeicherten Kennungen) */
const SEALED = [
  { table: 'messages', col: 'body', pad: 1024, cols: 'id, box_id', context: (r) => `msg|${r.box_id}|${r.id}` },
  { table: 'directory', col: 'body', pad: 512, cols: 'dir_id', context: (r) => `dir|${r.dir_id}` },
  { table: 'backups', col: 'devices', pad: 0, cols: 'id', context: (r) => `dev|${r.id}` },
];

/* Zeilen einer Tabelle in Stücken nach rowid (sql mit „rowid > ?“ und „LIMIT ?“) */
function* rowsByRowid(db, sql) {
  const st = db.prepare(sql);
  let after = 0;
  for (;;) {
    const rows = st.all(after, ROW_BATCH);
    if (!rows.length) return;
    yield rows;
    after = Number(rows[rows.length - 1].r);
  }
}

const kidOf = (value) => Number(/^s1\.([0-9]+)\./.exec(String(value))?.[1] || 0);

/* Datenbank zum Ändern öffnen (wie die Laufzeit) und die Kennung lesen */
async function openForChange(dataDir) {
  const path = join(dataDir, DB_FILE);
  checkDbFile(path);
  const { openD1 } = await import('./d1.mjs');
  const d1 = openD1(path);
  const canary = readCanary(d1.db);
  if (!canary) {
    d1.close();
    throw new ProtectionError(`Die Kennung des Schutzes (meta „${CANARY_KEY}“) fehlt.`);
  }
  return { d1, canary };
}

function finish(d1) {
  d1.checkpoint();
  d1.db.exec('VACUUM');
  d1.checkpoint();
}

/**
 * Alles mit dem neuesten Versiegelungs-Schlüssel (dem letzten in PD_SEAL_KEYS) neu versiegeln – nur, was noch einen anderen
 * trägt (wiederholbar, auch nach einem Abbruch). Danach öffnet sich alles ohne die alten Schlüssel; dann VACUUM.
 * Hängt in PD_INDEX_KEYS schon ein neuer Schlüssel (neu-indizieren steht noch aus), zählen dafür nur die bisherigen.
 */
export async function versiegeln({ dataDir, values }) {
  checkDataDir(dataDir);
  const keys = keysOf(values);
  const release = await lockService(dataDir);
  let d1;
  try {
    let canary;
    ({ d1, canary } = await openForChange(dataDir));
    const db = d1.db;
    const protection = await createProtection(keys, { indexDepth: canary.depth });
    await protection.check(db);
    await protection.scan(db);
    const kid = protection.sealKid;
    const count = { messages: 0, directory: 0, backups: 0, chunks: 0, kennung: 0 };
    const reseal = async (rows, contextOf, pad, update, kind) => {
      const changes = [];
      for (const r of rows) {
        if (kidOf(r.v) === kid) continue;
        const ctx = contextOf(r);
        changes.push([await protection.seal(await protection.unseal(r.v, ctx), ctx, pad), r.r, r.v]);
      }
      if (!changes.length) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        const st = db.prepare(update);
        for (const c of changes) count[kind] += Number(st.run(...c).changes);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    };
    const t = tableSet(db);
    for (const s of SEALED) {
      if (!t.has(s.table)) continue;
      const kind = s.table;
      for (const rows of rowsByRowid(db, `SELECT rowid AS r, ${s.cols}, ${s.col} AS v FROM ${s.table} WHERE rowid > ? ORDER BY rowid LIMIT ?`)) {
        await reseal(rows, s.context, s.pad, `UPDATE ${s.table} SET ${s.col} = ? WHERE rowid = ? AND ${s.col} = ?`, kind);
      }
    }
    if (t.has('backup_chunks') && t.has('backups')) {
      const sql = 'SELECT c.rowid AS r, c.backup_id, c.idx, c.data AS v, b.writer FROM backup_chunks c JOIN backups b ON b.id = c.backup_id WHERE c.rowid > ? ORDER BY c.rowid LIMIT ?';
      for (const rows of rowsByRowid(db, sql)) {
        await reseal(rows, (r) => `chunk|${r.backup_id}|${r.idx}|${r.writer}`, 0, 'UPDATE backup_chunks SET data = ? WHERE rowid = ? AND data = ?', 'chunks');
      }
    }
    // die Kennung selbst
    const stored = JSON.parse(db.prepare('SELECT value FROM meta WHERE key = ?').get(CANARY_KEY).value);
    if (kidOf(stored.seal) !== kid) {
      db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(await protection.canary(), CANARY_KEY);
      count.kennung = 1;
    }
    // Probe: alles öffnet sich, nichts trägt mehr einen alten Schlüssel
    await protection.check(db);
    await protection.scan(db);
    const left = SEALED.filter((s) => t.has(s.table))
      .map((s) => db.prepare(`SELECT COUNT(*) AS n FROM ${s.table} WHERE ${s.col} NOT LIKE ?`).get(`s1.${kid}.%`).n)
      .concat(t.has('backup_chunks') ? [db.prepare('SELECT COUNT(*) AS n FROM backup_chunks WHERE data NOT LIKE ?').get(`s1.${kid}.%`).n] : []);
    const rest = left.reduce((a, b) => a + Number(b), 0);
    if (rest) throw new ToolError(`Nach dem Versiegeln tragen noch ${rest} Werte einen alten Schlüssel.`, 'abweichung');
    finish(d1);
    return { ok: true, schluessel: kid, neuVersiegelt: count };
  } finally {
    d1?.close();
    release();
  }
}

/**
 * Index-Schlüssel wechseln: PD_INDEX_KEYS hat hinten einen (oder mehrere) neue Schlüssel bekommen. Jede gespeicherte Kennung wird
 * mit ihnen weitergerechnet (rehash), alles, dessen Kontext eine Kennung enthält, neu versiegelt (mit dem neuesten
 * Versiegelungs-Schlüssel), die Zähler werden gelöscht (ihre Schlüssel enthalten Kennungen), die Kennung des Schutzes bekommt die
 * neue Tiefe – alles in einer Transaktion. Ohne neuen Schlüssel: nichts zu tun (wiederholbar).
 */
export async function neuIndizieren({ dataDir, values }) {
  checkDataDir(dataDir);
  const keys = keysOf(values);
  const release = await lockService(dataDir);
  let d1;
  try {
    let canary;
    ({ d1, canary } = await openForChange(dataDir));
    const db = d1.db;
    const full = await createProtection(keys);
    if (canary.depth === full.depth) {
      await full.check(db);
      return { ok: true, tiefeVorher: canary.depth, tiefe: full.depth, neuIndiziert: { messages: 0, directory: 0, backups: 0, chunks: 0 }, zaehlerGeloescht: 0 };
    }
    if (canary.depth > full.depth) throw new ProtectionError(`Die Datenbank erwartet ${canary.depth} Index-Schlüssel, eingestellt sind ${full.depth} (PD_INDEX_KEYS).`);
    const old = await createProtection(keys, { indexDepth: canary.depth });
    await old.check(db);
    await old.scan(db);
    const from = canary.depth;
    const re = (v) => full.rehash(v, from);
    const reseal = async (v, oldCtx, newCtx, pad) => full.seal(await old.unseal(v, oldCtx), newCtx, pad);
    const count = { messages: 0, directory: 0, backups: 0, chunks: 0 };
    const t = tableSet(db);
    let limits = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (t.has('messages')) {
        const up = db.prepare('UPDATE messages SET box_id = ?, body = ? WHERE rowid = ?');
        for (const rows of rowsByRowid(db, 'SELECT rowid AS r, id, box_id, body FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ?')) {
          for (const r of rows) {
            const box = await re(r.box_id);
            count.messages += Number(up.run(box, await reseal(r.body, `msg|${r.box_id}|${r.id}`, `msg|${box}|${r.id}`, 1024), r.r).changes);
          }
        }
      }
      if (t.has('directory')) {
        const up = db.prepare('UPDATE directory SET dir_id = ?, box_id = ?, body = ? WHERE rowid = ?');
        for (const rows of rowsByRowid(db, 'SELECT rowid AS r, dir_id, box_id, body FROM directory WHERE rowid > ? ORDER BY rowid LIMIT ?')) {
          for (const r of rows) {
            const dir = await re(r.dir_id);
            count.directory += Number(up.run(dir, await re(r.box_id), await reseal(r.body, `dir|${r.dir_id}`, `dir|${dir}`, 512), r.r).changes);
          }
        }
      }
      // Stücke vor den Sicherungen (der Kontext braucht writer der Sicherung unter der alten Kennung)
      if (t.has('backup_chunks') && t.has('backups')) {
        const up = db.prepare('UPDATE backup_chunks SET backup_id = ?, data = ? WHERE rowid = ?');
        const sql = 'SELECT c.rowid AS r, c.backup_id, c.idx, c.data, b.writer FROM backup_chunks c JOIN backups b ON b.id = c.backup_id WHERE c.rowid > ? ORDER BY c.rowid LIMIT ?';
        for (const rows of rowsByRowid(db, sql)) {
          for (const r of rows) {
            const id = await re(r.backup_id);
            count.chunks += Number(up.run(id, await reseal(r.data, `chunk|${r.backup_id}|${r.idx}|${r.writer}`, `chunk|${id}|${r.idx}|${r.writer}`, 0), r.r).changes);
          }
        }
      }
      if (t.has('backups')) {
        const up = db.prepare('UPDATE backups SET id = ?, auth_hash = ?, admin_hash = ?, devices = ? WHERE rowid = ?');
        for (const rows of rowsByRowid(db, 'SELECT rowid AS r, id, auth_hash, admin_hash, devices FROM backups WHERE rowid > ? ORDER BY rowid LIMIT ?')) {
          for (const r of rows) {
            const id = await re(r.id);
            count.backups += Number(up.run(id, await re(r.auth_hash), await re(r.admin_hash), await reseal(r.devices, `dev|${r.id}`, `dev|${id}`, 0), r.r).changes);
          }
        }
      }
      if (t.has('cloud_limits')) limits = Number(db.prepare('DELETE FROM cloud_limits').run().changes);
      db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(await full.canary(), CANARY_KEY);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
    await full.check(db);
    await full.scan(db);
    finish(d1);
    return { ok: true, tiefeVorher: from, tiefe: full.depth, neuIndiziert: count, zaehlerGeloescht: limits };
  } finally {
    d1?.close();
    release();
  }
}

/* ---------- last ---------- */

const MAX_MESSAGE_BYTES = 16 * 1024; // wie worker/briefkasten.js
const b64u = (bytes) => Buffer.from(bytes).toString('base64url');

/* Speicher eines Prozesses aus /proc/<pid>/status (Byte) */
function procMemory(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/status`, 'utf8');
    const kb = (name) => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(text)?.[1] || 0) * 1024;
    return { rss: kb('VmRSS'), hwm: kb('VmHWM') };
  } catch {
    return { rss: 0, hwm: 0 };
  }
}

function socketRequest(socketPath, { method, path, headers = {}, body = null }) {
  return new Promise((ok, no) => {
    const req = http.request({ socketPath, method, path, headers: { 'X-Forwarded-For': '127.0.0.1', ...headers, ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}) } }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        chunks.push(c);
        size += c.length;
      });
      res.on('end', () => ok({ status: res.statusCode, size, body: Buffer.concat(chunks) }));
      res.on('error', no);
    });
    req.on('error', no);
    req.setTimeout(120e3, () => req.destroy(new Error('Zeitüberschreitung')));
    req.end(body || undefined);
  });
}

/**
 * Lasttest: startet ParentsDay (server/start.mjs, Entwicklungsbetrieb an einem Unix-Socket) in einem eigenen temporären Ordner mit
 * Wegwerf-Schlüsseln, füllt einen Briefkasten bis MAX_BOX_BYTES mit Rückmeldungen größter Länge, ruft ihn ab und misst den
 * Speicher des Dienstes beim Abholen. Der Ordner wird danach gelöscht. → Zahlen (eine JSON-Zeile)
 */
export async function last({ values, parent = os.tmpdir(), log = () => {} }) {
  const dir = mkdtempSync(join(resolve(parent), 'parentsday-last-'));
  let child = null;
  try {
    const envFile = join(dir, 'last.env');
    // nur Wegwerf-Werte; Grenzen je Netz und Minute so hoch, dass nur der Umfang je Briefkasten greift
    writeFileSync(
      envFile,
      [
        '# Lasttest – Wegwerf-Schlüssel, wird gelöscht',
        `PD_SEAL_KEYS=1:${newKey()}`,
        `PD_INDEX_KEYS=${newKey()}`,
        `MAX_BOX_BYTES=${values.MAX_BOX_BYTES}`,
        'POST_BYTES_PER_DAY=1000000000000',
        'POSTS_PER_MINUTE=1000000',
        'PD_MIN_FREE_PERCENT=0',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    const socketPath = join(dir, 'api.sock');
    child = spawn(process.execPath, [join(HERE, 'start.mjs'), '--socket', socketPath, '--daten', join(dir, 'daten'), '--umgebung', envFile], {
      env: { PATH: process.env.PATH || '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const exited = new Promise((ok) => child.on('exit', (code, signal) => ok({ code, signal })));
    const up = await new Promise((ok) => {
      const check = () => /läuft \(Entwicklung\)/.test(out) && ok(true);
      child.stdout.on('data', check);
      exited.then(() => ok(false));
      setTimeout(() => ok(false), 30e3).unref();
    });
    if (!up) throw new ToolError('Der Dienst für den Lasttest ist nicht gestartet.', 'fehler');

    // Briefkasten mit zufälligem Geheimnis (wie im Browser: Kennung = SHA-256 des Geheimnisses, base64url, 32 Zeichen)
    const secret = b64u(randomBytes(32));
    const boxId = b64u(createHash('sha256').update(secret).digest()).slice(0, 32);
    const overhead = JSON.stringify({ v: 1, epk: 'E'.repeat(87), iv: 'I'.repeat(16), ct: '' }).length;
    const ctChars = MAX_MESSAGE_BYTES - overhead;
    let messages = 0;
    let sentBytes = 0;
    const t0 = Date.now();
    for (let i = 0; i < 100000; i++) {
      const body = JSON.stringify({ v: 1, epk: b64u(randomBytes(66)).slice(0, 87), iv: b64u(randomBytes(12)), ct: b64u(randomBytes(Math.ceil((ctChars * 3) / 4))).slice(0, ctChars) });
      const res = await socketRequest(socketPath, { method: 'POST', path: `/v1/boxes/${boxId}/messages`, body });
      if (res.status === 507) break;
      if (res.status !== 201) throw new ToolError(`Einwerfen beim Lasttest: Status ${res.status}.`, 'fehler');
      messages++;
      sentBytes += body.length;
    }
    const fillMs = Date.now() - t0;
    log(`${messages} Rückmeldungen eingeworfen`);

    // Spitze des Speichers zurücksetzen (Linux: clear_refs 5), dann abholen und währenddessen messen
    const pid = child.pid;
    const before = procMemory(pid);
    let resetPeak = true;
    try {
      writeFileSync(`/proc/${pid}/clear_refs`, '5');
    } catch {
      resetPeak = false;
    }
    let sampled = before.rss;
    const timer = setInterval(() => (sampled = Math.max(sampled, procMemory(pid).rss)), 5);
    const t1 = Date.now();
    const list = await socketRequest(socketPath, { method: 'GET', path: `/v1/boxes/${boxId}/messages`, headers: { Authorization: `Bearer ${secret}` } });
    const listMs = Date.now() - t1;
    clearInterval(timer);
    const after = procMemory(pid);
    if (list.status !== 200) throw new ToolError(`Abholen beim Lasttest: Status ${list.status}.`, 'fehler');
    const listed = JSON.parse(list.body.toString('utf8')).messages.length;
    if (listed !== messages) throw new ToolError('Beim Lasttest kamen nicht alle Rückmeldungen zurück.', 'abweichung');
    const peak = Math.max(sampled, after.rss, resetPeak ? after.hwm : 0);

    child.kill('SIGTERM');
    const end = await exited;
    child = null;
    if (end.code !== 0) throw new ToolError('Der Dienst für den Lasttest endete nicht sauber.', 'fehler');
    return {
      ok: true,
      nachrichten: messages,
      grenzeBytes: values.MAX_BOX_BYTES,
      gesendetBytes: sentBytes,
      antwortBytes: list.size,
      fuellenMs: fillMs,
      abholenMs: listMs,
      rssVorherBytes: before.rss,
      rssSpitzeBytes: peak,
      rssZuwachsBytes: Math.max(0, peak - before.rss),
    };
  } finally {
    if (child) {
      child.kill('SIGKILL');
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------- Befehlszeile ---------- */

const USAGE = 'Aufruf: node server/tool.mjs pruefen|versiegeln|neu-indizieren --daten <Verzeichnis> --umgebung <Datei> [--stand <Datei>] | last [--umgebung <Datei>] [--ordner <Verzeichnis>]';

export async function main(argv, { stdout = (t) => process.stdout.write(t), stderr = (t) => process.stderr.write(t) } = {}) {
  const [command, ...rest] = argv;
  try {
    if (command === 'pruefen' || command === 'versiegeln' || command === 'neu-indizieren') {
      const args = parseToolArgs(rest, { flags: command === 'pruefen' ? ['daten', 'umgebung', 'stand'] : ['daten', 'umgebung'] });
      if (!args.daten || !args.umgebung) throw new ToolError(`${command}: --daten und --umgebung sind Pflicht.`, 'argumente', 2);
      const values = readValues({ envFile: resolve(args.umgebung) });
      const dataDir = resolve(args.daten);
      const result =
        command === 'pruefen'
          ? await pruefen({ dataDir, values, standFile: args.stand ? resolve(args.stand) : null })
          : command === 'versiegeln'
            ? await versiegeln({ dataDir, values })
            : await neuIndizieren({ dataDir, values });
      stdout(`${JSON.stringify({ befehl: command, ...result })}\n`);
      if (!result.ok) stderr(`${command}: Abweichung (${result.abweichungen.join(', ')}).\n`);
      return result.ok ? 0 : 1;
    }
    if (command === 'last') {
      const args = parseToolArgs(rest, { flags: ['umgebung', 'ordner'] });
      const values = readValues({ envFile: args.umgebung ? resolve(args.umgebung) : null, env: {} });
      const result = await last({ values, parent: args.ordner ? resolve(args.ordner) : os.tmpdir() });
      stdout(`${JSON.stringify({ befehl: 'last', ...result })}\n`);
      return 0;
    }
    throw new ToolError(USAGE, 'argumente', 2);
  } catch (err) {
    if (err instanceof ProtectionError) {
      stderr(`${command}: Schutzprüfung gescheitert – ${err.message}\n`);
      return 3;
    }
    if (err instanceof ToolError) {
      stderr(`${command || 'tool'}: ${err.message}\n`);
      return err.code;
    }
    stderr(`${command || 'tool'}: Fehler (${err?.name || 'Error'}${err?.code ? `, ${err.code}` : ''}).\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  quietSqliteWarning();
  process.umask(0o077);
  process.exitCode = await main(process.argv.slice(2));
}
