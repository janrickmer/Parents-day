#!/usr/bin/env node
// migrate.mjs – einmaliger Umzug der Daten von Cloudflare auf den eigenen Server (docs/SERVER.md, Abschnitt „Umzug“). Wird mit dem
// Aufräum-Commit gelöscht, sobald Cloudflare stillgelegt ist.
//
// Zwei getrennte Schritte unter zwei Benutzern (die Systemebene startet sie als Aufträge):
//   abholen    (Benutzer pd-umzug: Netz, nur der Signatur-Schlüssel – kann die Seiten nicht öffnen)
//     node server/migrate.mjs abholen stand         --quelle <URL> --signatur <signatur.pem> --ordner <Verzeichnis>
//     node server/migrate.mjs abholen seiten        --quelle <URL> --signatur <signatur.pem> --ordner <Verzeichnis>
//     node server/migrate.mjs abholen einfrieren    --quelle <URL> --signatur <signatur.pem> --bis <ms|dauerhaft>
//     node server/migrate.mjs abholen auftauen      --quelle <URL> --signatur <signatur.pem>
//     node server/migrate.mjs abholen nachkontrolle --quelle <URL> --signatur <signatur.pem> --stand <stand.json>
//       stand → <Ordner>/stand.json (nur Zahlen); seiten → <Ordner>/seiten/<tabelle>-<nr>.json (für den Server verschlüsselt,
//       so wie sie kamen) und seiten/fertig.json; nachkontrolle: dauerhaft eingefroren, seit dem eingespielten Stand nichts Neues.
//   einspielen (Benutzer pd-app: kein Netz, der Entschlüsselungs-Schlüssel und PD_SEAL_KEYS/PD_INDEX_KEYS)
//     node server/migrate.mjs einspielen [--probe] --stand <stand.json> --seiten <Verzeichnis> --schluessel <verschluesselung.pem>
//                                        --daten <Verzeichnis> --umgebung <Datei> [--bericht <Datei>]
//       Seiten öffnen und prüfen (Kette, Prüfsummen), jede Zeile prüfen, Kennungen neu rechnen (idx) und Inhalte versiegeln
//       („Gespeicherte Felder“ in docs/SERVER.md), in <Daten>/neu.sqlite schreiben; mit dem Stand vergleichen (Anzahl, Zeitstempel,
//       Prüfsummen, jede Sicherung mit allen Stücken); zu groß → Klasse „platz“. Danach WAL zurückschreiben, journal_mode=DELETE –
//       es bleibt keine -wal/-shm-Datei. --probe: alles prüfen, neu.sqlite danach wieder löschen; ohne --probe muss der Stand
//       eingefroren abgeholt worden sein. Wiederholbar: ein zweiter Lauf baut neu.sqlite gleich wieder auf. Der Bericht (höchstens
//       64 KB) enthält nur Zahlen, Feldnamen und Prüfsummen – nie eine Kennung oder einen Inhalt.
// Exit-Codes: 0 in Ordnung, 1 abgebrochen (Abweichung, Fehler), 2 ungültige Angaben, 3 Schlüssel fehlen oder passen nicht.
import { constants, existsSync, lstatSync, mkdirSync, openSync, closeSync, writeSync, renameSync, rmSync, readdirSync, unlinkSync } from 'node:fs';
import { createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, sign } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import worker from '../worker/briefkasten.js';
import { createProtection, ProtectionError } from './protection.mjs';
import { ToolError, aggregates, checkDataDir, compareWithStand, keysOf, parseToolArgs, quietSqliteWarning, readSmallFile, readStand, readValues } from './tool.mjs';

export const TABLES = ['messages', 'directory', 'backups', 'backup_chunks'];
export const NEW_DB = 'neu.sqlite';
export const LOCK = 'umzug.pid';
const INFO = 'ParentsDay-Umzug-v1';
const MAX_ENVELOPE = 4 * 1024 * 1024;
const MAX_REPORT = 64 * 1024;
const PAGE_LIMIT = 200000; // Notbremse je Tabelle
const ID_RE = /^[A-Za-z0-9_-]{32}$/;
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const ROWID_RE = /^[A-Za-z0-9_-]{1,64}$/; // id einer Rückmeldung, writer einer Sicherung (crypto.randomUUID)
const PAGE_FILE_RE = /^(messages|directory|backups|backup_chunks)-(\d{6})\.json$/;
const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
const isB64 = (v, min, max) => typeof v === 'string' && v.length >= min && v.length <= max && /^[A-Za-z0-9_-]+$/.test(v);
const isInt = (v, min = 0, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v >= min && v <= max;

/* ---------- Schlüssel ---------- */

/** Privaten P-256-Schlüssel aus einer PEM-Datei lesen (ohne Verknüpfung zu folgen; nicht für alle lesbar) */
export function loadPrivateKey(path, label) {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    throw new ToolError(`${label} fehlt.`, 'schluessel', 2);
  }
  if (!st.isFile()) throw new ToolError(`${label} ist keine reguläre Datei.`, 'schluessel', 2);
  if (st.mode & 0o004) throw new ToolError(`${label} ist für alle lesbar – nicht erlaubt.`, 'schluessel', 2);
  let key;
  try {
    key = createPrivateKey(readSmallFile(path, 16 * 1024, label));
  } catch {
    throw new ToolError(`${label} ist kein lesbarer privater Schlüssel.`, 'schluessel', 2);
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new ToolError(`${label} ist kein P-256-Schlüssel.`, 'schluessel', 2);
  return key;
}

/** Öffentlicher Schlüssel → roh (65 Byte, unkomprimiert) – so steht er in worker/briefkasten.js (base64url, 87 Zeichen) */
export function rawPublicKey(key) {
  const jwk = (key.type === 'public' ? key : createPublicKey(key)).export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
}

/** Fingerabdruck: base64url(SHA-256(roher öffentlicher Schlüssel)) – wie umzugStand im Worker und auf der Statusseite */
export const fingerprint = (raw) => b64u(createHash('sha256').update(raw).digest());

/* ---------- abholen ---------- */

/** Text, über den signiert wird: METHODE\nPFAD\nQUERY\nZEIT\nbase64url(SHA-256(Anfragetext)) */
export function signedText({ method, pathname, query, zeit, body = '' }) {
  return `${method}\n${pathname}\n${query}\n${zeit}\n${b64u(createHash('sha256').update(body).digest())}`;
}

/** Signatur (ECDSA P-256/SHA-256, r‖s, base64url – 86 Zeichen) */
export function signRequest(privateKey, parts) {
  return b64u(sign('sha256', Buffer.from(signedText(parts), 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }));
}

/** Adresse des Worker prüfen: https, ohne Pfad; http nur für 127.0.0.1/localhost (Tests) */
export function parseSource(text) {
  let url;
  try {
    url = new URL(String(text));
  } catch {
    throw new ToolError('--quelle ist keine Adresse.', 'argumente', 2);
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && local)) || url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new ToolError('--quelle muss eine https-Adresse ohne Pfad sein.', 'argumente', 2);
  }
  return url.origin;
}

async function readLimited(res, max) {
  if (Number(res.headers.get('content-length') || 0) > max) throw new ToolError('Antwort des Worker zu groß.', 'ungueltig');
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new ToolError('Antwort des Worker zu groß.', 'ungueltig');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * Verbindung zum Worker mit signierten Anfragen. → { call(method, route, params) → JSON, requests }
 * Wiederholt bei Netzfehlern, Zeitüberschreitung, 429 und 5xx (höchstens 4 Versuche). 404 = Umzugswege gibt es nicht
 * (Schlüssel, Uhrzeit oder UMZUG_BIS) → Abbruch.
 */
export function createClient({ source, privateKey, fetchImpl = globalThis.fetch, waits = [1000, 4000, 15000], timeoutMs = 30000, now = () => Date.now() }) {
  const origin = parseSource(source);
  let requests = 0;
  async function call(method, route, params = {}) {
    const query = new URLSearchParams(params).toString();
    const url = new URL(`/v1/umzug/${route}${query ? `?${query}` : ''}`, origin);
    let lastProblem = '';
    for (let attempt = 0; attempt <= waits.length; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, waits[attempt - 1]));
      const zeit = String(now());
      const signature = signRequest(privateKey, { method, pathname: url.pathname, query: url.search.slice(1), zeit });
      requests++;
      let res;
      try {
        res = await fetchImpl(url, { method, headers: { 'X-Umzug-Zeit': zeit, 'X-Umzug-Signatur': signature }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      } catch (err) {
        lastProblem = err?.name === 'TimeoutError' ? 'Zeitüberschreitung' : 'keine Verbindung';
        continue;
      }
      if (res.status === 404) {
        await res.body?.cancel().catch(() => {});
        throw new ToolError('Die Umzugswege antworten mit 404 – Schlüssel im Worker, Uhrzeit des Servers oder UMZUG_BIS prüfen.', 'nicht-erreichbar');
      }
      if (res.status === 429 || res.status >= 500) {
        await res.body?.cancel().catch(() => {});
        lastProblem = `Status ${res.status}`;
        continue;
      }
      const body = await readLimited(res, MAX_ENVELOPE);
      if (res.status !== 200) throw new ToolError(`Der Worker antwortet mit Status ${res.status}.`, 'fehler');
      try {
        return JSON.parse(body.toString('utf8'));
      } catch {
        throw new ToolError('Antwort des Worker ist kein JSON.', 'ungueltig');
      }
    }
    throw new ToolError(`Der Worker ist nicht erreichbar (${lastProblem}).`, 'nicht-erreichbar');
  }
  return {
    call,
    get requests() {
      return requests;
    },
  };
}

/* Datei für den anderen Benutzer (Gruppe) lesbar schreiben: erst unter anderem Namen, dann umbenennen */
function writeFileAtomic(path, text) {
  const tmp = `${path}.neu`;
  try {
    unlinkSync(tmp);
  } catch {}
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o640);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

function checkFolder(dir) {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    throw new ToolError('Der Ordner fehlt.', 'argumente', 2);
  }
  if (!st.isDirectory()) throw new ToolError('Der Ordner ist kein Verzeichnis (oder eine Verknüpfung).', 'argumente', 2);
}

function checkStandShape(stand) {
  const t = stand?.tabellen;
  if (stand?.v !== 1 || !t || !TABLES.every((n) => t[n] && typeof t[n] === 'object') || !stand.schluessel) throw new ToolError('Der Worker liefert keinen gültigen Stand.', 'ungueltig');
}

/** abholen stand → <ordner>/stand.json. → { eingefroren } */
export async function abholenStand({ client, ordner, publicKeyFingerprint = null }) {
  checkFolder(ordner);
  const stand = await client.call('GET', 'stand');
  checkStandShape(stand);
  if (publicKeyFingerprint && stand.schluessel.signatur !== publicKeyFingerprint) throw new ToolError('Der Worker kennt einen anderen Signatur-Schlüssel.', 'schluessel');
  const text = `${JSON.stringify(stand)}\n`;
  if (text.length > MAX_REPORT) throw new ToolError('Der Stand ist zu groß.', 'ungueltig');
  writeFileAtomic(join(ordner, 'stand.json'), text);
  return { eingefroren: Boolean(stand.eingefroren), dauerhaft: stand.eingefroren?.bis === 'dauerhaft' };
}

/**
 * abholen seiten → <ordner>/seiten/<tabelle>-<nr>.json (so, wie sie kamen: für den Server verschlüsselt) und seiten/fertig.json.
 * Erst in seiten.neu, am Ende umbenannt (ein abgebrochener Lauf hinterlässt keine halben Seiten unter seiten/).
 */
export async function abholenSeiten({ client, ordner, now = () => Date.now() }) {
  checkFolder(ordner);
  const t0 = now();
  const work = join(ordner, 'seiten.neu');
  const target = join(ordner, 'seiten');
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { mode: 0o750 });
  const counts = {};
  for (const tabelle of TABLES) {
    let nach = 0;
    let n = 0;
    for (;;) {
      if (n >= PAGE_LIMIT) throw new ToolError('Zu viele Seiten.', 'ungueltig');
      const page = await client.call('GET', 'seite', { tabelle, nach: String(nach) });
      const okNext = page?.next === null || (Number.isSafeInteger(page?.next) && page.next > nach);
      if (page?.v !== 1 || page.tabelle !== tabelle || page.nach !== nach || !okNext || !isB64(page.epk, 87, 87) || !isB64(page.iv, 16, 16) || !isB64(page.ct, 22, MAX_ENVELOPE)) {
        throw new ToolError(`Seite ${n + 1} der Tabelle ${tabelle} hat nicht das erwartete Format.`, 'ungueltig');
      }
      writeFileAtomic(join(work, `${tabelle}-${String(n).padStart(6, '0')}.json`), JSON.stringify(page));
      n++;
      if (page.next === null) break;
      nach = page.next;
    }
    counts[tabelle] = n;
  }
  const pages = Object.values(counts).reduce((a, b) => a + b, 0);
  writeFileAtomic(join(work, 'fertig.json'), `${JSON.stringify({ v: 1, tabellen: counts, anfragen: client.requests, dauerMs: now() - t0 })}\n`);
  rmSync(target, { recursive: true, force: true });
  renameSync(work, target);
  return { seiten: pages, anfragen: client.requests };
}

/** abholen einfrieren --bis <ms|dauerhaft> */
export async function abholenEinfrieren({ client, bis }) {
  if (bis !== 'dauerhaft' && !/^\d{13}$/.test(String(bis))) throw new ToolError('--bis: Zeitpunkt in ms (13 Ziffern) oder „dauerhaft“.', 'argumente', 2);
  const res = await client.call('POST', 'einfrieren', { bis: String(bis) });
  if (!res?.eingefroren) throw new ToolError('Der Worker bestätigt das Einfrieren nicht.', 'fehler');
  return { eingefroren: true, dauerhaft: res.eingefroren.bis === 'dauerhaft' };
}

/** abholen auftauen */
export async function abholenAuftauen({ client }) {
  const res = await client.call('POST', 'auftauen');
  if (res?.eingefroren !== false) throw new ToolError('Der Worker bestätigt das Auftauen nicht.', 'fehler');
  return { eingefroren: false };
}

/**
 * Nachkontrolle (Tage nach dem Umzug, nur Signatur-Schlüssel): dauerhaft eingefroren, seit unverändert, und bei Cloudflare ist seit
 * dem eingespielten Stand nichts dazugekommen – kein jüngerer Zeitstempel, keine Tabelle größer (nur Löschungen nach Frist).
 */
export async function nachkontrolle({ client, standFile }) {
  const frozen = readStand(standFile);
  const now = await client.call('GET', 'stand');
  checkStandShape(now);
  const abweichungen = [];
  if (now.eingefroren?.bis !== 'dauerhaft') abweichungen.push('eingefroren');
  if (frozen.seit && now.seit !== frozen.seit) abweichungen.push('seit');
  for (const t of TABLES) {
    if (!(Number(now.tabellen[t].anzahl) <= frozen.tabellen[t].anzahl)) abweichungen.push(`${t}.anzahl`);
    if (t !== 'backup_chunks' && !(Number(now.tabellen[t].maxZeit) <= frozen.tabellen[t].maxZeit)) abweichungen.push(`${t}.maxZeit`);
  }
  return { ok: abweichungen.length === 0, abweichungen };
}

/* ---------- einspielen ---------- */

/** Seite öffnen (ECDH mit dem Einmal-Schlüssel → HKDF-SHA256 → AES-256-GCM, AAD Tabelle und Fortsetzung) → { next, rows, sha256 } */
export function decryptPage(privateKey, envelope, { tabelle, nach }) {
  const epk = Buffer.from(envelope.epk, 'base64url');
  if (epk.length !== 65 || epk[0] !== 4) throw new Error('epk');
  const publicKey = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(epk.subarray(1, 33)), y: b64u(epk.subarray(33)) }, format: 'jwk' });
  const shared = diffieHellman({ privateKey, publicKey });
  const key = Buffer.from(hkdfSync('sha256', shared, epk, Buffer.from(INFO, 'utf8'), 32));
  const data = Buffer.from(envelope.ct, 'base64url');
  const iv = Buffer.from(envelope.iv, 'base64url');
  if (iv.length !== 12 || data.length < 16) throw new Error('iv');
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(`${INFO}|${tabelle}|${nach}`, 'utf8'));
  decipher.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

/* Zeilen prüfen und umrechnen: → { values (für INSERT), agg-Beiträge }. Wirft Error (→ Klasse „ungueltig“). */
function parseJson(text) {
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const VALIDATE = {
  messages(r) {
    const b = parseJson(r.body);
    if (!ROWID_RE.test(String(r.id)) || typeof r.id !== 'string' || !ID_RE.test(String(r.box_id)) || !isInt(r.created_at, 1)) return null;
    if (!b || b.v !== 1 || !isB64(b.epk, 87, 87) || !isB64(b.iv, 16, 16) || !isB64(b.ct, 24, 16 * 1024)) return null;
    return { text: JSON.stringify({ v: 1, epk: b.epk, iv: b.iv, ct: b.ct }) };
  },
  directory(r) {
    const b = parseJson(r.body);
    if (!ID_RE.test(String(r.dir_id)) || !ID_RE.test(String(r.box_id)) || !isInt(r.updated_at, 1)) return null;
    if (!b || !isB64(b.iv, 16, 16) || !isB64(b.ct, 24, 4 * 1024)) return null;
    return { text: JSON.stringify({ iv: b.iv, ct: b.ct }) };
  },
  backups(r) {
    const devices = parseJson(r.devices);
    if (!KEY_RE.test(String(r.id)) || !isInt(r.version, 1) || !isInt(r.updated_at, 1) || !isInt(r.seen_at, 1)) return null;
    if (!KEY_RE.test(String(r.auth_hash)) || !KEY_RE.test(String(r.admin_hash)) || !isB64(r.iv, 16, 16) || (r.z !== 0 && r.z !== 1)) return null;
    if (!isInt(r.chunks, 1, 8) || !isInt(r.size, 24, 8 * 90000) || typeof r.writer !== 'string' || !ROWID_RE.test(r.writer)) return null;
    if (!Array.isArray(devices) || devices.length > 20 || !devices.every((d) => typeof d === 'string' && KEY_RE.test(d))) return null;
    return { text: JSON.stringify(devices) };
  },
  backup_chunks(r) {
    if (!KEY_RE.test(String(r.backup_id)) || !isInt(r.idx, 0, 7) || !isB64(r.data, 1, 90000)) return null;
    return {};
  },
};

function emptyAgg() {
  return {
    messages: { anzahl: 0, maxZeit: 0, summe: 0 },
    directory: { anzahl: 0, maxZeit: 0, summe: 0 },
    backups: { anzahl: 0, maxZeit: 0, summe: 0, stuecke: 0, groesse: 0 },
    backup_chunks: { anzahl: 0, laenge: 0 },
  };
}

/** Bisherige Dateien von neu.sqlite (auch halbe von einem abgebrochenen Lauf) entfernen */
function removeDbFiles(base) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      unlinkSync(base + suffix);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
}

/**
 * Einspielen. Gibt immer einen Bericht zurück ({ ergebnis: 'ok' | 'abgebrochen', klasse, … }); Schlüsselfehler (ProtectionError)
 * und ungültige Angaben werden als Klasse „schluessel“ bzw. „argumente“ berichtet.
 */
export async function einspielen({ probe = false, standFile, seitenDir, keyFile, dataDir, values, now = () => Date.now() }) {
  const t0 = now();
  const report = {
    v: 1,
    ergebnis: 'abgebrochen',
    klasse: null,
    probe,
    ohneAbweichung: false,
    abweichungen: [],
    tabellen: Object.fromEntries(TABLES.map((t) => [t, { stand: 0, abgeholt: 0, eingespielt: 0 }])),
    uebersprungen: 0,
    seiten: 0,
    anfragen: 0,
    abholenMs: 0,
    gesamtSha256: null,
    groesse: { summe: 0, grenze: 0 },
    dbBytes: 0,
    dbGrenze: 0,
    dauerMs: 0,
  };
  let release = null;
  let d1 = null;
  const base = join(dataDir, NEW_DB);
  const building = `${base}.bau`;
  try {
    checkDataDir(dataDir);
    const stand = readStand(standFile);
    for (const t of TABLES) report.tabellen[t].stand = stand.tabellen[t].anzahl;
    const privateKey = loadPrivateKey(keyFile, 'Der Entschlüsselungs-Schlüssel');
    if (stand.schluessel?.verschluesselung !== fingerprint(rawPublicKey(privateKey))) throw new ToolError('Der Stand stammt von einem Worker mit einem anderen Verschlüsselungs-Schlüssel.', 'schluessel');
    if (!probe && !stand.eingefroren) throw new ToolError('Der Stand wurde nicht eingefroren abgeholt (ohne --probe Pflicht).', 'nicht-eingefroren');
    report.groesse = { summe: stand.tabellen.backups.groesse, grenze: Math.floor(0.8 * values.SYNC_MAX_TOTAL_CHARS) };
    report.dbGrenze = Math.floor(0.8 * values.PD_MAX_DB_BYTES);
    if (report.groesse.summe > report.groesse.grenze) throw new ToolError('Die Cloud-Sicherungen sind zusammen größer als 80 % von SYNC_MAX_TOTAL_CHARS.', 'platz');

    checkFolder(seitenDir);
    let done;
    try {
      done = JSON.parse(readSmallFile(join(seitenDir, 'fertig.json'), 64 * 1024, 'seiten/fertig.json').toString('utf8'));
    } catch (err) {
      if (err instanceof ToolError) throw new ToolError('Die Seiten sind unvollständig (fertig.json fehlt).', 'unvollstaendig');
      throw new ToolError('seiten/fertig.json ist kein JSON.', 'unvollstaendig');
    }
    if (done?.v !== 1 || !TABLES.every((t) => isInt(done.tabellen?.[t], 1, PAGE_LIMIT))) throw new ToolError('seiten/fertig.json hat nicht das erwartete Format.', 'unvollstaendig');
    const files = new Set(readdirSync(seitenDir).filter((f) => PAGE_FILE_RE.test(f)));
    const expected = TABLES.reduce((a, t) => a + done.tabellen[t], 0);
    if (files.size !== expected) throw new ToolError('Die Zahl der Seiten passt nicht zu fertig.json.', 'unvollstaendig');
    report.anfragen = isInt(done.anfragen) ? done.anfragen : 0;
    report.abholenMs = isInt(done.dauerMs) ? done.dauerMs : 0;

    const protection = await createProtection(keysOf(values));
    const { acquireLock } = await import('./runtime.mjs');
    try {
      release = acquireLock(dataDir, LOCK);
    } catch {
      throw new ToolError('Ein anderes Einspielen läuft gerade.', 'laeuft');
    }
    removeDbFiles(base);
    removeDbFiles(building);
    const { openD1 } = await import('./d1.mjs');
    d1 = openD1(building);
    const db = d1.db;
    await protection.check(db); // leere Datenbank: bekommt die Kennung des Schutzes
    // Tabellen genau so anlegen, wie der Dienst es tut (der Worker legt sie bei der ersten Anfrage an)
    const env = { DB: d1, RUNTIME: 'server', PROTECTION: protection };
    const probeRes = await worker.fetch(new Request(`http://localhost/v1/directory/${'A'.repeat(32)}`, { headers: { 'CF-Connecting-IP': '127.0.0.1' } }), env);
    if (probeRes.status !== 200) throw new ToolError('Die Tabellen ließen sich nicht anlegen.', 'fehler');

    const insert = {
      messages: db.prepare('INSERT INTO messages (id, box_id, created_at, body) VALUES (?, ?, ?, ?)'),
      directory: db.prepare('INSERT INTO directory (dir_id, box_id, updated_at, body) VALUES (?, ?, ?, ?)'),
      backups: db.prepare('INSERT INTO backups (id, version, updated_at, seen_at, auth_hash, admin_hash, devices, iv, z, chunks, size, writer) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
      backup_chunks: db.prepare('INSERT INTO backup_chunks (backup_id, idx, data) VALUES (?, ?, ?)'),
    };
    const agg = emptyAgg();
    const backups = new Map(); // alte Kennung → { id, writer, chunks, size, seen: Set, length }
    const pageHashes = createHash('sha256');

    // Zeile → Werte für INSERT (versiegelt bzw. als HMAC)
    const convert = {
      async messages(r, v) {
        const box = await protection.idx('msgbox', r.box_id);
        const a = agg.messages;
        a.anzahl++;
        a.maxZeit = Math.max(a.maxZeit, r.created_at);
        a.summe += r.created_at % 1e9;
        return [r.id, box, r.created_at, await protection.seal(v.text, `msg|${box}|${r.id}`, 1024)];
      },
      async directory(r, v) {
        const dir = await protection.idx('dir', r.dir_id);
        const a = agg.directory;
        a.anzahl++;
        a.maxZeit = Math.max(a.maxZeit, r.updated_at);
        a.summe += r.updated_at % 1e9;
        return [dir, await protection.idx('dirbox', r.box_id), r.updated_at, await protection.seal(v.text, `dir|${dir}`, 512)];
      },
      async backups(r, v) {
        if (backups.has(r.id)) throw new Error('doppelt');
        const id = await protection.idx('cloud', r.id);
        backups.set(r.id, { id, writer: r.writer, chunks: r.chunks, size: r.size, seen: new Set(), length: 0 });
        const a = agg.backups;
        a.anzahl++;
        a.maxZeit = Math.max(a.maxZeit, r.updated_at, r.seen_at);
        a.summe += r.version;
        a.stuecke += r.chunks;
        a.groesse += r.size;
        return [id, r.version, r.updated_at, r.seen_at, await protection.idx('auth', r.auth_hash), await protection.idx('admin', r.admin_hash), await protection.seal(v.text, `dev|${id}`), r.iv, r.z, r.chunks, r.size, r.writer];
      },
      async backup_chunks(r) {
        const a = agg.backup_chunks;
        a.anzahl++;
        a.laenge += r.data.length;
        const parent = backups.get(r.backup_id);
        // Stücke ohne Sicherung oder hinter der letzten Nummer liest der Dienst nie – sie werden nicht übernommen (gezählt)
        if (!parent || r.idx >= parent.chunks) {
          report.uebersprungen++;
          return null;
        }
        if (parent.seen.has(r.idx)) throw new Error('doppelt');
        parent.seen.add(r.idx);
        parent.length += r.data.length;
        return [parent.id, r.idx, await protection.seal(r.data, `chunk|${parent.id}|${r.idx}|${parent.writer}`)];
      },
    };

    for (const tabelle of TABLES) {
      let nach = 0;
      for (let n = 0; n < done.tabellen[tabelle]; n++) {
        const name = `${tabelle}-${String(n).padStart(6, '0')}.json`;
        const where = `Seite ${n + 1} der Tabelle ${tabelle}`;
        if (!files.has(name)) throw new ToolError(`${where} fehlt.`, 'unvollstaendig');
        let envelope;
        try {
          envelope = JSON.parse(readSmallFile(join(seitenDir, name), MAX_ENVELOPE, where).toString('utf8'));
        } catch (err) {
          if (err instanceof ToolError) throw err;
          throw new ToolError(`${where} ist kein JSON.`, 'ungueltig');
        }
        if (envelope?.v !== 1 || envelope.tabelle !== tabelle || envelope.nach !== nach || !isB64(envelope.epk, 87, 87) || !isB64(envelope.iv, 16, 16) || !isB64(envelope.ct, 22, MAX_ENVELOPE)) {
          throw new ToolError(`${where} gehört nicht an diese Stelle.`, 'unvollstaendig');
        }
        let page;
        try {
          page = decryptPage(privateKey, envelope, { tabelle, nach });
        } catch {
          throw new ToolError(`${where} lässt sich nicht öffnen.`, 'ungueltig');
        }
        const last = n === done.tabellen[tabelle] - 1;
        const nextOk = last ? page?.next === null : Number.isSafeInteger(page?.next) && page.next > nach;
        if (page?.v !== 1 || page.tabelle !== tabelle || page.nach !== nach || page.next !== envelope.next || !nextOk || !Array.isArray(page.rows) || typeof page.sha256 !== 'string') {
          throw new ToolError(`${where}: Kette der Seiten unterbrochen.`, 'unvollstaendig');
        }
        if (b64u(createHash('sha256').update(JSON.stringify(page.rows)).digest()) !== page.sha256) throw new ToolError(`${where}: Prüfsumme stimmt nicht.`, 'ungueltig');
        if (!page.rows.length && !last) throw new ToolError(`${where} ist leer.`, 'ungueltig');
        pageHashes.update(`${tabelle}:${page.sha256}\n`);
        report.seiten++;
        report.tabellen[tabelle].abgeholt += page.rows.length;

        const inserts = [];
        for (const r of page.rows) {
          const v = r && typeof r === 'object' ? VALIDATE[tabelle](r) : null;
          if (!v) throw new ToolError(`${where}: eine Zeile ist ungültig.`, 'ungueltig');
          let out;
          try {
            out = await convert[tabelle](r, v);
          } catch {
            throw new ToolError(`${where}: eine Zeile kommt doppelt vor.`, 'ungueltig');
          }
          if (out) inserts.push(out);
        }
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const v of inserts) insert[tabelle].run(...v);
          db.exec('COMMIT');
        } catch {
          db.exec('ROLLBACK');
          throw new ToolError(`${where}: Zeilen ließen sich nicht schreiben (doppelte Kennung?).`, 'ungueltig');
        }
        report.tabellen[tabelle].eingespielt += inserts.length;
        nach = page.next ?? nach;
      }
    }
    report.gesamtSha256 = pageHashes.digest('hex');

    // Vergleich mit dem Stand: Klartext der Seiten …
    const abweichungen = [];
    for (const t of TABLES) for (const [f, v] of Object.entries(agg[t])) if (v !== stand.tabellen[t][f]) abweichungen.push(`${t}.${f}`);
    // … jede Sicherung mit allen Stücken …
    let incomplete = 0;
    for (const b of backups.values()) if (b.seen.size !== b.chunks || b.length !== b.size) incomplete++;
    if (incomplete) abweichungen.push('backups.stuecke-vollstaendig');
    // … und die neue Datenbank (Zahlen der Klartext-Spalten, jeder versiegelte Wert öffnet sich, Kennung des Schutzes)
    for (const a of compareWithStand(aggregates(db), stand)) if (!abweichungen.includes(a)) abweichungen.push(`neu:${a}`);
    await protection.check(db);
    const scan = await protection.scan(db);
    if (scan.messages !== agg.messages.anzahl || scan.directory !== agg.directory.anzahl || scan.backups !== agg.backups.anzahl || scan.chunks !== agg.backups.stuecke) abweichungen.push('neu:geprueft');
    const integrity = db.prepare('PRAGMA integrity_check').all();
    if (!(integrity.length === 1 && integrity[0].integrity_check === 'ok')) abweichungen.push('neu:integrity_check');
    report.abweichungen = abweichungen;
    if (abweichungen.length) throw new ToolError(`Abweichung vom Stand: ${abweichungen.join(', ')}.`, 'abweichung');

    // WAL zurückschreiben und ohne WAL abschließen: es bleibt nur die eine Datei
    d1.checkpoint();
    report.dbBytes = d1.sizeBytes();
    if (report.dbBytes >= report.dbGrenze) throw new ToolError('Die neue Datenbank ist größer als 80 % von PD_MAX_DB_BYTES.', 'platz');
    const mode = db.prepare('PRAGMA journal_mode = DELETE').get();
    if (String(mode?.journal_mode).toLowerCase() !== 'delete') throw new ToolError('journal_mode=DELETE ließ sich nicht setzen.', 'fehler');
    d1.close();
    d1 = null;
    for (const suffix of ['-wal', '-shm', '-journal']) if (existsSync(building + suffix)) throw new ToolError(`Nach dem Abschluss liegt noch eine Datei ${suffix}.`, 'fehler');
    if (probe) removeDbFiles(building);
    else renameSync(building, base);
    report.ergebnis = 'ok';
    report.ohneAbweichung = true;
  } catch (err) {
    if (err instanceof ToolError) report.klasse = err.klasse;
    else if (err instanceof ProtectionError) report.klasse = 'schluessel';
    else report.klasse = 'fehler';
    report.meldung = err instanceof ToolError || err instanceof ProtectionError ? err.message : `Fehler (${err?.name || 'Error'})`;
    report.code = err instanceof ToolError ? err.code : err instanceof ProtectionError ? 3 : 1;
    try {
      d1?.close();
    } catch {}
    d1 = null;
    try {
      removeDbFiles(building);
    } catch {}
  } finally {
    report.dauerMs = now() - t0;
    release?.();
  }
  return report;
}

/** Bericht als Datei (für die Systemebene: höchstens 64 KB, für die Gruppe lesbar) */
export function writeReport(path, report) {
  const text = `${JSON.stringify(report)}\n`;
  if (Buffer.byteLength(text) > MAX_REPORT) throw new ToolError('Der Bericht wäre größer als 64 KB.', 'fehler');
  writeFileAtomic(path, text);
}

/* ---------- Befehlszeile ---------- */

const USAGE = 'Aufruf: node server/migrate.mjs abholen stand|seiten|einfrieren|auftauen|nachkontrolle --quelle <URL> --signatur <Datei> … | einspielen [--probe] --stand <Datei> --seiten <Verzeichnis> --schluessel <Datei> --daten <Verzeichnis> --umgebung <Datei> [--bericht <Datei>]';

export async function main(argv, { stdout = (t) => process.stdout.write(t), stderr = (t) => process.stderr.write(t), fetchImpl, waits } = {}) {
  const [command, sub, ...rest] = argv;
  try {
    if (command === 'abholen') {
      const flags = { stand: ['ordner'], seiten: ['ordner'], einfrieren: ['bis'], auftauen: [], nachkontrolle: ['stand'] }[sub];
      if (!flags) throw new ToolError(USAGE, 'argumente', 2);
      const args = parseToolArgs(rest, { flags: ['quelle', 'signatur', ...flags] });
      for (const f of ['quelle', 'signatur', ...flags]) if (!args[f]) throw new ToolError(`abholen ${sub}: --${f} fehlt.`, 'argumente', 2);
      const privateKey = loadPrivateKey(resolve(args.signatur), 'Der Signatur-Schlüssel');
      const client = createClient({ source: args.quelle, privateKey, ...(fetchImpl ? { fetchImpl } : {}), ...(waits ? { waits } : {}) });
      let result;
      if (sub === 'stand') result = await abholenStand({ client, ordner: resolve(args.ordner), publicKeyFingerprint: fingerprint(rawPublicKey(privateKey)) });
      else if (sub === 'seiten') result = await abholenSeiten({ client, ordner: resolve(args.ordner) });
      else if (sub === 'einfrieren') result = await abholenEinfrieren({ client, bis: args.bis });
      else if (sub === 'auftauen') result = await abholenAuftauen({ client });
      else result = await nachkontrolle({ client, standFile: resolve(args.stand) });
      stdout(`${JSON.stringify({ befehl: `abholen ${sub}`, ok: result.ok !== false, ...result, anfragen: client.requests })}\n`);
      return result.ok === false ? 1 : 0;
    }
    if (command === 'einspielen') {
      const args = parseToolArgs([sub, ...rest].filter((a) => a !== undefined), { flags: ['stand', 'seiten', 'schluessel', 'daten', 'umgebung', 'bericht'], switches: ['probe'] });
      for (const f of ['stand', 'seiten', 'schluessel', 'daten', 'umgebung']) if (!args[f]) throw new ToolError(`einspielen: --${f} fehlt.`, 'argumente', 2);
      const values = readValues({ envFile: resolve(args.umgebung) });
      const report = await einspielen({
        probe: args.probe === true,
        standFile: resolve(args.stand),
        seitenDir: resolve(args.seiten),
        keyFile: resolve(args.schluessel),
        dataDir: resolve(args.daten),
        values,
      });
      const { meldung, code, ...clean } = report;
      if (args.bericht) writeReport(resolve(args.bericht), clean);
      stdout(`${JSON.stringify(args.bericht ? { befehl: 'einspielen', ergebnis: clean.ergebnis, klasse: clean.klasse, ohneAbweichung: clean.ohneAbweichung, gesamtSha256: clean.gesamtSha256, dauerMs: clean.dauerMs } : { befehl: 'einspielen', ...clean })}\n`);
      if (clean.ergebnis !== 'ok') {
        stderr(`einspielen: abgebrochen (${clean.klasse}) – ${meldung}\n`);
        return code === 2 || code === 3 ? code : 1;
      }
      return 0;
    }
    throw new ToolError(USAGE, 'argumente', 2);
  } catch (err) {
    const name = command === 'abholen' && sub ? `abholen ${sub}` : command || 'migrate';
    if (err instanceof ProtectionError) {
      stderr(`${name}: Schlüssel – ${err.message}\n`);
      return 3;
    }
    if (err instanceof ToolError) {
      stderr(`${name}: ${err.message}\n`);
      return err.code;
    }
    stderr(`${name}: Fehler (${err?.name || 'Error'}${err?.code ? `, ${err.code}` : ''}).\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  quietSqliteWarning();
  // abholen: Seiten für die Gruppe (pd-app) lesbar – die Unit setzt UMask=0027; einspielen: nur für den Benutzer
  if (process.argv[2] === 'einspielen') process.umask(0o077);
  process.exitCode = await main(process.argv.slice(2));
}
