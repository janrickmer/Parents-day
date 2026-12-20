// worker/briefkasten.js – Umzugswege (nur Cloudflare): ruhen ohne Schlüssel (so ist die echte Datei heute), Signatur vor jedem
// Zugriff auf die Datenbank, UMZUG_BIS, Stand, verschlüsselte Seiten, Einfrieren (mit Ablauf bzw. dauerhaft) und Aufräumen im
// eingefrorenen Zustand. Die Umzugsschlüssel sind Wegwerf-Schlüssel (P-256) in einer Kopie des Worker (loadUmzugWorker).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startMailboxServer, loadUmzugWorker, umzugKeyPair, WORKER_FILE } from '../e2e/mailbox-server.mjs';
import { openD1 } from '../../server/d1.mjs';
import realWorker from '../../worker/briefkasten.js';
import { createClient, decryptPage, fingerprint, signRequest } from '../../server/migrate.mjs';
import { createProtection, newKey } from '../../server/protection.mjs';
import { populate, api } from './umzug-helpers.mjs';

const sig = umzugKeyPair();
const enc = umzugKeyPair();
const w = await loadUmzugWorker({ signatur: sig.raw, verschluesselung: enc.raw });
const DAY = 86400e3;
const servers = [];
after(async () => {
  for (const s of servers) await s.close();
});
async function cloudflare(worker = w) {
  const s = await startMailboxServer({ worker });
  servers.push(s);
  return s;
}
const clientFor = (srv) => createClient({ source: srv.url, privateKey: sig.privateKey, waits: [10] });

/** Signierte Anfrage direkt an den Worker; signPath/signQuery/signMethod/signBody: absichtlich für etwas anderes signiert */
function signed(method, pathAndQuery, { key = sig.privateKey, zeit = Date.now(), body = '', signPath, signQuery, signMethod, signBody } = {}) {
  const url = new URL(pathAndQuery, 'http://cf.test');
  const signature = signRequest(key, { method: signMethod ?? method, pathname: signPath ?? url.pathname, query: signQuery ?? url.search.slice(1), zeit: String(zeit), body: signBody ?? body });
  return new Request(url, { method, headers: { 'X-Umzug-Zeit': String(zeit), 'X-Umzug-Signatur': signature }, body: method === 'GET' ? undefined : body });
}
const headersOf = (res) => Object.fromEntries([...res.headers.entries()].sort());
async function unknownRoute(worker = w) {
  const res = await worker.fetch(new Request('http://cf.test/v1/gibt-es-nicht'), { DB: openD1(':memory:') });
  return { status: res.status, body: await res.text(), headers: headersOf(res) };
}
const fakeMessage = (ct = 'C'.repeat(100)) => ({ v: 1, epk: 'E'.repeat(87), iv: 'I'.repeat(16), ct });
async function withClock(offsetMs, fn) {
  const real = Date.now;
  Date.now = () => real() + offsetMs;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

test('Echte Datei: Konstanten leer (heute) oder vollständig gültig – ohne Schlüssel keine Umzugswege und kein Einfrieren', async () => {
  const src = fs.readFileSync(WORKER_FILE, 'utf8');
  const value = (name) => {
    const m = new RegExp(`^const ${name} = '([^']*)';$`, 'm').exec(src);
    assert.ok(m, `${name} fehlt`);
    return m[1];
  };
  const keys = [value('UMZUG_SIGNATUR_KEY'), value('UMZUG_VERSCHLUESSELUNG_KEY')];
  const bis = value('UMZUG_BIS');
  for (const k of keys) assert.ok(k === '' || /^[A-Za-z0-9_-]{87}$/.test(k), 'Schlüssel: leer oder 87 Zeichen base64url');
  assert.ok(bis === '' || /^\d{4}-\d{2}-\d{2}$/.test(bis), 'UMZUG_BIS: leer oder JJJJ-MM-TT');
  assert.ok(keys.every((k) => k === '') || (keys.every((k) => k !== '') && bis !== ''), 'entweder nichts oder beide Schlüssel und UMZUG_BIS');

  if (keys.every((k) => k === '')) {
    // ruhend: ein (mit irgendeinem Schlüssel) signierter Umzugsweg ist ein unbekannter Weg
    const res = await realWorker.fetch(signed('GET', '/v1/umzug/stand'), { DB: openD1(':memory:') });
    const unknown = await unknownRoute(realWorker);
    assert.deepEqual({ status: res.status, body: await res.text(), headers: headersOf(res) }, unknown);
    // und eine Zeile „umzug-eingefroren“ wirkt nicht (es wird nicht einmal nachgesehen)
    const srv = await cloudflare(realWorker);
    srv.db.db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, day INTEGER NOT NULL)');
    srv.db.db.prepare("INSERT INTO meta (key, value, day) VALUES ('umzug-eingefroren', ?, 0)").run(JSON.stringify({ bis: 'dauerhaft', seit: Date.now() }));
    assert.equal((await api(srv.url, 'POST', `/v1/boxes/${'B'.repeat(32)}/messages`, { body: fakeMessage() })).status, 201);
  }
});

test('Gesundheit: Fassung 4 ohne Umzugsschlüssel (wie bisher), 5 mit eingetragenen Schlüsseln – auch nach UMZUG_BIS; ohne Datenbank', async () => {
  const health = async (worker) => {
    const counter = { n: 0 };
    const res = await worker.fetch(new Request('http://cf.test/v1/health'), { DB: openD1(':memory:', { counter }) });
    assert.equal(counter.n, 0, 'keine Anweisung an die Datenbank');
    return res.json();
  };
  const src = fs.readFileSync(WORKER_FILE, 'utf8');
  if (/^const UMZUG_SIGNATUR_KEY = '';$/m.test(src)) assert.deepEqual(await health(realWorker), { ok: true, service: 'ParentsDay-Briefkasten', version: 4, sync: 3 });
  assert.deepEqual(await health(await loadUmzugWorker()), { ok: true, service: 'ParentsDay-Briefkasten', version: 4, sync: 3 }, 'Kopie ohne Schlüssel');
  assert.deepEqual(await health(w), { ok: true, service: 'ParentsDay-Briefkasten', version: 5, sync: 3 });
  const expired = await loadUmzugWorker({ signatur: sig.raw, verschluesselung: enc.raw, bis: new Date().toISOString().slice(0, 10) });
  assert.deepEqual(await health(expired), { ok: true, service: 'ParentsDay-Briefkasten', version: 5, sync: 3 }, 'eingefügt bleibt eingefügt');
});

test('Ohne gültige Signatur: dieselbe 404 wie ein unbekannter Weg – ohne eine einzige Anweisung an eine frische Datenbank', async () => {
  const unknown = await unknownRoute();
  const now = Date.now();
  const variants = {
    'ohne Signatur': new Request('http://cf.test/v1/umzug/stand'),
    abgelaufen: signed('GET', '/v1/umzug/stand', { zeit: now - 6 * 60e3 }),
    'aus der Zukunft': signed('GET', '/v1/umzug/stand', { zeit: now + 6 * 60e3 }),
    'falscher Weg': signed('GET', '/v1/umzug/stand', { signPath: '/v1/umzug/seite' }),
    'falsche Abfrage': signed('GET', '/v1/umzug/seite?tabelle=directory&nach=0', { signQuery: 'tabelle=messages&nach=0' }),
    'falscher Schlüssel': signed('GET', '/v1/umzug/stand', { key: enc.privateKey }),
    'falsche Methode': signed('POST', '/v1/umzug/auftauen', { signMethod: 'GET' }),
    'veränderter Text': signed('POST', '/v1/umzug/auftauen', { body: 'x', signBody: '' }),
    'zu langer Text': signed('POST', '/v1/umzug/auftauen', { body: 'x'.repeat(2000) }),
    'Signatur kaputt': new Request('http://cf.test/v1/umzug/stand', { headers: { 'X-Umzug-Zeit': String(now), 'X-Umzug-Signatur': 'A'.repeat(85) } }),
    'Zeit kaputt': new Request('http://cf.test/v1/umzug/stand', { headers: { 'X-Umzug-Zeit': 'jetzt', 'X-Umzug-Signatur': 'A'.repeat(86) } }),
    'unbekannter Umzugsweg (signiert)': signed('GET', '/v1/umzug/export'),
    'Weg mit Schrägstrich (signiert)': signed('GET', '/v1/umzug/stand/'),
  };
  for (const [name, request] of Object.entries(variants)) {
    const counter = { n: 0 };
    const res = await w.fetch(request, { DB: openD1(':memory:', { counter }) });
    assert.deepEqual({ status: res.status, body: await res.text(), headers: headersOf(res) }, unknown, name);
    assert.equal(counter.n, 0, `${name}: keine Anweisung an die Datenbank`);
  }
  // Gegenprobe: richtig signiert antwortet derselbe Weg
  const ok = await w.fetch(signed('GET', '/v1/umzug/stand'), { DB: openD1(':memory:') });
  assert.equal(ok.status, 200);
});

test('Nach UMZUG_BIS und im Server-Betrieb gibt es die Umzugswege nicht (unbekannter Weg); das Einfrieren gilt im Server-Betrieb nie', async () => {
  const today = new Date().toISOString().slice(0, 10); // erster Tag ohne Wege: heute 00:00 UTC liegt zurück
  const expired = await loadUmzugWorker({ signatur: sig.raw, verschluesselung: enc.raw, bis: today });
  const unknown = await unknownRoute(expired);
  const res = await expired.fetch(signed('GET', '/v1/umzug/stand'), { DB: openD1(':memory:') });
  assert.deepEqual({ status: res.status, body: await res.text(), headers: headersOf(res) }, unknown);
  const invalid = await loadUmzugWorker({ signatur: sig.raw, verschluesselung: enc.raw, bis: '' });
  assert.equal((await invalid.fetch(signed('GET', '/v1/umzug/stand'), { DB: openD1(':memory:') })).status, 404);

  const protection = await createProtection({ PD_SEAL_KEYS: `1:${newKey()}`, PD_INDEX_KEYS: newKey() });
  const db = openD1(':memory:');
  await protection.check(db.db);
  const env = { DB: db, RUNTIME: 'server', PROTECTION: protection };
  assert.equal((await w.fetch(signed('GET', '/v1/umzug/stand'), env)).status, 404);
  db.db.prepare("INSERT INTO meta (key, value, day) VALUES ('umzug-eingefroren', ?, 0)").run(JSON.stringify({ bis: 'dauerhaft', seit: Date.now() }));
  const posted = await w.fetch(new Request(`http://cf.test/v1/boxes/${'B'.repeat(32)}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.1' }, body: JSON.stringify(fakeMessage()) }), env);
  assert.equal(posted.status, 201);
});

test('Stand: Zahlen je Tabelle und Fingerabdrücke der Schlüssel – keine Kennungen, keine Inhalte', async () => {
  const srv = await cloudflare();
  const data = await populate(srv.url, { messages: 4 });
  const stand = await clientFor(srv).call('GET', 'stand');
  const q = (sql) => srv.db.db.prepare(sql).get();
  assert.deepEqual(stand.tabellen.messages, { anzahl: 4, maxZeit: q('SELECT MAX(created_at) AS v FROM messages').v, summe: q('SELECT SUM(created_at % 1000000000) AS v FROM messages').v });
  assert.equal(stand.tabellen.directory.anzahl, 1);
  const b = q('SELECT version, updated_at, seen_at, chunks, size FROM backups');
  assert.deepEqual(stand.tabellen.backups, { anzahl: 1, maxZeit: Math.max(b.updated_at, b.seen_at), summe: 1, stuecke: b.chunks, groesse: b.size });
  assert.ok(b.chunks >= 3, 'mehrere Stücke');
  assert.deepEqual(stand.tabellen.backup_chunks, { anzahl: b.chunks, laenge: b.size });
  assert.deepEqual(stand.schluessel, { signatur: fingerprint(Buffer.from(sig.raw, 'base64url')), verschluesselung: fingerprint(Buffer.from(enc.raw, 'base64url')) });
  assert.equal(stand.eingefroren, false);
  assert.equal(stand.seit, null);
  assert.ok(Math.abs(stand.jetzt - Date.now()) < 5000);
  const text = JSON.stringify(stand);
  for (const secret of [data.mailbox.id, data.dirId, data.device.who, 'Beck']) assert.ok(!text.includes(secret));
});

test('Seiten: genau die Zeilen der Datenbank (nach rowid), höchstens 256 KB, nur für den Server lesbar; cloud_limits und meta nie', async () => {
  const srv = await cloudflare();
  const box = 'M'.repeat(32);
  for (let i = 0; i < 40; i++) assert.equal((await api(srv.url, 'POST', `/v1/boxes/${box}/messages`, { body: fakeMessage(`${i}`.padEnd(12000, 'c')) })).status, 201);
  await populate(srv.url, { messages: 2, cloudBytes: 300000 });
  const client = clientFor(srv);
  const cols = {
    messages: 'id, box_id, created_at, body',
    directory: 'dir_id, box_id, updated_at, body',
    backups: 'id, version, updated_at, seen_at, auth_hash, admin_hash, devices, iv, z, chunks, size, writer',
    backup_chunks: 'backup_id, idx, data',
  };
  for (const tabelle of Object.keys(cols)) {
    const rows = [];
    let nach = 0;
    let pages = 0;
    for (;;) {
      const envelope = await client.call('GET', 'seite', { tabelle, nach: String(nach) });
      assert.deepEqual(Object.keys(envelope).sort(), ['ct', 'epk', 'iv', 'nach', 'next', 'tabelle', 'v']);
      assert.equal(envelope.nach, nach);
      const page = decryptPage(enc.privateKey, envelope, { tabelle, nach });
      assert.equal(page.next, envelope.next);
      assert.ok(JSON.stringify(page.rows).length <= 256 * 1024, 'höchstens 256 KB Klartext je Seite');
      assert.equal(page.sha256, Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(page.rows)))).toString('base64url'));
      // an Tabelle und Stelle gebunden; der Signatur-Schlüssel öffnet nichts
      assert.throws(() => decryptPage(enc.privateKey, envelope, { tabelle, nach: nach + 1 }));
      assert.throws(() => decryptPage(enc.privateKey, envelope, { tabelle: tabelle === 'messages' ? 'directory' : 'messages', nach }));
      assert.throws(() => decryptPage(sig.privateKey, envelope, { tabelle, nach }));
      rows.push(...page.rows);
      pages++;
      if (envelope.next === null) break;
      nach = envelope.next;
    }
    const expected = srv.db.db.prepare(`SELECT ${cols[tabelle]} FROM ${tabelle} ORDER BY rowid`).all().map((r) => ({ ...r }));
    assert.deepEqual(rows, expected, tabelle);
    if (tabelle === 'messages') assert.ok(pages >= 2, 'mehrere Seiten');
    if (tabelle === 'backup_chunks') assert.ok(pages >= 2, 'Stücke auf mehreren Seiten');
  }
  for (const tabelle of ['cloud_limits', 'meta', '__proto__', 'constructor', 'messages;', '']) {
    const res = await w.fetch(signed('GET', `/v1/umzug/seite?tabelle=${encodeURIComponent(tabelle)}&nach=0`), srv.env);
    assert.equal(res.status, 400, tabelle);
    assert.deepEqual(await res.json(), { error: 'invalid-table' });
  }
  assert.equal((await w.fetch(signed('GET', '/v1/umzug/seite?tabelle=messages&nach=-1'), srv.env)).status, 400);
});

test('Einfrieren mit bis: Schreiben 503 bis zum Ablauf, Lesen geht (ohne seen_at zu schreiben), Zähler und ip-salt sind leer', async () => {
  // eigene Kopie: „ip-salt“ merkt sich jede Worker-Instanz für den Tag – hier soll die Zeile in dieser Datenbank entstehen
  const srv = await cloudflare(await loadUmzugWorker({ signatur: sig.raw, verschluesselung: enc.raw }));
  const data = await populate(srv.url, { messages: 2 });
  const { mailbox, device } = data;
  const count = (sql) => srv.db.db.prepare(sql).get().n;
  assert.ok(count('SELECT COUNT(*) AS n FROM cloud_limits') > 0);
  assert.equal(count("SELECT COUNT(*) AS n FROM meta WHERE key = 'ip-salt'"), 1);
  const client = clientFor(srv);
  const frozen = await client.call('POST', 'einfrieren', { bis: String(Date.now() + 60e3) });
  assert.ok(frozen.eingefroren && frozen.seit);
  assert.equal(count('SELECT COUNT(*) AS n FROM cloud_limits'), 0);
  assert.equal(count("SELECT COUNT(*) AS n FROM meta WHERE key = 'ip-salt'"), 0);

  const headers = { Authorization: `Bearer ${device.authToken}`, 'X-Device': device.secret, 'X-Who': device.who };
  const writes = [
    ['POST', `/v1/boxes/${mailbox.id}/messages`, { body: fakeMessage() }],
    ['DELETE', `/v1/boxes/${mailbox.id}/messages`, { token: mailbox.secret }],
    ['PUT', `/v1/directory/${data.dirId}`, { body: data.entry, token: mailbox.secret }],
    ['PUT', `/v1/sync/${device.syncId}`, { body: { baseVersion: 1, iv: 'I'.repeat(16), ct: 'C'.repeat(40), z: 0 }, headers }],
    ['POST', `/v1/sync/${device.syncId}/open`, { body: { who: device.who, device: 'D'.repeat(43) }, token: device.authToken }],
    ['DELETE', `/v1/sync/${device.syncId}`, { headers }],
  ];
  for (const [method, p, opts] of writes) assert.deepEqual(await api(srv.url, method, p, opts), { status: 503, data: { error: 'umzug', retryAfter: 600 } }, `${method} ${p}`);
  // Lesen geht weiter; der Abruf der Sicherung schreibt seen_at nicht (sonst änderte sich der Stand bei Cloudflare)
  srv.db.db.prepare('UPDATE backups SET seen_at = seen_at - ?').run(3 * DAY);
  const seen = srv.db.db.prepare('SELECT seen_at FROM backups').get().seen_at;
  assert.equal((await api(srv.url, 'GET', `/v1/boxes/${mailbox.id}/messages`, { token: mailbox.secret })).data.messages.length, 2);
  assert.deepEqual((await api(srv.url, 'GET', `/v1/directory/${data.dirId}`)).data, { iv: data.entry.iv, ct: data.entry.ct });
  assert.equal((await api(srv.url, 'GET', `/v1/sync/${device.syncId}`, { headers })).status, 200);
  assert.equal(srv.db.db.prepare('SELECT seen_at FROM backups').get().seen_at, seen);
  assert.equal(count('SELECT COUNT(*) AS n FROM messages'), 2);
  const stand = await client.call('GET', 'stand');
  assert.equal(stand.seit, frozen.seit);
  assert.ok(stand.eingefroren.bis > Date.now());

  // nach Ablauf (Uhr 61 s weiter) wieder offen – von selbst, ohne Auftauen
  await withClock(61e3, async () => {
    assert.equal((await api(srv.url, 'POST', `/v1/boxes/${mailbox.id}/messages`, { body: fakeMessage() })).status, 201);
    assert.equal((await api(srv.url, 'GET', `/v1/sync/${device.syncId}`, { headers })).status, 200);
    assert.ok(srv.db.db.prepare('SELECT seen_at FROM backups').get().seen_at > seen, 'seen_at wieder geschrieben');
    assert.equal((await clientFor(srv).call('GET', 'stand')).eingefroren, false);
  });
});

test('dauerhaft läuft nie ab (auch nach UMZUG_BIS); erneutes Einfrieren behält seit; auftauen öffnet wieder (wiederholbar); ungültiges bis → 400', async () => {
  const srv = await cloudflare();
  const client = clientFor(srv);
  const box = 'K'.repeat(32);
  const first = await client.call('POST', 'einfrieren', { bis: 'dauerhaft' });
  assert.deepEqual(first.eingefroren, { bis: 'dauerhaft' });
  await withClock(10 * 365 * DAY, async () => {
    assert.equal((await api(srv.url, 'POST', `/v1/boxes/${box}/messages`, { body: fakeMessage() })).status, 503);
    // die Umzugswege gibt es dann nicht mehr – eingefroren bleibt es trotzdem
    assert.equal((await w.fetch(signed('GET', '/v1/umzug/stand'), srv.env)).status, 404);
  });
  const again = await client.call('POST', 'einfrieren', { bis: String(Date.now() + 2 * 3600e3) });
  assert.equal(again.seit, first.seit, 'seit bleibt, solange eingefroren ist');
  assert.deepEqual(await client.call('POST', 'auftauen'), { eingefroren: false });
  assert.deepEqual(await client.call('POST', 'auftauen'), { eingefroren: false });
  assert.equal((await api(srv.url, 'POST', `/v1/boxes/${box}/messages`, { body: fakeMessage() })).status, 201);
  for (const bis of [String(Date.now() - 1000), 'abc', '', '12345']) {
    const res = await w.fetch(signed('POST', `/v1/umzug/einfrieren?bis=${bis}`), srv.env);
    assert.equal(res.status, 400, bis);
  }
  assert.equal((await w.fetch(signed('POST', '/v1/umzug/einfrieren'), srv.env)).status, 400);
  assert.equal(srv.db.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key = 'umzug-eingefroren'").get().n, 0);
});

test('Eingefroren: der Cron-Trigger löscht Abgelaufenes und ip-salt – sonst nichts', async () => {
  const srv = await cloudflare();
  const data = await populate(srv.url, { messages: 2 });
  await clientFor(srv).call('POST', 'einfrieren', { bis: 'dauerhaft' });
  const db = srv.db.db;
  const now = Date.now();
  db.prepare('INSERT INTO messages (id, box_id, created_at, body) VALUES (?, ?, ?, ?)').run('alt', data.mailbox.id, now - 250 * DAY, '{}');
  db.prepare('INSERT INTO directory (dir_id, box_id, updated_at, body) VALUES (?, ?, ?, ?)').run('A'.repeat(32), data.mailbox.id, now - 250 * DAY, '{}');
  db.prepare("INSERT INTO meta (key, value, day) VALUES ('ip-salt', 'x', 1)").run();
  db.prepare('INSERT INTO cloud_limits (key, win, n) VALUES (?, ?, 1), (?, ?, 1)').run('frisch', now, 'alt', now - 3 * DAY);
  const before = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
  const backups = before('SELECT * FROM backups');
  const chunks = before('SELECT * FROM backup_chunks');
  const freeze = before("SELECT * FROM meta WHERE key = 'umzug-eingefroren'");
  await w.scheduled({}, srv.env);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE id = 'alt'").get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM directory').get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key = 'ip-salt'").get().n, 0);
  assert.deepEqual(before('SELECT key FROM cloud_limits'), [{ key: 'frisch' }]);
  assert.deepEqual(before('SELECT * FROM backups'), backups);
  assert.deepEqual(before('SELECT * FROM backup_chunks'), chunks);
  assert.deepEqual(before("SELECT * FROM meta WHERE key = 'umzug-eingefroren'"), freeze);
});
