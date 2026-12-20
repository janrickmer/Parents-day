// worker/briefkasten.js im Server-Betrieb (env.RUNTIME 'server', env.PROTECTION): gespeichert wird nur als HMAC bzw. versiegelt,
// zusätzliche Grenzen (Umfang je Briefkasten, Umfang je Netz und Tag), Gesundheit, Zähler nach einem Tag. Der Cloudflare-Betrieb
// bleibt unverändert (tests/unit/mailbox.test.mjs, tests/unit/cloud.test.mjs). Nur lokal, nur mit Wegwerf-Schlüsseln.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTeacherMailbox, encryptForTeacher, decryptForTeacher } from '../../js/core/mailbox.js';
import { deriveCloudKeys, newDeviceSecret, hashOf, encryptCloudData, decryptCloudData } from '../../js/core/cloud.js';
import { startMailboxServer, idxOf, unsealOf } from '../e2e/mailbox-server.mjs';
import worker from '../../worker/briefkasten.js';

const ORIGIN = 'https://parentsday.janrickmer.de';
const servers = [];
after(async () => {
  for (const s of servers) await s.close();
});
async function server(opts = {}) {
  const s = await startMailboxServer({ allowedOrigins: [ORIGIN], mode: 'server', ...opts });
  servers.push(s);
  return s;
}
const call = (srv, method, path, { body, secret, ip, headers = {} } = {}) =>
  fetch(`${srv.url}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      ...(ip ? { 'X-Forwarded-For': ip } : {}),
      Origin: ORIGIN,
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
/** Rückmeldung mit festem Umfang (Felder nur formal gültig – der Dienst sieht ohnehin nur Geheimtext) */
const fakeMessage = (ctChars = 100) => ({ v: 1, epk: 'E'.repeat(87), iv: 'I'.repeat(16), ct: 'C'.repeat(ctChars) });
const storedLength = (msg) => JSON.stringify({ v: 1, epk: msg.epk, iv: msg.iv, ct: msg.ct }).length;
const payload = { app: 'ParentsDay', type: 'parent-response', v: 1, code: '5aA16595316960M11414125311', firstName: 'Anna', lastName: 'Beck', classId: '5a', teacherCode: 'A16595316960M' };

test('Gesundheit: Server-Betrieb meldet Fassung 5, Schutz und Stand; ohne Schutz 503; Cloudflare unverändert', async () => {
  const srv = await server();
  const health = await (await call(srv, 'GET', '/v1/health')).json();
  assert.deepEqual(health, { ok: true, service: 'ParentsDay-Briefkasten', version: 5, sync: 3, protection: 1, stand: '0'.repeat(40) });
  const bare = await worker.fetch(new Request('http://x/v1/health'), { RUNTIME: 'server', DB: srv.db });
  assert.equal(bare.status, 503);
  assert.deepEqual(await bare.json(), { error: 'not-configured' });
  const noProtection = await worker.fetch(new Request(`http://x/v1/directory/${'A'.repeat(32)}`), { RUNTIME: 'server', DB: srv.db });
  assert.equal(noProtection.status, 503);
  const cf = await startMailboxServer();
  servers.push(cf);
  assert.deepEqual(await (await fetch(`${cf.url}/v1/health`)).json(), { ok: true, service: 'ParentsDay-Briefkasten', version: 4, sync: 3 });
});

test('Briefkasten: gespeichert als HMAC und versiegelt (aufgefüllt), herausgegeben wie bisher', async () => {
  const srv = await server();
  const mb = await createTeacherMailbox();
  const msg = await encryptForTeacher(mb.publicKey, payload);
  const posted = await call(srv, 'POST', `/v1/boxes/${mb.id}/messages`, { body: msg });
  assert.equal(posted.status, 201);
  const { id } = await posted.json();
  const row = srv.db.db.prepare('SELECT box_id, body FROM messages WHERE id = ?').get(id);
  const box = await idxOf('msgbox', mb.id);
  assert.equal(row.box_id, box);
  assert.notEqual(row.box_id, mb.id);
  assert.match(row.body, /^s1\.1\./);
  assert.ok(!row.body.includes(msg.ct.slice(0, 20)));
  assert.equal(JSON.parse(await unsealOf(row.body, `msg|${box}|${id}`)).ct, msg.ct);
  const list = await (await call(srv, 'GET', `/v1/boxes/${mb.id}/messages`, { secret: mb.secret })).json();
  assert.equal(list.messages.length, 1);
  assert.deepEqual(await decryptForTeacher(mb.privateKey, list.messages[0]), payload);
  // eine beschädigte Zeile fällt beim Abholen heraus (der Start prüfte sie vorher)
  await call(srv, 'POST', `/v1/boxes/${mb.id}/messages`, { body: msg });
  srv.db.db.prepare('UPDATE messages SET body = ? WHERE id = ?').run(row.body.replace(/^s1\.1\.[A-Za-z0-9_-]{16}/, `s1.1.${'A'.repeat(16)}`), id);
  assert.equal((await (await call(srv, 'GET', `/v1/boxes/${mb.id}/messages`, { secret: mb.secret })).json()).messages.length, 1);
  // leeren trifft die gespeicherte Kennung
  assert.equal((await (await call(srv, 'DELETE', `/v1/boxes/${mb.id}/messages`, { secret: mb.secret })).json()).deleted, 2);
});

test('Verzeichnis: eigenes Label für den Briefkasten (nicht mit messages verknüpfbar), versiegelt, Besitz geprüft', async () => {
  const srv = await server();
  const mb = await createTeacherMailbox();
  const other = await createTeacherMailbox();
  const dirId = 'D'.repeat(32);
  const entry = { box: mb.id, iv: 'I'.repeat(16), ct: 'X'.repeat(40) };
  assert.equal((await call(srv, 'PUT', `/v1/directory/${dirId}`, { body: entry, secret: mb.secret })).status, 201);
  const row = srv.db.db.prepare('SELECT dir_id, box_id, body FROM directory').get();
  assert.equal(row.dir_id, await idxOf('dir', dirId));
  assert.equal(row.box_id, await idxOf('dirbox', mb.id));
  assert.notEqual(row.box_id, await idxOf('msgbox', mb.id));
  assert.deepEqual(JSON.parse(await unsealOf(row.body, `dir|${row.dir_id}`)), { iv: entry.iv, ct: entry.ct });
  assert.deepEqual(await (await call(srv, 'GET', `/v1/directory/${dirId}`)).json(), { iv: entry.iv, ct: entry.ct });
  assert.equal((await call(srv, 'PUT', `/v1/directory/${dirId}`, { body: { ...entry, box: other.id }, secret: other.secret })).status, 409);
  assert.equal((await call(srv, 'PUT', `/v1/directory/${dirId}`, { body: entry, secret: mb.secret })).status, 200);
});

test('Umfang je Briefkasten: 507, sobald die gespeicherten Rückmeldungen MAX_BOX_BYTES erreichen', async () => {
  const srv = await server({ env: { MAX_BOX_BYTES: '5000' } });
  const mb = await createTeacherMailbox();
  const statuses = [];
  for (let i = 0; i < 6; i++) statuses.push((await call(srv, 'POST', `/v1/boxes/${mb.id}/messages`, { body: fakeMessage() })).status);
  const accepted = statuses.filter((s) => s === 201).length;
  assert.ok(accepted >= 2, String(statuses));
  assert.deepEqual(statuses, [...Array(accepted).fill(201), ...Array(6 - accepted).fill(507)]);
  const box = await idxOf('msgbox', mb.id);
  const { b, one } = srv.db.db.prepare('SELECT SUM(LENGTH(body)) AS b, MAX(LENGTH(body)) AS one FROM messages WHERE box_id = ?').get(box);
  assert.ok(b >= 5000 && b - one < 5000, `${b} / ${one}`);
  const full = await call(srv, 'POST', `/v1/boxes/${mb.id}/messages`, { body: fakeMessage() });
  assert.deepEqual(await full.json(), { error: 'mailbox-full' });
  // ein anderer Briefkasten ist nicht betroffen
  assert.equal((await call(srv, 'POST', `/v1/boxes/${(await createTeacherMailbox()).id}/messages`, { body: fakeMessage() })).status, 201);
});

test('Umfang je Netz und Tag: 429 mit retryAfter, der abgewiesene Umfang wird zurückgegeben; IPv6 je /48; Verzeichnis zählt mit', async () => {
  const msg = fakeMessage(100);
  const size = storedLength(msg);
  const srv = await server({ env: { POST_BYTES_PER_DAY: String(3 * size) } });
  const mb = await createTeacherMailbox();
  const post = (ip) => call(srv, 'POST', `/v1/boxes/${mb.id}/messages`, { body: msg, ip });
  for (let i = 0; i < 3; i++) assert.equal((await post('198.51.100.7')).status, 201);
  const refused = await post('198.51.100.7');
  assert.equal(refused.status, 429);
  const body = await refused.json();
  assert.equal(body.error, 'too-many-requests');
  assert.ok(body.retryAfter > 0 && body.retryAfter <= 86400);
  const limits = srv.db.db.prepare("SELECT key, n FROM cloud_limits WHERE key LIKE 'p|%'").all();
  assert.equal(limits.length, 1);
  assert.equal(limits[0].n, 3 * size, 'der abgewiesene Umfang ist zurückgegeben');
  assert.ok(!limits[0].key.includes('198.51.100'), 'kein Klartext der Adresse');
  // ein anderes Netz darf weiter
  assert.equal((await post('203.0.113.5')).status, 201);
  // IPv6: dasselbe /48 teilt sich das Kontingent, auch aus einem anderen /64
  for (let i = 0; i < 3; i++) assert.equal((await post(`2001:db8:1:${i}::1`)).status, 201);
  assert.equal((await post('2001:db8:1:ff::2')).status, 429);
  assert.equal((await post('2001:db8:2::1')).status, 201);
  // Verzeichniseinträge zählen in dasselbe Kontingent
  const dir = await call(srv, 'PUT', `/v1/directory/${'Q'.repeat(32)}`, { body: { box: mb.id, iv: 'I'.repeat(16), ct: 'X'.repeat(40) }, secret: mb.secret, ip: '198.51.100.7' });
  assert.equal(dir.status, 429);
  assert.equal(srv.db.db.prepare('SELECT COUNT(*) AS n FROM directory').get().n, 0);
});

test('Cloud-Sicherung: Kennungen als HMAC, Geräteliste und Stücke versiegelt; anlegen, öffnen, abgleichen, ändern, löschen', async () => {
  const srv = await server();
  const who = { firstName: 'Jörg', lastName: `Server${Math.random().toString(36).slice(2, 6)}`, birthDate: '1980-02-29' };
  const k = { ...(await deriveCloudKeys('Sonne Tafel Kreide 7', who, 1000)), device: newDeviceSecret() };
  const callSync = (method, path, { body, token = k.authToken, device = k.device, headers = {} } = {}) =>
    call(srv, method, path, { body, headers: { Authorization: `Bearer ${token}`, 'X-Device': device, 'X-Who': k.who, ...headers } });
  const bytes = new Uint8Array(200000);
  for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
  const data = await encryptCloudData(k, { blob: Buffer.from(bytes).toString('base64') }, 1);
  assert.ok(data.ct.length > 2 * 90000, 'mehrere Stücke');
  const created = await callSync('PUT', `/v1/sync/${k.syncId}`, {
    body: { baseVersion: 0, who: k.who, authHash: await hashOf(k.authToken), adminHash: await hashOf(k.adminToken), device: await hashOf(k.device), ...data },
  });
  assert.equal(created.status, 201);
  const id = await idxOf('cloud', await hashOf(`cloud|${k.who}|${k.syncId}`));
  const row = srv.db.db.prepare('SELECT * FROM backups WHERE id = ?').get(id);
  assert.ok(row, 'Zeile unter dem HMAC der bisherigen Kennung');
  assert.equal(row.auth_hash, await idxOf('auth', await hashOf(k.authToken)));
  assert.equal(row.admin_hash, await idxOf('admin', await hashOf(k.adminToken)));
  assert.deepEqual(JSON.parse(await unsealOf(row.devices, `dev|${id}`)), [await hashOf(k.device)]);
  const chunks = srv.db.db.prepare('SELECT idx, data FROM backup_chunks WHERE backup_id = ? ORDER BY idx').all(id);
  assert.equal(chunks.length, row.chunks);
  let joined = '';
  for (const c of chunks) joined += await unsealOf(c.data, `chunk|${id}|${c.idx}|${row.writer}`);
  assert.equal(joined, data.ct);
  // Zähler: who nur als HMAC
  const opened = await callSync('POST', `/v1/sync/${k.syncId}/open`, { body: { who: k.who, device: await hashOf(newDeviceSecret()) } });
  assert.equal((await opened.json()).found, true);
  const limits = srv.db.db.prepare("SELECT key FROM cloud_limits WHERE key LIKE 'o|%'").all();
  const whoKey = await idxOf('who', k.who);
  assert.ok(limits.length > 0 && limits.every((r) => !r.key.includes(k.who) && r.key.startsWith(`o|${whoKey}`)));
  assert.ok(limits.some((r) => r.key === `o|${whoKey}`));
  // abgleichen und ändern
  const got = await (await callSync('GET', `/v1/sync/${k.syncId}`)).json();
  assert.deepEqual(await decryptCloudData(k, got), { blob: Buffer.from(bytes).toString('base64') });
  const next = await encryptCloudData(k, { n: 2 }, 2);
  assert.equal((await callSync('PUT', `/v1/sync/${k.syncId}`, { body: { baseVersion: 1, ...next } })).status, 200);
  assert.deepEqual(await decryptCloudData(k, await (await callSync('GET', `/v1/sync/${k.syncId}`)).json()), { n: 2 });
  assert.equal(srv.db.db.prepare('SELECT COUNT(*) AS n FROM backup_chunks WHERE backup_id = ?').get(id).n, 1);
  // ein falsches Token bzw. Gerät → 403; löschen nur mit Admin-Token
  assert.equal((await callSync('GET', `/v1/sync/${k.syncId}`, { device: newDeviceSecret() })).status, 403);
  assert.equal((await callSync('DELETE', `/v1/sync/${k.syncId}`)).status, 403);
  assert.equal((await callSync('DELETE', `/v1/sync/${k.syncId}`, { token: k.adminToken })).status, 200);
  assert.equal(srv.db.db.prepare('SELECT COUNT(*) AS n FROM backups').get().n, 0);
  // die gesamte Prüfung beim Start findet alles lesbar
  assert.equal((await srv.env.PROTECTION.scan(srv.db.db)).chunks, 0);
});

test('Aufräumen im Server-Betrieb: Zähler schon nach einem Tag gelöscht, kein „ip-salt“', async () => {
  const srv = await server();
  const mb = await createTeacherMailbox();
  await call(srv, 'POST', `/v1/boxes/${mb.id}/messages`, { body: fakeMessage(), ip: '198.51.100.40' });
  const day = 24 * 3600e3;
  assert.equal(srv.db.db.prepare('SELECT COUNT(*) AS n FROM cloud_limits').get().n, 1);
  srv.db.db.prepare('UPDATE cloud_limits SET win = win - ?').run(day + 1);
  await worker.scheduled({}, srv.env);
  assert.equal(srv.db.db.prepare('SELECT COUNT(*) AS n FROM cloud_limits').get().n, 0);
  assert.equal(srv.db.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key = 'ip-salt'").get().n, 0);
  assert.equal((await srv.env.PROTECTION.scan(srv.db.db)).messages, 1);
});
