// Laufzeit (server/runtime.mjs, settings.mjs, cleanup.mjs, dev-static.mjs): Einstellungen, Wege, Platzwächter, Sperrdatei,
// Aufräumen erst nach 15 Minuten, Entwicklungs-Auslieferung. Nur lokal, Wegwerf-Schlüssel und Wegwerf-Ordner.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createSettings, SettingsError } from '../../server/settings.mjs';
import { startRuntime, readStand, DEV_KEYS_FILE } from '../../server/runtime.mjs';
import { createCleanup, FIRST_DELAY_MS, INTERVAL_MS } from '../../server/cleanup.mjs';
import { newKey, ProtectionError } from '../../server/protection.mjs';
import { createTeacherMailbox } from '../../js/core/mailbox.js';

const dirs = [];
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-laufzeit-'));
  dirs.push(d);
  return d;
};
const KEYS = { PD_SEAL_KEYS: `1:${newKey()}`, PD_INDEX_KEYS: newKey() };
const quiet = () => {};

/** Einstellungen für die Entwicklung mit Port 0 */
function devSettings(dataDir, env = {}, extra = []) {
  return createSettings({ argv: ['--daten', dataDir, '--port', '0', ...extra], env: { ...KEYS, ...env }, readFile: () => ({ text: '' }), uid: 1000, pid: 4242 });
}
const fakeTimers = () => {
  const pending = [];
  return { pending, setTimeout: (fn, ms) => (pending.push({ fn, ms }), { unref() {} }), clearTimeout: () => {} };
};
const msg = () => ({ v: 1, epk: 'E'.repeat(87), iv: 'I'.repeat(16), ct: 'C'.repeat(100) });

test('Einstellungen: Server-Betrieb nur mit Socket von systemd, nie als root, Umgebungsdatei ohne Rechte für andere', () => {
  const env = { LISTEN_FDS: '1', LISTEN_PID: '4242' };
  const file = (text, mode = 0o100640) => () => ({ text, mode });
  const keysText = `PD_SEAL_KEYS=${KEYS.PD_SEAL_KEYS}\nPD_INDEX_KEYS="${KEYS.PD_INDEX_KEYS}"\n# Kommentar\nUNBEKANNT=1\nMAX_BOX_BYTES=9000000\n`;
  const base = ['--serverbetrieb', '--systemd-socket', '--daten', '/var/lib/parentsday', '--umgebung', '/etc/parentsday/parentsday.env'];
  const s = createSettings({ argv: base, env, readFile: file(keysText), uid: 999, pid: 4242 });
  assert.equal(s.serverMode, true);
  assert.deepEqual(s.listen, { fd: 3 });
  assert.equal(s.mode, 'socket');
  assert.deepEqual(s.keys, KEYS);
  assert.deepEqual(s.workerValues, { SYNC_MAX_TOTAL_CHARS: '100000000', MAX_BOX_BYTES: '9000000', POST_BYTES_PER_DAY: '5000000' });
  assert.equal(s.maxDbBytes, 400000000);
  assert.equal(s.minFreePercent, 15);
  assert.deepEqual(s.warnings, ['Unbekannter Eintrag in der Umgebungsdatei wird nicht weitergegeben: UNBEKANNT']);

  const refuse = (argv, re, opts = {}) => assert.throws(() => createSettings({ argv, env, readFile: file(keysText), uid: 999, pid: 4242, ...opts }), (err) => err instanceof SettingsError && re.test(err.message));
  refuse([...base, '--port', '8080'], /--port nicht erlaubt/);
  refuse([...base, '--statisch', 'public'], /--statisch nicht erlaubt/);
  refuse(['--serverbetrieb', '--socket', '/run/x.sock', '--daten', 'd', '--umgebung', 'e'], /--socket nicht erlaubt/);
  refuse(base, /nie als root/, { uid: 0 });
  refuse(base.slice(0, 4), /Umgebungsdatei \(--umgebung\)/);
  refuse(base, /für andere Benutzer zugänglich/, { readFile: file(keysText, 0o100644) });
  refuse(base, /LISTEN_FDS/, { env: { LISTEN_FDS: '1', LISTEN_PID: '1' } });
  refuse(base, /LISTEN_FDS/, { env: {} });
  refuse(['--port', '1', '--socket', 's', '--daten', 'd'], /Genau eine Adresse/);
  refuse(['--port', '99999', '--daten', 'd'], /Ungültiger Port/);
  refuse(['--port', '0'], /Datenverzeichnis fehlt/);
  refuse(['--port', '0', '--daten', 'd', '--umgebung', 'e'], /POSTS_PER_MINUTE muss/, { readFile: file('POSTS_PER_MINUTE=viele') });
  refuse(['--port', '0', '--daten', 'd', '--umgebung', 'e'], /Zeile 1: erwartet NAME=Wert/, { readFile: file('kaputt') });
  // unbekannter Parameter: nur der Name, nie der Wert
  assert.throws(() => createSettings({ argv: ['--geheim=Passwort123'], env }), (err) => err instanceof SettingsError && err.message.includes('--geheim') && !err.message.includes('Passwort123'));
  // Schlüssel fehlen oder ungültig → ProtectionError (Exit-Code 3), ohne Wert in der Meldung
  assert.throws(() => createSettings({ argv: base, env, readFile: file(''), uid: 999, pid: 4242 }), (err) => err instanceof ProtectionError && /PD_SEAL_KEYS fehlt/.test(err.message));
  assert.throws(
    () => createSettings({ argv: base, env, readFile: file(`PD_SEAL_KEYS=1:kurz\nPD_INDEX_KEYS=${KEYS.PD_INDEX_KEYS}`), uid: 999, pid: 4242 }),
    (err) => err instanceof ProtectionError && !err.message.includes('kurz'),
  );
  // Entwicklung ohne Schlüssel: die Laufzeit legt Wegwerf-Schlüssel an
  const dev = createSettings({ argv: ['--port', '0', '--daten', 'd', '--statisch', 'public'], env: {} });
  assert.equal(dev.keys, null);
  assert.equal(dev.mode, 'port');
  assert.ok(dev.staticDir.endsWith('public'));
  assert.equal(createSettings({ argv: ['--socket', 'a.sock', '--daten', 'd'], env: {} }).mode, 'socket');
});

test('Laufzeit: /v1 an den Worker (Gesundheit mit Schutz und Stand), alles andere 404; Selbsttest legt die Tabellen an', async () => {
  const data = tmp();
  const site = tmp();
  fs.writeFileSync(path.join(site, 'version.json'), JSON.stringify({ stand: 'a'.repeat(40) }));
  const rt = await startRuntime(devSettings(data), { log: quiet, timers: fakeTimers() });
  try {
    const base = `http://127.0.0.1:${rt.address.port}`;
    const health = await (await fetch(`${base}/v1/health`)).json();
    assert.equal(health.version, 5);
    assert.equal(health.protection, 1);
    assert.equal(health.stand, readStand());
    assert.equal((await fetch(`${base}/index.html`)).status, 404);
    assert.equal((await fetch(`${base}/v1x`)).status, 404);
    assert.equal((await fetch(`${base}/`)).status, 404);
    const tables = rt.db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
    assert.deepEqual(tables, ['backup_chunks', 'backups', 'cloud_limits', 'directory', 'messages', 'meta']);
    assert.deepEqual(rt.db.db.prepare('SELECT key FROM meta').all().map((r) => r.key), ['protection'], 'Schreibversuch zurückgenommen');
    assert.ok(fs.existsSync(path.join(data, DEV_KEYS_FILE)) === false, 'mit Schlüsseln keine Entwicklungs-Schlüssel');
  } finally {
    await rt.stop(2000);
  }
  assert.equal(readStand(site), 'a'.repeat(40));
  fs.writeFileSync(path.join(site, 'version.json'), '{"stand":"kein-stand"}');
  assert.equal(readStand(site), null);
});

test('Laufzeit: Sperrdatei – nie zwei Prozesse auf denselben Daten; beim Beenden WAL zurückgeschrieben und Sperre frei', async () => {
  const data = tmp();
  const rt = await startRuntime(devSettings(data), { log: quiet, timers: fakeTimers() });
  await assert.rejects(() => startRuntime(devSettings(data), { log: quiet, timers: fakeTimers() }), /läuft schon ParentsDay/);
  await rt.stop(2000);
  assert.equal(fs.existsSync(path.join(data, 'laeuft.pid')), false);
  assert.equal(fs.statSync(path.join(data, 'db.sqlite-wal'), { throwIfNoEntry: false })?.size ?? 0, 0);
  const again = await startRuntime(devSettings(data), { log: quiet, timers: fakeTimers() });
  await again.stop(2000);
});

test('Laufzeit: Beenden wartet nicht auf ruhende Keep-Alive-Verbindungen', async () => {
  const rt = await startRuntime(devSettings(tmp()), { log: quiet, timers: fakeTimers() });
  const agent = new http.Agent({ keepAlive: true });
  const status = await new Promise((resolve, reject) =>
    http.get({ host: '127.0.0.1', port: rt.address.port, path: '/v1/health', agent }, (res) => (res.resume(), res.on('end', () => resolve(res.statusCode)))).on('error', reject),
  );
  assert.equal(status, 200);
  const t0 = Date.now();
  await rt.stop(10e3);
  assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
  agent.destroy();
});

test('Laufzeit: falsche Schlüssel für vorhandene Daten → ProtectionError (Exit-Code 3), Sperre wieder frei', async () => {
  const data = tmp();
  const rt = await startRuntime(devSettings(data), { log: quiet, timers: fakeTimers() });
  const mb = await createTeacherMailbox();
  assert.equal((await fetch(`http://127.0.0.1:${rt.address.port}/v1/boxes/${mb.id}/messages`, { method: 'POST', body: JSON.stringify(msg()) })).status, 201);
  await rt.stop(2000);
  await assert.rejects(() => startRuntime(devSettings(data, { PD_INDEX_KEYS: newKey() }), { log: quiet, timers: fakeTimers() }), (err) => err instanceof ProtectionError);
  await assert.rejects(() => startRuntime(devSettings(data, { PD_SEAL_KEYS: `1:${newKey()}` }), { log: quiet, timers: fakeTimers() }), (err) => err instanceof ProtectionError);
  assert.equal(fs.existsSync(path.join(data, 'laeuft.pid')), false);
  // Entwicklung ohne Schlüssel: Wegwerf-Schlüssel im Datenverzeichnis, beim nächsten Start dieselben
  const devData = tmp();
  const noKeys = (d) => createSettings({ argv: ['--daten', d, '--port', '0'], env: {} });
  const a = await startRuntime(noKeys(devData), { log: quiet, timers: fakeTimers() });
  await fetch(`http://127.0.0.1:${a.address.port}/v1/boxes/${mb.id}/messages`, { method: 'POST', body: JSON.stringify(msg()) });
  await a.stop(2000);
  assert.equal(fs.statSync(path.join(devData, DEV_KEYS_FILE)).mode & 0o777, 0o600);
  const b = await startRuntime(noKeys(devData), { log: quiet, timers: fakeTimers() });
  assert.equal(b.scan.messages, 1);
  await b.stop(2000);
});

test('Platzwächter: 507 storage-full bei voller Datenbank und bei vollem Datenträger, höchstens alle 30 s gemessen', async () => {
  const data = tmp();
  let t = 1_000_000;
  let usedPercent = 90;
  const statfs = () => ({ blocks: 1000, bfree: 1000 - usedPercent * 10, bavail: 1000 - usedPercent * 10 });
  const rt = await startRuntime(devSettings(data, { PD_MAX_DB_BYTES: '999999999999' }), { log: quiet, statfs, now: () => t, timers: fakeTimers() });
  const base = `http://127.0.0.1:${rt.address.port}`;
  const mb = await createTeacherMailbox();
  const post = () => fetch(`${base}/v1/boxes/${mb.id}/messages`, { method: 'POST', body: JSON.stringify(msg()), headers: { Origin: 'https://parentsday.janrickmer.de' } });
  try {
    const full = await post();
    assert.equal(full.status, 507);
    assert.deepEqual(await full.json(), { error: 'storage-full' });
    assert.equal(full.headers.get('access-control-allow-origin'), 'https://parentsday.janrickmer.de');
    assert.equal((await fetch(`${base}/v1/directory/${'D'.repeat(32)}`, { method: 'PUT', body: '{}' })).status, 507);
    assert.equal((await fetch(`${base}/v1/sync/${'S'.repeat(32)}`, { method: 'PUT', body: '{}' })).status, 507);
    // Lesen, Löschen, Öffnen und Gesundheit gehen weiter
    assert.equal((await fetch(`${base}/v1/health`)).status, 200);
    assert.equal((await fetch(`${base}/v1/boxes/${mb.id}/messages`, { method: 'DELETE', headers: { Authorization: `Bearer ${mb.secret}` } })).status, 200);
    assert.equal((await fetch(`${base}/v1/directory/${'D'.repeat(32)}`)).status, 200);
    // Platz wieder frei: erst nach 30 s neu gemessen
    usedPercent = 85;
    t += 29_999;
    assert.equal((await post()).status, 507);
    t += 1;
    assert.equal((await post()).status, 201, '85 % belegt ist noch erlaubt');
    assert.deepEqual(rt.guard.state(), { db: false, disk: false });
  } finally {
    await rt.stop(2000);
  }
  // Datenbank an der Grenze
  const rt2 = await startRuntime(devSettings(data, { PD_MAX_DB_BYTES: '4096' }), { log: quiet, statfs: () => ({ blocks: 100, bfree: 90, bavail: 90 }), timers: fakeTimers() });
  try {
    const res = await fetch(`http://127.0.0.1:${rt2.address.port}/v1/boxes/${mb.id}/messages`, { method: 'POST', body: JSON.stringify(msg()) });
    assert.equal(res.status, 507);
    assert.deepEqual(rt2.guard.state(), { db: true, disk: false });
  } finally {
    await rt2.stop(2000);
  }
});

test('Aufräumen: erster Lauf erst nach 15 Minuten, dann stündlich – vorher wird nichts gelöscht', async () => {
  const data = tmp();
  const timers = fakeTimers();
  const rt = await startRuntime(devSettings(data), { log: quiet, timers });
  try {
    const mb = await createTeacherMailbox();
    await fetch(`http://127.0.0.1:${rt.address.port}/v1/boxes/${mb.id}/messages`, { method: 'POST', body: JSON.stringify(msg()) });
    rt.db.db.prepare('UPDATE messages SET created_at = created_at - ?').run(201 * 24 * 3600e3);
    assert.equal(timers.pending.length, 1);
    assert.equal(timers.pending[0].ms, 15 * 60 * 1000);
    assert.equal(rt.db.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 1, 'beim Start nichts gelöscht');
    timers.pending.shift().fn();
    while (rt.cleanup.running) await new Promise((r) => setTimeout(r, 5));
    assert.equal(rt.db.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0);
    assert.equal(timers.pending.length, 1);
    assert.equal(timers.pending[0].ms, 60 * 60 * 1000);
  } finally {
    await rt.stop(2000);
  }
});

test('Aufräumen (mit Uhr-Attrappe): 14:59 nichts, 15:00 der erste Lauf, eine Stunde später der zweite; beenden wartet', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  let checkpoints = 0;
  const c = createCleanup({ worker: { scheduled: async () => calls++ }, env: {}, db: { checkpoint: () => checkpoints++ }, log: quiet });
  c.start();
  assert.equal(FIRST_DELAY_MS, 15 * 60 * 1000);
  t.mock.timers.tick(FIRST_DELAY_MS - 1);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1);
  assert.equal(checkpoints, 1);
  t.mock.timers.tick(INTERVAL_MS - 1);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 2);
  await c.stop(10);
  t.mock.timers.tick(INTERVAL_MS * 3);
  assert.equal(calls, 2, 'nach dem Beenden kein Lauf mehr');
});

test('Entwicklungs-Auslieferung: Dateien wie Caddy, 404-Seite, keine Verknüpfungen, Kopfzeilen; im Server-Betrieb verweigert', async () => {
  const data = tmp();
  const site = tmp();
  fs.writeFileSync(path.join(site, 'index.html'), '<!doctype html><title>x</title>');
  fs.writeFileSync(path.join(site, '404.html'), 'nicht da');
  fs.mkdirSync(path.join(site, 'js'));
  fs.writeFileSync(path.join(site, 'js', 'app.js'), 'export {}');
  fs.writeFileSync(path.join(data, 'geheim.txt'), 'geheim');
  fs.symlinkSync(path.join(data, 'geheim.txt'), path.join(site, 'link.txt'));
  fs.symlinkSync(data, path.join(site, 'ordner'));
  const rt = await startRuntime(devSettings(data, {}, ['--statisch', site]), { log: quiet, timers: fakeTimers() });
  try {
    const base = `http://127.0.0.1:${rt.address.port}`;
    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type'), /text\/html/);
    assert.match(index.headers.get('content-security-policy'), /connect-src 'self'/);
    assert.equal(index.headers.get('x-frame-options'), 'DENY');
    assert.match((await fetch(`${base}/js/app.js`)).headers.get('content-type'), /javascript/);
    for (const p of ['/fehlt', '/link.txt', '/ordner/geheim.txt', '/%2e%2e/x', '/js/../../etc/passwd']) {
      const res = await fetch(`${base}${p}`);
      assert.equal(res.status, 404, p);
      assert.equal(await res.text(), 'nicht da', p);
    }
    // ungekürzte Pfade (fetch würde „..“ schon im Aufrufer auflösen)
    for (const raw of [`/../${path.basename(data)}/geheim.txt`, '/js/../../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd']) {
      const status = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: rt.address.port, path: raw }, (res) => (res.resume(), resolve(res.statusCode))).on('error', reject));
      assert.equal(status, 404, raw);
    }
    assert.equal((await fetch(`${base}/v1/health`)).status, 200, '/v1 geht an den Worker');
    assert.equal((await fetch(`${base}/index.html`, { method: 'POST' })).status, 405);
    assert.equal(rt.env.STAND, null, 'ohne version.json kein Stand');
  } finally {
    await rt.stop(2000);
  }
  const { createDevStatic } = await import('../../server/dev-static.mjs');
  assert.throws(() => createDevStatic(site, { serverMode: true }), SettingsError);
});
