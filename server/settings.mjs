// settings.mjs – Einstellungen der ParentsDay-Laufzeit aus Befehlszeile, Prozessumgebung und Umgebungsdatei; reine Funktionen
// (kein Start, Dateien liest die übergebene Funktion readFile).
//
// Befehlszeile:
//   --serverbetrieb            Betrieb auf dem Server (systemd-Unit, docs/SERVER.md)
//   --systemd-socket           den Socket von systemd übernehmen (Dateideskriptor 3; LISTEN_FDS=1, LISTEN_PID = dieser Prozess)
//   --socket <Pfad>            selbst einen Unix-Socket anlegen (nur Entwicklung und Tests)
//   --port <Zahl>              an 127.0.0.1 lauschen, 0 = freier Port (nur Entwicklung und Tests)
//   --daten <Verzeichnis>      Pflicht: db.sqlite und laeuft.pid
//   --umgebung <Datei>         Umgebungsdatei: Zeilen NAME=Wert, # Kommentar (Wert optional in "…" oder '…')
//   --statisch <Verzeichnis>   die gebaute Seite mit ausliefern (nur Entwicklung und Tests, server/dev-static.mjs)
// Genau eine Adresse: --systemd-socket, --socket oder --port.
// Server-Betrieb: nur --systemd-socket (kein --port, --socket, --statisch – die Dateien liefert Caddy aus); nie als root;
// --umgebung Pflicht und ohne Rechte für andere; die Schlüssel Pflicht (fehlen sie oder sind ungültig: Exit-Code 3).
// Das Datenverzeichnis prüft runtime.mjs (im Server-Betrieb muss es vorhanden und nur für den Benutzer sein: 0700).
//
// Werte (aus der Prozessumgebung, die Umgebungsdatei gewinnt; andere Namen werden nicht weitergegeben):
//   für den Worker: ALLOWED_ORIGINS, POSTS_PER_MINUTE, SYNC_WRITES_PER_MINUTE, SYNC_MAX_TOTAL_CHARS (Vorgabe 100 000 000),
//                   MAX_BOX_BYTES (8 000 000), POST_BYTES_PER_DAY (5 000 000)
//   Schlüssel:      PD_SEAL_KEYS, PD_INDEX_KEYS (server/protection.mjs)
//   für die Laufzeit: PD_MAX_DB_BYTES (400 000 000), PD_MIN_FREE_PERCENT (15)
// Meldungen nennen nie den Wert einer Einstellung – nur ihren Namen.
import { resolve } from 'node:path';
import { validateKeys } from './protection.mjs';

export const WORKER_VALUES = ['ALLOWED_ORIGINS', 'POSTS_PER_MINUTE', 'SYNC_WRITES_PER_MINUTE', 'SYNC_MAX_TOTAL_CHARS', 'MAX_BOX_BYTES', 'POST_BYTES_PER_DAY'];
export const SECRET_VALUES = ['PD_SEAL_KEYS', 'PD_INDEX_KEYS'];
export const RUNTIME_VALUES = ['PD_MAX_DB_BYTES', 'PD_MIN_FREE_PERCENT'];
const NUMBERS = ['POSTS_PER_MINUTE', 'SYNC_WRITES_PER_MINUTE', 'SYNC_MAX_TOTAL_CHARS', 'MAX_BOX_BYTES', 'POST_BYTES_PER_DAY', 'PD_MAX_DB_BYTES'];
export const DEFAULTS = {
  SYNC_MAX_TOTAL_CHARS: '100000000',
  MAX_BOX_BYTES: '8000000',
  POST_BYTES_PER_DAY: '5000000',
  PD_MAX_DB_BYTES: '400000000',
  PD_MIN_FREE_PERCENT: '15',
};
const FLAGS_WITH_VALUE = new Set(['socket', 'port', 'daten', 'umgebung', 'statisch']);
const SWITCHES = new Set(['serverbetrieb', 'systemd-socket']);

/** Ungültige Einstellungen → Exit-Code 2 */
export class SettingsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SettingsError';
  }
}
const fail = (message) => new SettingsError(message);

/** Umgebungsdatei lesen: NAME=Wert je Zeile, # Kommentar. Wirft mit Zeilennummer, nie mit Wert. */
export function parseEnvFile(text) {
  const out = {};
  String(text)
    .split(/\r?\n/)
    .forEach((line, i) => {
      const t = line.trim();
      if (!t || t.startsWith('#')) return;
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(t);
      if (!m) throw fail(`Umgebungsdatei, Zeile ${i + 1}: erwartet NAME=Wert.`);
      let v = m[2].trim();
      if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) v = v.slice(1, -1);
      out[m[1]] = v;
    });
  return out;
}

/** Befehlszeile → { name: Wert } bzw. { schalter: true } */
export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    const m = /^--([a-z][a-z-]*)(?:=(.*))?$/.exec(a);
    // nur den Namen nennen, nie einen Wert (ein versehentlich übergebenes Geheimnis landete sonst im Protokoll)
    if (!m || (!FLAGS_WITH_VALUE.has(m[1]) && !SWITCHES.has(m[1]))) {
      const name = /^--[A-Za-z][\w-]{0,30}/.exec(a);
      throw fail(`Unbekannter Parameter: ${name ? name[0] : '(ein Wert ohne Parameternamen)'} (erlaubt: --serverbetrieb, --systemd-socket, --socket, --port, --daten, --umgebung, --statisch).`);
    }
    if (m[1] in out) throw fail(`Parameter --${m[1]} doppelt angegeben.`);
    if (SWITCHES.has(m[1])) {
      if (m[2] !== undefined) throw fail(`Parameter --${m[1]} hat keinen Wert.`);
      out[m[1]] = true;
      continue;
    }
    const v = m[2] !== undefined ? m[2] : argv[++i];
    if (v === undefined || v === '' || String(v).startsWith('--')) throw fail(`Parameter --${m[1]} braucht einen Wert.`);
    out[m[1]] = String(v);
  }
  return out;
}

/**
 * Alles zusammen → { serverMode, listen ({fd:3} | {socket} | {port}), mode ('socket' | 'port'), dataDir, envFile, staticDir,
 * workerValues, keys ({PD_SEAL_KEYS, PD_INDEX_KEYS} | null), maxDbBytes, minFreePercent, warnings }.
 * readFile(pfad) → { text, mode } (für Tests austauschbar); env: Prozessumgebung; uid, pid: eigener Prozess.
 * Wirft SettingsError (Exit-Code 2) bzw. ProtectionError aus protection.mjs, wenn Schlüssel fehlen oder ungültig sind (Exit-Code 3).
 */
export function createSettings({ argv = [], env = {}, readFile, uid = null, pid = process.pid } = {}) {
  const cli = parseArgs(argv);
  const serverMode = cli.serverbetrieb === true;
  const warnings = [];

  const addresses = ['systemd-socket', 'socket', 'port'].filter((k) => cli[k] !== undefined);
  if (serverMode) {
    for (const k of ['port', 'socket', 'statisch']) if (cli[k] !== undefined) throw fail(`Im Server-Betrieb ist --${k} nicht erlaubt (der Socket kommt von systemd, die Seite liefert Caddy aus).`);
    if (!cli['systemd-socket']) throw fail('Im Server-Betrieb fehlt --systemd-socket.');
    if (uid === 0) throw fail('Im Server-Betrieb läuft ParentsDay nie als root – bitte unter dem Benutzer des Programms starten.');
    if (!cli.umgebung) throw fail('Im Server-Betrieb fehlt die Umgebungsdatei (--umgebung).');
  }
  if (addresses.length !== 1) throw fail('Genau eine Adresse angeben: --systemd-socket, --socket <Pfad> oder --port <Zahl>.');

  let listen;
  if (cli['systemd-socket']) {
    if (env.LISTEN_FDS !== '1' || Number(env.LISTEN_PID) !== pid) throw fail('--systemd-socket ohne übergebenen Socket (LISTEN_FDS=1 und LISTEN_PID dieses Prozesses erwartet).');
    listen = { fd: 3 };
  } else if (cli.socket) {
    listen = { socket: resolve(cli.socket) };
  } else {
    const port = Number(cli.port);
    if (!/^\d{1,5}$/.test(cli.port) || port > 65535) throw fail('Ungültiger Port.');
    listen = { port };
  }
  if (!cli.daten) throw fail('Das Datenverzeichnis fehlt (--daten).');

  // Werte: erst die Prozessumgebung (nur bekannte Namen), dann die Umgebungsdatei
  const known = [...WORKER_VALUES, ...SECRET_VALUES, ...RUNTIME_VALUES];
  const values = {};
  for (const n of known) if (typeof env[n] === 'string' && env[n] !== '') values[n] = env[n];
  if (cli.umgebung) {
    let file;
    try {
      file = readFile(resolve(cli.umgebung));
    } catch (err) {
      throw fail(`Die Umgebungsdatei lässt sich nicht lesen (${err?.code || 'Fehler'}).`);
    }
    if (serverMode && file.mode !== undefined && file.mode & 0o007) {
      throw fail('Die Umgebungsdatei ist für andere Benutzer zugänglich – im Server-Betrieb nicht erlaubt (chmod 600 oder 640).');
    }
    for (const [k, v] of Object.entries(parseEnvFile(file.text))) {
      if (known.includes(k)) values[k] = v;
      else warnings.push(`Unbekannter Eintrag in der Umgebungsdatei wird nicht weitergegeben: ${k}`);
    }
  }
  for (const k of Object.keys(values)) if (values[k] === '') delete values[k];
  for (const [k, v] of Object.entries(DEFAULTS)) if (values[k] === undefined) values[k] = v;
  for (const k of NUMBERS) {
    if (values[k] !== undefined && (!/^[1-9][0-9]{0,14}$/.test(values[k]) || !Number.isSafeInteger(Number(values[k])))) throw fail(`${k} muss eine positive ganze Zahl sein.`);
  }
  if (!/^[0-9]{1,2}$/.test(values.PD_MIN_FREE_PERCENT)) throw fail('PD_MIN_FREE_PERCENT muss eine ganze Zahl von 0 bis 99 sein.');

  // Schlüssel: im Server-Betrieb Pflicht; in der Entwicklung legt runtime.mjs ohne Angabe Wegwerf-Schlüssel im Datenverzeichnis an
  let keys = null;
  if (serverMode || values.PD_SEAL_KEYS !== undefined || values.PD_INDEX_KEYS !== undefined) {
    validateKeys(values);
    keys = { PD_SEAL_KEYS: values.PD_SEAL_KEYS, PD_INDEX_KEYS: values.PD_INDEX_KEYS };
  }

  const workerValues = {};
  for (const k of WORKER_VALUES) if (values[k] !== undefined) workerValues[k] = values[k];
  return {
    serverMode,
    listen,
    mode: listen.port !== undefined ? 'port' : 'socket',
    dataDir: resolve(cli.daten),
    envFile: cli.umgebung ? resolve(cli.umgebung) : null,
    staticDir: cli.statisch ? resolve(cli.statisch) : null,
    workerValues,
    keys,
    maxDbBytes: Number(values.PD_MAX_DB_BYTES),
    minFreePercent: Number(values.PD_MIN_FREE_PERCENT),
    warnings,
  };
}
