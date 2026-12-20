// Hilfen für die Tests des Umzugs (server/migrate.mjs) und der Werkzeuge (server/tool.mjs): Daten über die Schnittstelle anlegen,
// den Dienst (server/start.mjs) als eigenen Prozess starten, Wegwerf-Schlüssel und Umgebungsdateien. Nur lokal, nur Wegwerf-Werte.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createTeacherMailbox, decryptForTeacher, encryptForTeacher } from '../../js/core/mailbox.js';
import { deriveCloudKeys, newDeviceSecret, hashOf, encryptCloudData, decryptCloudData } from '../../js/core/cloud.js';
import { newKey } from '../../server/protection.mjs';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const START = path.join(ROOT, 'server/start.mjs');
export const MIGRATE = path.join(ROOT, 'server/migrate.mjs');
export const TOOL = path.join(ROOT, 'server/tool.mjs');
export const BUILD = path.join(ROOT, 'server/build.mjs');

const dirs = [];
/** Temporäres Verzeichnis (0700), wird mit cleanupDirs() entfernt */
export function tmpDir(prefix = 'pd-umzug-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}
export function cleanupDirs() {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}

export const freshKeys = () => ({ PD_SEAL_KEYS: `1:${newKey()}`, PD_INDEX_KEYS: newKey() });

/** Umgebungsdatei (0600) mit den Schlüsseln und weiteren Werten */
export function writeEnv(file, values) {
  fs.writeFileSync(file, `# Wegwerf-Werte für den Test\n${Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n')}\n`, { mode: 0o600 });
  return file;
}

/** Werte, wie tool.mjs readValues sie liefert */
export const valuesOf = (keys, extra = {}) => ({ ...keys, SYNC_MAX_TOTAL_CHARS: 100000000, PD_MAX_DB_BYTES: 400000000, MAX_BOX_BYTES: 8000000, ...extra });

/** Node-Skript ausführen → { code, out, err } */
export function runNode(args, { env = {}, timeout = 60000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code ?? signal, out, err });
    });
  });
}

/**
 * Dienst starten (server/start.mjs, Entwicklungsbetrieb, 127.0.0.1, freier Port) auf einem Datenverzeichnis mit einer
 * Umgebungsdatei. start: anderes start.mjs (z. B. das des vorigen Stands im Kompatibilitätstest); statisch: gebaute Seite
 * (server/build.mjs), die der Dienst unter derselben Adresse ausliefert. → { url, output(), stop() → Exit-Code } oder wirft mit der Ausgabe.
 */
export async function startService(dataDir, envFile, { start = START, statisch = null } = {}) {
  const child = spawn(process.execPath, [start, '--port', '0', '--daten', dataDir, '--umgebung', envFile, ...(statisch ? ['--statisch', statisch] : [])], {
    env: { PATH: process.env.PATH, POSTS_PER_MINUTE: '10000', SYNC_WRITES_PER_MINUTE: '10000', PD_MIN_FREE_PERCENT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve(code ?? signal)));
  const port = await new Promise((resolve) => {
    const check = () => {
      const m = /läuft \(Entwicklung\): http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    };
    child.stdout.on('data', check);
    exited.then(() => resolve(null));
    setTimeout(() => resolve(null), 30000).unref();
  });
  if (!port) {
    child.kill('SIGKILL');
    const code = await exited;
    const error = new Error(`server/start.mjs ist nicht gestartet (${code}):\n${out}`);
    error.exitCode = code;
    error.output = out;
    throw error;
  }
  return {
    url: `http://127.0.0.1:${port}`,
    output: () => out,
    stop: async () => {
      child.kill('SIGTERM');
      return exited;
    },
  };
}

/** Anfrage an den Dienst (JSON) */
export async function api(base, method, p, { body, token, headers = {}, ip } = {}) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(ip ? { 'CF-Connecting-IP': ip } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data };
}

/** Kopfzeilen eines eingetragenen Geräts (so ruft cloud-sync.js ab – ohne Passwort) */
export const deviceHeaders = (device) => ({ Authorization: `Bearer ${device.authToken}`, 'X-Device': device.secret, 'X-Who': device.who });

/**
 * Legt über die Schnittstelle an: einen Briefkasten mit `messages` Rückmeldungen (echt verschlüsselt), einen Verzeichniseintrag und
 * eine Cloud-Sicherung aus mehreren Stücken mit einem eingetragenen Gerät. → alles, was die Geräte danach brauchen.
 */
export async function populate(base, { messages = 5, cloudBytes = 200000 } = {}) {
  const mailbox = await createTeacherMailbox();
  const payloads = [];
  for (let i = 0; i < messages; i++) {
    const payload = { app: 'ParentsDay', type: 'parent-response', v: 1, firstName: 'Anna', lastName: `Beck${i}`, note: 'x'.repeat(i * 50) };
    const res = await api(base, 'POST', `/v1/boxes/${mailbox.id}/messages`, { body: await encryptForTeacher(mailbox.publicKey, payload) });
    if (res.status !== 201) throw new Error(`Rückmeldung: ${res.status}`);
    payloads.push(payload);
  }
  const dirId = `D${Math.random().toString(36).slice(2, 10)}`.padEnd(32, 'q').slice(0, 32);
  const entry = { box: mailbox.id, iv: 'I'.repeat(16), ct: 'Verzeichnis'.repeat(4) };
  const dir = await api(base, 'PUT', `/v1/directory/${dirId}`, { body: entry, token: mailbox.secret });
  if (dir.status !== 201) throw new Error(`Verzeichnis: ${dir.status}`);

  const teacher = { firstName: 'Jörg', lastName: `Umzug${Math.random().toString(36).slice(2, 6)}`, birthDate: '1980-02-29' };
  const password = 'Sonne Tafel Kreide 7';
  const keys = await deriveCloudKeys(password, teacher, 1000);
  const device = { syncId: keys.syncId, who: keys.who, authToken: keys.authToken, secret: newDeviceSecret(), keys };
  const bytes = new Uint8Array(cloudBytes);
  for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
  const state = { blob: Buffer.from(bytes).toString('base64'), name: 'Klassen' };
  const data = await encryptCloudData(keys, state, 1);
  const created = await api(base, 'PUT', `/v1/sync/${keys.syncId}`, {
    body: { baseVersion: 0, who: keys.who, authHash: await hashOf(keys.authToken), adminHash: await hashOf(keys.adminToken), device: await hashOf(device.secret), ...data },
    token: keys.authToken,
  });
  if (created.status !== 201) throw new Error(`Cloud-Sicherung: ${created.status}`);
  return { mailbox, payloads, dirId, entry, teacher, password, device, state };
}

/**
 * Der Dienst unter `base` liest alles, was populate() angelegt hat – das Gerät gleicht ohne Passwort ab, der Briefkasten öffnet sich
 * mit dem Schlüssel der Lehrkraft, das Verzeichnis findet den Eintrag – und nimmt Neues an (neue Fassung der Sicherung, eine
 * weitere Rückmeldung, den Eintrag erneut). Danach gilt `data` für den neuen Stand (state, payloads, Fassung).
 */
export async function assertServiceWorks(base, data) {
  const { device, mailbox } = data;
  const got = await api(base, 'GET', `/v1/sync/${device.syncId}`, { headers: deviceHeaders(device) });
  assert.equal(got.status, 200, 'Gerät gleicht ohne Passwort ab');
  assert.deepEqual(await decryptCloudData(device.keys, got.data), data.state);
  const list = await api(base, 'GET', `/v1/boxes/${mailbox.id}/messages`, { token: mailbox.secret });
  assert.equal(list.status, 200);
  const byName = (a, b) => a.lastName.localeCompare(b.lastName);
  const payloads = await Promise.all(list.data.messages.map((m) => decryptForTeacher(mailbox.privateKey, m)));
  assert.deepEqual(payloads.sort(byName), [...data.payloads].sort(byName), 'Briefkasten öffnet sich mit dem Schlüssel der Lehrkraft');
  assert.deepEqual((await api(base, 'GET', `/v1/directory/${data.dirId}`)).data, { iv: data.entry.iv, ct: data.entry.ct }, 'Verzeichnis findet den Eintrag');

  const version = got.data.version;
  const state = { name: `Fassung ${version + 1}` };
  const put = await api(base, 'PUT', `/v1/sync/${device.syncId}`, { body: { baseVersion: version, ...(await encryptCloudData(device.keys, state, version + 1)) }, headers: deviceHeaders(device) });
  assert.equal(put.status, 200, 'neue Fassung der Sicherung');
  data.state = state;
  const payload = { app: 'ParentsDay', type: 'parent-response', v: 1, firstName: 'Ben', lastName: `Ott${data.payloads.length}` };
  assert.equal((await api(base, 'POST', `/v1/boxes/${mailbox.id}/messages`, { body: await encryptForTeacher(mailbox.publicKey, payload) })).status, 201, 'neue Rückmeldung');
  data.payloads.push(payload);
  assert.equal((await api(base, 'PUT', `/v1/directory/${data.dirId}`, { body: data.entry, token: mailbox.secret })).status, 200, 'Eintrag erneut');
}
