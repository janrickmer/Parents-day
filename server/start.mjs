#!/usr/bin/env node
// start.mjs – startet ParentsDay (Briefkasten und Cloud-Sicherung) als Node-Prozess. Muster: Unterricks server/start.mjs.
//   Entwicklung: node server/start.mjs --daten .daten --port 8080 [--statisch public] [--umgebung <Datei>]
//   Server:      node server/start.mjs --serverbetrieb --systemd-socket --daten /var/lib/parentsday --umgebung /etc/parentsday/parentsday.env
// Einzelheiten der Einstellungen: server/settings.mjs; Ablauf: server/runtime.mjs; Betrieb: docs/SERVER.md.
// Exit-Codes: 0 normal beendet (SIGTERM/SIGINT), 1 Fehler, 2 ungültige Einstellungen, 3 Schutzprüfung gescheitert (Schlüssel fehlen
// oder passen nicht zur Datenbank, ein gespeicherter Wert lässt sich nicht öffnen). Meldungen nennen nie den Wert eines Geheimnisses.
import { readFileSync, statSync } from 'node:fs';

// alles, was die Laufzeit anlegt (Datenbank, Sperrdatei), nur für den eigenen Benutzer
process.umask(0o077);

// node:sqlite meldet sich in Node 22 bei jedem Start als „experimentell“ – nur diese eine Warnung nicht ins Protokoll
const printWarning = process.listeners('warning').slice();
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning?.name === 'ExperimentalWarning' && /SQLite/i.test(String(warning.message))) return;
  for (const listener of printWarning) listener(warning);
});

// erst nach dem Filter laden (runtime.mjs lädt node:sqlite)
const { createSettings, SettingsError } = await import('./settings.mjs');
const { ProtectionError } = await import('./protection.mjs');
const { startRuntime } = await import('./runtime.mjs');

const exitCode = (err) => (err instanceof ProtectionError ? 3 : err instanceof SettingsError ? 2 : 1);
const text = (err) => (err instanceof ProtectionError || err instanceof SettingsError ? err.message : `${err?.name || 'Fehler'}: ${err?.message || String(err)}`);

let settings;
try {
  settings = createSettings({
    argv: process.argv.slice(2),
    env: process.env,
    readFile: (path) => ({ text: readFileSync(path, 'utf8'), mode: statSync(path).mode }),
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    pid: process.pid,
  });
} catch (err) {
  console.error(`ParentsDay startet nicht: ${err instanceof ProtectionError || err instanceof SettingsError ? err.message : 'Einstellungen nicht lesbar.'}`);
  process.exit(err instanceof ProtectionError ? 3 : 2);
}
for (const w of settings.warnings) console.error(`Hinweis: ${w}`);

let runtime;
try {
  runtime = await startRuntime(settings);
} catch (err) {
  console.error(`ParentsDay startet nicht: ${text(err)}`);
  process.exit(exitCode(err));
}

// Die Handler stehen vor der Meldung „läuft“: Ein SIGTERM gleich nach der Meldung (Tests, systemd) träfe sonst einen Prozess
// ohne Handler – er endete hart, ohne die Datenbank sauber zu schließen.
let ending = false;
const stop = async (signal) => {
  if (ending) return;
  ending = true;
  console.log(`ParentsDay beendet sich (${signal}) …`);
  try {
    await runtime.stop(10e3);
  } catch (err) {
    console.error(`Beim Beenden: ${err?.name || 'Fehler'}`);
    process.exit(1);
  }
  process.exit(0);
};
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));

const a = runtime.address;
const where = a.fd !== undefined ? 'Socket von systemd' : a.socket ? `Unix-Socket ${a.socket}` : `http://127.0.0.1:${a.port}`;
// Zahlen nur in der Entwicklung – das Protokoll des Servers verrät keine Nutzung
const s = runtime.scan;
const checked = settings.serverMode ? 'alle gespeicherten Werte geprüft' : `geprüft: ${s.messages} Rückmeldungen, ${s.directory} Verzeichniseinträge, ${s.backups} Sicherungen, ${s.chunks} Stücke`;
console.log(`ParentsDay läuft (${settings.serverMode ? 'Server-Betrieb' : 'Entwicklung'}): ${where} – ${checked}`);
