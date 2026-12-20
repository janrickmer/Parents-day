// server/start.mjs als eigener Prozess: Exit-Codes (0 beendet, 2 Einstellungen, 3 Schutzprüfung), SIGTERM, Socket von systemd
// (Dateideskriptor 3, LISTEN_FDS/LISTEN_PID), eine beschädigte Zeile verhindert den Start. Nur lokal, Wegwerf-Schlüssel; als root
// läuft der Server-Betrieb unter „nobody“ (65534), weil er root verweigert.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { newKey } from '../../server/protection.mjs';
import { createTeacherMailbox } from '../../js/core/mailbox.js';

const START = fileURLToPath(new URL('../../server/start.mjs', import.meta.url));
const ROOT_USER = typeof process.getuid === 'function' && process.getuid() === 0;
const NOBODY = 65534;
const dirs = [];
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-start-'));
  fs.chmodSync(d, 0o755); // für „nobody“ betretbar
  dirs.push(d);
  return d;
}
function envFile(dir, keys, owner = null, name = 'parentsday.env') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `# Wegwerf-Schlüssel für den Test\nPD_SEAL_KEYS=${keys.PD_SEAL_KEYS}\nPD_INDEX_KEYS=${keys.PD_INDEX_KEYS}\n`, { mode: 0o600 });
  if (owner !== null) fs.chownSync(file, owner, owner);
  return file;
}
const freshKeys = () => ({ PD_SEAL_KEYS: `1:${newKey()}`, PD_INDEX_KEYS: newKey() });

/**
 * Startet den Prozess. → { child, output(), running (Promise: Zeile „läuft“ oder Ende), exit (Promise<{code, signal}>) }
 */
function start(args, { cmd = process.execPath, argv = [START, ...args], env = {}, stdio = ['ignore', 'pipe', 'pipe'], uid } = {}) {
  const child = spawn(cmd, argv, { env: { PATH: process.env.PATH, ...env }, stdio, ...(uid !== undefined ? { uid, gid: uid } : {}) });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exit = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  const running = new Promise((resolve) => {
    const check = () => {
      const m = /läuft \(.*\): (?:http:\/\/127\.0\.0\.1:(\d+)|.*)/.exec(out);
      if (m) resolve({ port: m[1] ? Number(m[1]) : null });
    };
    child.stdout.on('data', check);
    exit.then(() => resolve(null));
  });
  return { child, output: () => out, running, exit };
}

function request(port, { method = 'GET', path: p = '/v1/health', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
const msg = { v: 1, epk: 'E'.repeat(87), iv: 'I'.repeat(16), ct: 'C'.repeat(100) };

test('Exit-Code 2: ungültige Einstellungen – ohne den Wert eines Parameters in der Meldung', async () => {
  const a = start(['--port', 'abc', '--daten', tmp()]);
  assert.equal((await a.exit).code, 2);
  assert.match(a.output(), /Ungültiger Port/);
  const b = start(['--geheim=Passwort123']);
  assert.equal((await b.exit).code, 2);
  assert.ok(b.output().includes('--geheim') && !b.output().includes('Passwort123'));
  // --systemd-socket ohne übergebenen Socket (LISTEN_PID eines anderen Prozesses)
  const c = start(['--systemd-socket', '--daten', tmp()], { env: { LISTEN_FDS: '1', LISTEN_PID: '1' } });
  assert.equal((await c.exit).code, 2);
  assert.match(c.output(), /LISTEN_FDS/);
});

test('Entwicklung: starten, schreiben, SIGTERM → Exit-Code 0, Sperre frei, WAL zurückgeschrieben; Schlüssel nie in der Ausgabe', async () => {
  const dir = tmp();
  const data = path.join(dir, 'daten');
  const keys = freshKeys();
  const p = start(['--daten', data, '--port', '0', '--umgebung', envFile(dir, keys)]);
  const ready = await p.running;
  assert.ok(ready?.port, p.output());
  const mb = await createTeacherMailbox();
  assert.equal((await request(ready.port, { method: 'POST', path: `/v1/boxes/${mb.id}/messages`, body: msg })).status, 201);
  assert.equal((await request(ready.port)).json.protection, 1);
  p.child.kill('SIGTERM');
  const { code } = await p.exit;
  assert.equal(code, 0, p.output());
  assert.match(p.output(), /beendet sich \(SIGTERM\)/);
  assert.equal(fs.existsSync(path.join(data, 'laeuft.pid')), false);
  assert.equal(fs.statSync(path.join(data, 'db.sqlite-wal'), { throwIfNoEntry: false })?.size ?? 0, 0);
  assert.equal(fs.statSync(path.join(data, 'db.sqlite')).mode & 0o077, 0, 'nur für den eigenen Benutzer');
  for (const k of [keys.PD_SEAL_KEYS.slice(2), keys.PD_INDEX_KEYS]) assert.ok(!p.output().includes(k));
});

test('Exit-Code 3: eine einzige beschädigte Zeile oder falsche Schlüssel – der Dienst startet nicht', async () => {
  const dir = tmp();
  const data = path.join(dir, 'daten');
  const keys = freshKeys();
  const file = envFile(dir, keys);
  const first = start(['--daten', data, '--port', '0', '--umgebung', file]);
  const ready = await first.running;
  const mb = await createTeacherMailbox();
  for (let i = 0; i < 3; i++) assert.equal((await request(ready.port, { method: 'POST', path: `/v1/boxes/${mb.id}/messages`, body: msg })).status, 201);
  first.child.kill('SIGTERM');
  assert.equal((await first.exit).code, 0);

  // eine Rückmeldung um ein Zeichen verändert
  const db = new DatabaseSync(path.join(data, 'db.sqlite'));
  const row = db.prepare('SELECT id, body FROM messages LIMIT 1').get();
  const c = row.body.at(-5) === 'A' ? 'B' : 'A';
  db.prepare('UPDATE messages SET body = ? WHERE id = ?').run(row.body.slice(0, -5) + c + row.body.slice(-4), row.id);
  db.close();
  const damaged = start(['--daten', data, '--port', '0', '--umgebung', file]);
  assert.equal((await damaged.exit).code, 3, damaged.output());
  assert.match(damaged.output(), /lassen sich nicht öffnen: messages 1\./);
  assert.ok(!damaged.output().includes(row.body.slice(10, 40)), 'kein gespeicherter Wert in der Meldung');
  assert.equal(fs.existsSync(path.join(data, 'laeuft.pid')), false);

  // repariert, aber falscher Index-Schlüssel
  const fix = new DatabaseSync(path.join(data, 'db.sqlite'));
  fix.prepare('UPDATE messages SET body = ? WHERE id = ?').run(row.body, row.id);
  fix.close();
  const wrong = start(['--daten', data, '--port', '0', '--umgebung', envFile(dir, { ...keys, PD_INDEX_KEYS: newKey() }, null, 'falsch.env')]);
  assert.equal((await wrong.exit).code, 3);
  assert.match(wrong.output(), /Index-Schlüssel \(PD_INDEX_KEYS\) passen nicht/);
  // ungültiger Schlüssel
  fs.writeFileSync(path.join(dir, 'kaputt.env'), `PD_SEAL_KEYS=1:abc\nPD_INDEX_KEYS=${keys.PD_INDEX_KEYS}\n`);
  const invalid = start(['--daten', data, '--port', '0', '--umgebung', path.join(dir, 'kaputt.env')]);
  assert.equal((await invalid.exit).code, 3);
  assert.ok(!invalid.output().includes(keys.PD_INDEX_KEYS));
  // mit den richtigen Schlüsseln wieder lesbar
  const ok = start(['--daten', data, '--port', '0', '--umgebung', file]);
  assert.ok(await ok.running, ok.output());
  assert.match(ok.output(), /geprüft: 3 Rückmeldungen/);
  ok.child.kill('SIGTERM');
  assert.equal((await ok.exit).code, 0);
});

test('Server-Betrieb: Socket von systemd (Dateideskriptor 3), Adresse nur über X-Forwarded-For, nur /v1, SIGTERM → 0', async () => {
  const dir = tmp();
  const data = path.join(dir, 'daten');
  fs.mkdirSync(data, { mode: 0o700 });
  const owner = ROOT_USER ? NOBODY : null;
  if (owner !== null) fs.chownSync(data, owner, owner);
  const file = envFile(dir, freshKeys(), owner);
  const args = ['--serverbetrieb', '--systemd-socket', '--daten', data, '--umgebung', file];

  if (ROOT_USER) {
    // als root verweigert (Exit-Code 2)
    const asRoot = start(args, { env: { LISTEN_FDS: '1', LISTEN_PID: '1' } });
    assert.equal((await asRoot.exit).code, 2);
    assert.match(asRoot.output(), /nie als root/);
  }

  // wie systemd: lauschender Socket als Dateideskriptor 3, LISTEN_PID = Prozessnummer des gestarteten Programms (sh ersetzt sich per exec)
  const listener = net.createServer();
  await new Promise((r) => listener.listen(0, '127.0.0.1', r));
  const { port } = listener.address();
  const quoted = [process.execPath, START, ...args].map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(' ');
  const p = start([], {
    cmd: '/bin/sh',
    argv: ['-c', `LISTEN_FDS=1; LISTEN_PID=$$; export LISTEN_FDS LISTEN_PID; exec ${quoted}`],
    stdio: ['ignore', 'pipe', 'pipe', listener._handle.fd],
    ...(owner !== null ? { uid: owner } : {}),
  });
  listener.close(); // der Prozess hat seine eigene Kopie des Sockets
  try {
    assert.ok(await p.running, p.output());
    assert.match(p.output(), /läuft \(Server-Betrieb\): Socket von systemd – alle gespeicherten Werte geprüft/);
    const health = await request(port, { headers: { 'X-Forwarded-For': '203.0.113.5' } });
    assert.equal(health.status, 200);
    assert.equal(health.json.version, 5);
    assert.equal(health.json.protection, 1);
    assert.equal((await request(port)).status, 400, 'ohne Adresse vom Proxy abgelehnt');
    assert.equal((await request(port, { path: '/index.html', headers: { 'X-Forwarded-For': '203.0.113.5' } })).status, 404);
    const mb = await createTeacherMailbox();
    assert.equal((await request(port, { method: 'POST', path: `/v1/boxes/${mb.id}/messages`, body: msg, headers: { 'X-Forwarded-For': '203.0.113.5' } })).status, 201);
  } finally {
    p.child.kill('SIGTERM');
  }
  const { code } = await p.exit;
  assert.equal(code, 0, p.output());
  assert.equal(fs.existsSync(path.join(data, 'laeuft.pid')), false);
});
