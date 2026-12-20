// server/migrate.mjs – Umzug von Cloudflare auf den eigenen Server: abholen (signiert, Seiten bleiben verschlüsselt), einspielen
// (prüfen, Kennungen neu rechnen, versiegeln, neu.sqlite ohne -wal/-shm), Abweichungen und „platz“ stoppen, wiederholbar, und die
// umgezogenen Daten sind im Server-Betrieb nutzbar: ein Gerät gleicht ohne Passwort ab, der Briefkasten öffnet sich mit den
// Schlüsseln der Lehrkraft, das Verzeichnis findet den Eintrag. Alles lokal, nur Wegwerf-Schlüssel.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startMailboxServer, loadUmzugWorker, umzugKeyPair } from '../e2e/mailbox-server.mjs';
import { abholenEinfrieren, abholenSeiten, abholenStand, createClient, einspielen, nachkontrolle, NEW_DB } from '../../server/migrate.mjs';
import { pruefen } from '../../server/tool.mjs';
import { createProtection } from '../../server/protection.mjs';
import { decryptForTeacher } from '../../js/core/mailbox.js';
import { decryptCloudData, encryptCloudData, hashOf, newDeviceSecret } from '../../js/core/cloud.js';
import { MIGRATE, api, cleanupDirs, deviceHeaders, freshKeys, populate, runNode, startService, tmpDir, valuesOf, writeEnv } from './umzug-helpers.mjs';

const sig = umzugKeyPair();
const enc = umzugKeyPair();
const w = await loadUmzugWorker({ signatur: sig.raw, verschluesselung: enc.raw });
const servers = [];
after(async () => {
  for (const s of servers) await s.close();
  cleanupDirs();
});

/**
 * Cloudflare (Kopie des Worker mit Umzugsschlüsseln) mit Daten, eingefroren, Stand und Seiten abgeholt.
 * before(srv): Änderungen an den Daten bei Cloudflare vor dem Abholen.
 */
async function prepared({ messages = 5, cloudBytes = 300000, freeze = true, before = null } = {}) {
  const srv = await startMailboxServer({ worker: w });
  servers.push(srv);
  const data = await populate(srv.url, { messages, cloudBytes });
  if (before) await before(srv, data);
  const client = createClient({ source: srv.url, privateKey: sig.privateKey, waits: [10] });
  if (freeze) await abholenEinfrieren({ client, bis: String(Date.now() + 2 * 3600e3) });
  const dir = tmpDir();
  const ordner = path.join(dir, 'umzug');
  fs.mkdirSync(ordner, { mode: 0o750 });
  await abholenStand({ client, ordner });
  await abholenSeiten({ client, ordner });
  const keyFile = path.join(dir, 'verschluesselung.pem');
  fs.writeFileSync(keyFile, enc.pem, { mode: 0o640 });
  const dataDir = path.join(dir, 'daten');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  const keys = freshKeys();
  return {
    srv,
    data,
    client,
    dir,
    ordner,
    standFile: path.join(ordner, 'stand.json'),
    seitenDir: path.join(ordner, 'seiten'),
    keyFile,
    dataDir,
    keys,
    values: valuesOf(keys),
    envFile: writeEnv(path.join(dir, 'parentsday.env'), keys),
  };
}
const run = (m, extra = {}) => einspielen({ standFile: m.standFile, seitenDir: m.seitenDir, keyFile: m.keyFile, dataDir: m.dataDir, values: m.values, ...extra });
const leftovers = (dataDir) => fs.readdirSync(dataDir).filter((f) => f.startsWith('neu.sqlite') || f.startsWith('umzug.pid'));

/** Kopie der abgeholten Dateien für eine Variante (stand.json, seiten/) */
function variant(m, change) {
  const dir = tmpDir();
  const ordner = path.join(dir, 'umzug');
  fs.cpSync(m.ordner, ordner, { recursive: true });
  const dataDir = path.join(dir, 'daten');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  const v = { ...m, ordner, dataDir, standFile: path.join(ordner, 'stand.json'), seitenDir: path.join(ordner, 'seiten') };
  change(v);
  return v;
}
const editJson = (file, fn) => fs.writeFileSync(file, JSON.stringify(fn(JSON.parse(fs.readFileSync(file, 'utf8')))));

test('Einspielen: Kennungen neu gerechnet, versiegelt, neu.sqlite ohne -wal/-shm – der Dienst liest alles, das Gerät gleicht ohne Passwort ab', async () => {
  const m = await prepared({ messages: 6 });
  const report = await run(m);
  assert.equal(report.ergebnis, 'ok', report.meldung);
  assert.equal(report.ohneAbweichung, true);
  assert.deepEqual(report.abweichungen, []);
  assert.deepEqual(report.tabellen.messages, { stand: 6, abgeholt: 6, eingespielt: 6 });
  assert.deepEqual(report.tabellen.directory, { stand: 1, abgeholt: 1, eingespielt: 1 });
  assert.equal(report.tabellen.backups.eingespielt, 1);
  assert.ok(report.tabellen.backup_chunks.eingespielt >= 4);
  assert.match(report.gesamtSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(fs.readdirSync(m.dataDir), [NEW_DB], 'nur neu.sqlite – keine -wal, -shm, -journal, keine Sperrdatei');

  // Inhalt: nur HMAC und versiegelt
  const file = path.join(m.dataDir, NEW_DB);
  const raw = new DatabaseSync(file, { readOnly: true });
  const protection = await createProtection(m.keys);
  try {
    assert.equal(raw.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
    const msg = raw.prepare('SELECT box_id, body FROM messages LIMIT 1').get();
    assert.equal(msg.box_id, await protection.idx('msgbox', m.data.mailbox.id));
    assert.match(msg.body, /^s1\.1\./);
    const d = raw.prepare('SELECT dir_id, box_id FROM directory').get();
    assert.equal(d.dir_id, await protection.idx('dir', m.data.dirId));
    assert.equal(d.box_id, await protection.idx('dirbox', m.data.mailbox.id));
    const b = raw.prepare('SELECT auth_hash, devices FROM backups').get();
    assert.equal(b.auth_hash, await protection.idx('auth', await hashOf(m.data.device.authToken)));
    assert.match(b.devices, /^s1\.1\./);
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM cloud_limits').get().n, 0);
    assert.deepEqual(raw.prepare('SELECT key FROM meta').all().map((r) => r.key), ['protection']);
  } finally {
    raw.close();
  }
  const bytes = fs.readFileSync(file).toString('latin1');
  for (const secret of [m.data.mailbox.id, m.data.dirId, await hashOf(m.data.device.authToken), 'Beck']) assert.ok(!bytes.includes(secret), 'kein Klartext in neu.sqlite');

  // Tausch wie auf dem Server (Systemebene), dann pruefen --stand und der Dienst
  fs.renameSync(file, path.join(m.dataDir, 'db.sqlite'));
  const check = await pruefen({ dataDir: m.dataDir, values: m.values, standFile: m.standFile });
  assert.equal(check.ok, true, check.abweichungen.join(', '));
  assert.equal(check.standGleich, true);
  const service = await startService(m.dataDir, m.envFile);
  try {
    const base = service.url;
    // Gerät der Lehrkraft: mit den gespeicherten Werten (Token, Geräte-Geheimnis) – ohne Passwort
    const { device } = m.data;
    const got = await api(base, 'GET', `/v1/sync/${device.syncId}`, { headers: deviceHeaders(device) });
    assert.equal(got.status, 200);
    assert.deepEqual(await decryptCloudData(device.keys, got.data), m.data.state);
    const next = await encryptCloudData(device.keys, { name: 'nach dem Umzug' }, 2);
    assert.equal((await api(base, 'PUT', `/v1/sync/${device.syncId}`, { body: { baseVersion: 1, ...next }, headers: deviceHeaders(device) })).status, 200);
    assert.deepEqual(await decryptCloudData(device.keys, (await api(base, 'GET', `/v1/sync/${device.syncId}`, { headers: deviceHeaders(device) })).data), { name: 'nach dem Umzug' });
    // neues Gerät mit Passwort geht ebenfalls
    const other = newDeviceSecret();
    const opened = await api(base, 'POST', `/v1/sync/${device.syncId}/open`, { body: { who: device.who, device: await hashOf(other) }, token: device.authToken });
    assert.equal(opened.data.found, true);
    // Briefkasten: öffnet sich mit dem Schlüssel der Lehrkraft
    const { mailbox } = m.data;
    const list = await api(base, 'GET', `/v1/boxes/${mailbox.id}/messages`, { token: mailbox.secret });
    assert.equal(list.status, 200);
    const payloads = await Promise.all(list.data.messages.map((x) => decryptForTeacher(mailbox.privateKey, x)));
    const byName = (a, b) => a.lastName.localeCompare(b.lastName);
    assert.deepEqual(payloads.sort(byName), [...m.data.payloads].sort(byName));
    // Verzeichnis: der Termin-Schlüssel findet den Eintrag
    assert.deepEqual((await api(base, 'GET', `/v1/directory/${m.data.dirId}`)).data, { iv: m.data.entry.iv, ct: m.data.entry.ct });
    // und es geht weiter: neue Rückmeldung, Eintrag aktualisieren
    assert.equal((await api(base, 'POST', `/v1/boxes/${mailbox.id}/messages`, { body: list.data.messages[0] })).status, 201);
    assert.equal((await api(base, 'PUT', `/v1/directory/${m.data.dirId}`, { body: m.data.entry, token: mailbox.secret })).status, 200);
  } finally {
    assert.equal(await service.stop(), 0, service.output());
  }
});

test('Abweichungen stoppen das Einspielen – Klasse im Bericht, nichts bleibt liegen', async () => {
  const m = await prepared({ messages: 3, cloudBytes: 300000 });
  const pages = fs.readdirSync(m.seitenDir);
  assert.ok(pages.includes('backup_chunks-000001.json'), 'Stücke auf mehreren Seiten');
  const cases = {
    'Anzahl im Stand': [(v) => editJson(v.standFile, (s) => ({ ...s, tabellen: { ...s.tabellen, messages: { ...s.tabellen.messages, anzahl: 4 } } })), 'abweichung'],
    'Zeitstempel im Stand': [(v) => editJson(v.standFile, (s) => ({ ...s, tabellen: { ...s.tabellen, directory: { ...s.tabellen.directory, maxZeit: s.tabellen.directory.maxZeit + 1 } } })), 'abweichung'],
    'Seite fehlt': [(v) => fs.unlinkSync(path.join(v.seitenDir, 'backup_chunks-000001.json')), 'unvollstaendig'],
    'fertig.json fehlt': [(v) => fs.unlinkSync(path.join(v.seitenDir, 'fertig.json')), 'unvollstaendig'],
    'Seiten vertauscht': [
      (v) => {
        const a = path.join(v.seitenDir, 'backup_chunks-000000.json');
        const b = path.join(v.seitenDir, 'backup_chunks-000001.json');
        const t = `${a}.x`;
        fs.renameSync(a, t);
        fs.renameSync(b, a);
        fs.renameSync(t, b);
      },
      'unvollstaendig',
    ],
    'Seite einer anderen Tabelle': [(v) => fs.copyFileSync(path.join(v.seitenDir, 'directory-000000.json'), path.join(v.seitenDir, 'messages-000000.json')), 'unvollstaendig'],
    'Geheimtext verändert': [
      (v) =>
        editJson(path.join(v.seitenDir, 'messages-000000.json'), (p) => {
          const i = Math.floor(p.ct.length / 2);
          return { ...p, ct: p.ct.slice(0, i) + (p.ct[i] === 'A' ? 'B' : 'A') + p.ct.slice(i + 1) };
        }),
      'ungueltig',
    ],
    'Stelle umetikettiert': [(v) => editJson(path.join(v.seitenDir, 'backup_chunks-000001.json'), (p) => ({ ...p, nach: p.nach + 1 })), 'unvollstaendig'],
    'anderer Verschlüsselungs-Schlüssel': [(v) => editJson(v.standFile, (s) => ({ ...s, schluessel: { ...s.schluessel, verschluesselung: 'X'.repeat(43) } })), 'schluessel'],
    'nicht eingefroren': [(v) => editJson(v.standFile, (s) => ({ ...s, eingefroren: false, seit: null })), 'nicht-eingefroren'],
    'Seite als Verknüpfung': [
      (v) => {
        const f = path.join(v.seitenDir, 'directory-000000.json');
        fs.renameSync(f, `${f}.echt`);
        fs.symlinkSync(`${f}.echt`, f);
      },
      'ungueltig',
    ],
  };
  for (const [name, [change, klasse]] of Object.entries(cases)) {
    const v = variant(m, change);
    const report = await run(v);
    assert.equal(report.ergebnis, 'abgebrochen', name);
    assert.equal(report.klasse, klasse, `${name}: ${report.klasse} – ${report.meldung}`);
    assert.equal(report.ohneAbweichung, false);
    assert.deepEqual(leftovers(v.dataDir), [], `${name}: nichts bleibt liegen`);
  }
  // Gegenprobe: unverändert geht es
  assert.equal((await run(variant(m, () => {}))).ergebnis, 'ok');
  // ohne Einfrieren nur als Probe – und die Probe hinterlässt keine Datenbank
  const probe = await run(
    variant(m, (v) => editJson(v.standFile, (s) => ({ ...s, eingefroren: false, seit: null }))),
    { probe: true },
  );
  assert.equal(probe.ergebnis, 'ok', probe.meldung);
  assert.equal(probe.probe, true);
});

test('Bei Cloudflare unvollständige Sicherung oder ungültige Zeile → Abbruch; verwaiste Stücke werden gezählt, nicht übernommen', async () => {
  const missing = await prepared({
    before: (srv) => srv.db.db.prepare('DELETE FROM backup_chunks WHERE idx = 1').run(),
  });
  const r1 = await run(missing);
  assert.equal(r1.klasse, 'abweichung', r1.meldung);
  assert.ok(r1.abweichungen.includes('backups.stuecke-vollstaendig'), r1.abweichungen.join(', '));
  assert.deepEqual(leftovers(missing.dataDir), []);

  const invalid = await prepared({
    before: (srv) => srv.db.db.prepare("UPDATE messages SET body = 'kaputt' WHERE rowid = (SELECT MIN(rowid) FROM messages)").run(),
  });
  const r2 = await run(invalid);
  assert.equal(r2.klasse, 'ungueltig', r2.meldung);
  assert.deepEqual(leftovers(invalid.dataDir), []);

  const orphan = await prepared({
    before: (srv) => srv.db.db.prepare('INSERT INTO backup_chunks (backup_id, idx, data) VALUES (?, 0, ?)').run('O'.repeat(43), 'verwaist'),
  });
  const r3 = await run(orphan);
  assert.equal(r3.ergebnis, 'ok', r3.meldung);
  assert.equal(r3.uebersprungen, 1);
  assert.equal(r3.tabellen.backup_chunks.abgeholt, r3.tabellen.backup_chunks.eingespielt + 1);
});

test('platz: zu große Cloud-Sicherungen oder eine zu große Datenbank → Klasse „platz“, nichts bleibt liegen', async () => {
  const m = await prepared({ messages: 2 });
  const small = await run(m, { values: { ...m.values, SYNC_MAX_TOTAL_CHARS: 100000 } });
  assert.equal(small.klasse, 'platz', small.meldung);
  assert.equal(small.groesse.grenze, 80000);
  assert.deepEqual(leftovers(m.dataDir), []);
  const db = await run(m, { values: { ...m.values, PD_MAX_DB_BYTES: 200000 } });
  assert.equal(db.klasse, 'platz', db.meldung);
  assert.ok(db.dbBytes >= 160000);
  assert.deepEqual(leftovers(m.dataDir), []);
});

test('Wiederholbar: ein zweiter Lauf baut neu.sqlite gleich wieder auf (auch über Reste eines abgebrochenen Laufs)', async () => {
  const m = await prepared({ messages: 4 });
  const strip = ({ dauerMs, ...r }) => r;
  const first = await run(m);
  assert.equal(first.ergebnis, 'ok');
  const file = path.join(m.dataDir, NEW_DB);
  const aggregate = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return ['messages', 'directory', 'backups', 'backup_chunks'].map((t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n);
    } finally {
      db.close();
    }
  };
  const counts = aggregate();
  const inode = fs.statSync(file).ino;
  // Reste wie nach einem Absturz
  fs.writeFileSync(`${file}.bau`, 'halb');
  fs.writeFileSync(`${file}-wal`, 'alt');
  const second = await run(m);
  assert.deepEqual(strip(second), strip(first));
  assert.deepEqual(aggregate(), counts);
  assert.notEqual(fs.statSync(file).ino, inode, 'neu aufgebaut');
  assert.deepEqual(fs.readdirSync(m.dataDir), [NEW_DB]);
});

test('Nachkontrolle: dauerhaft eingefroren und nichts Neues → in Ordnung; eine neue Zeile bei Cloudflare → Abweichung', async () => {
  const m = await prepared({ messages: 2 });
  assert.equal((await run(m)).ergebnis, 'ok');
  const notYet = await nachkontrolle({ client: m.client, standFile: m.standFile });
  assert.deepEqual(notYet, { ok: false, abweichungen: ['eingefroren'] });
  await abholenEinfrieren({ client: m.client, bis: 'dauerhaft' });
  assert.deepEqual(await nachkontrolle({ client: m.client, standFile: m.standFile }), { ok: true, abweichungen: [] });
  // eine Löschung nach Frist ist erlaubt
  m.srv.db.db.prepare('DELETE FROM directory').run();
  assert.deepEqual(await nachkontrolle({ client: m.client, standFile: m.standFile }), { ok: true, abweichungen: [] });
  // eine neue Rückmeldung (z. B. ein Wettlauf beim Einfrieren) fällt auf
  m.srv.db.db.prepare('INSERT INTO messages (id, box_id, created_at, body) VALUES (?, ?, ?, ?)').run('neu', 'N'.repeat(32), Date.now() + 1000, '{}');
  assert.deepEqual(await nachkontrolle({ client: m.client, standFile: m.standFile }), { ok: false, abweichungen: ['messages.anzahl', 'messages.maxZeit'] });
});

test('Befehlszeile: abholen und einspielen als eigene Prozesse – Exit-Codes, Bericht nur mit Zahlen (≤ 64 KB)', async () => {
  const srv = await startMailboxServer({ worker: w });
  servers.push(srv);
  const data = await populate(srv.url, { messages: 3 });
  const dir = tmpDir();
  const sigFile = path.join(dir, 'signatur.pem');
  const encFile = path.join(dir, 'verschluesselung.pem');
  fs.writeFileSync(sigFile, sig.pem, { mode: 0o640 });
  fs.writeFileSync(encFile, enc.pem, { mode: 0o640 });
  const ordner = path.join(dir, 'umzug');
  fs.mkdirSync(ordner);
  const dataDir = path.join(dir, 'daten');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  const keys = freshKeys();
  const envFile = writeEnv(path.join(dir, 'parentsday.env'), keys);
  const abholen = (...args) => runNode([MIGRATE, 'abholen', ...args, '--quelle', srv.url, '--signatur', sigFile]);

  let r = await abholen('einfrieren', '--bis', String(Date.now() + 2 * 3600e3));
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).eingefroren, true);
  r = await abholen('stand', '--ordner', ordner);
  assert.equal(r.code, 0, r.err);
  assert.ok(!r.out.includes('anzahl'), 'keine Zahlen der Tabellen in der Ausgabe');
  r = await abholen('seiten', '--ordner', ordner);
  assert.equal(r.code, 0, r.err);
  assert.ok(JSON.parse(r.out).seiten >= 4);
  // die Seiten sind für die Gruppe lesbar (pd-app), für andere nicht
  assert.equal(fs.statSync(path.join(ordner, 'seiten', 'messages-000000.json')).mode & 0o777, 0o640);

  const berichtFile = path.join(dir, 'bericht.json');
  const einspielenArgs = ['--stand', path.join(ordner, 'stand.json'), '--seiten', path.join(ordner, 'seiten'), '--schluessel', encFile, '--daten', dataDir, '--umgebung', envFile, '--bericht', berichtFile];
  r = await runNode([MIGRATE, 'einspielen', ...einspielenArgs]);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).ergebnis, 'ok');
  const text = fs.readFileSync(berichtFile, 'utf8');
  assert.ok(Buffer.byteLength(text) <= 64 * 1024);
  const bericht = JSON.parse(text);
  assert.equal(bericht.ohneAbweichung, true);
  assert.ok(!('meldung' in bericht));
  for (const secret of [data.mailbox.id, data.dirId, data.device.who, await hashOf(data.device.authToken), 'Beck', keys.PD_SEAL_KEYS.slice(2)]) {
    assert.ok(!text.includes(secret) && !r.out.includes(secret) && !r.err.includes(secret), 'keine Kennung, kein Inhalt, kein Schlüssel');
  }
  assert.deepEqual(fs.readdirSync(dataDir), [NEW_DB]);
  // wiederholt: wieder 0
  assert.equal((await runNode([MIGRATE, 'einspielen', ...einspielenArgs])).code, 0);

  // falscher Signatur-Schlüssel → 404 → Abbruch
  const wrong = path.join(dir, 'falsch.pem');
  fs.writeFileSync(wrong, enc.pem, { mode: 0o600 });
  r = await runNode([MIGRATE, 'abholen', 'stand', '--quelle', srv.url, '--signatur', wrong, '--ordner', ordner]);
  assert.equal(r.code, 1);
  assert.match(r.err, /404/);
  // ungültige Angaben → 2
  for (const args of [
    ['abholen', 'stand', '--quelle', 'ftp://x', '--signatur', sigFile, '--ordner', ordner],
    ['abholen', 'stand', '--quelle', 'https://x.example/pfad', '--signatur', sigFile, '--ordner', ordner],
    ['abholen', 'stand', '--quelle', srv.url, '--signatur', sigFile],
    ['abholen', 'loeschen', '--quelle', srv.url, '--signatur', sigFile],
    ['einspielen', '--seiten', ordner],
    ['einspielen', ...einspielenArgs, '--geheim', 'x'],
    ['unbekannt'],
  ]) {
    r = await runNode([MIGRATE, ...args]);
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.err}`);
    assert.ok(!r.err.includes('geheim x') && !r.err.includes('ftp://x'), 'Meldungen ohne Werte');
  }
  // für alle lesbarer Schlüssel → 2; ungültige PD-Schlüssel → 3
  const open = path.join(dir, 'offen.pem');
  fs.writeFileSync(open, sig.pem, { mode: 0o644 });
  fs.chmodSync(open, 0o644);
  assert.equal((await runNode([MIGRATE, 'abholen', 'stand', '--quelle', srv.url, '--signatur', open, '--ordner', ordner])).code, 2);
  const badEnv = writeEnv(path.join(dir, 'kaputt.env'), { PD_SEAL_KEYS: '1:kurz', PD_INDEX_KEYS: keys.PD_INDEX_KEYS });
  r = await runNode([MIGRATE, 'einspielen', ...einspielenArgs.slice(0, -4), '--umgebung', badEnv]);
  assert.equal(r.code, 3, r.err);
  assert.ok(!r.err.includes('kurz'));
});
