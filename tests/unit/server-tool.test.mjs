// server/tool.mjs – Werkzeuge für die Datenbank des eigenen Servers: pruefen (Kennung, integrity_check, jeder versiegelte Wert,
// Zahlen gegen einen Stand), Schlüsselwechsel versiegeln (PD_SEAL_KEYS) und neu-indizieren (PD_INDEX_KEYS) – danach liest der Dienst
// alles, ein Gerät gleicht ohne Passwort ab – und der Lasttest „last“ (Speicher beim Abholen eines vollen Briefkastens, O2).
// Nur lokal, nur Wegwerf-Schlüssel; der Dienst läuft als eigener Prozess (server/start.mjs).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { newKey } from '../../server/protection.mjs';
import { decryptForTeacher } from '../../js/core/mailbox.js';
import { decryptCloudData } from '../../js/core/cloud.js';
import { TOOL, api, cleanupDirs, deviceHeaders, freshKeys, populate, runNode, startService, tmpDir, writeEnv } from './umzug-helpers.mjs';

after(cleanupDirs);

/** Datenverzeichnis mit Daten (über den Dienst angelegt, Dienst danach gestoppt) */
async function filled(keys = freshKeys()) {
  const dir = tmpDir('pd-tool-');
  const dataDir = path.join(dir, 'daten');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  const envFile = writeEnv(path.join(dir, 'parentsday.env'), keys);
  const service = await startService(dataDir, envFile);
  let data;
  try {
    data = await populate(service.url, { messages: 4, cloudBytes: 250000 });
  } finally {
    assert.equal(await service.stop(), 0);
  }
  return { dir, dataDir, envFile, keys, data };
}
const tool = (...args) => runNode([TOOL, ...args]);
const lastJson = (out) => JSON.parse(out.trim().split('\n').pop());

/** Der Dienst liest alles: Gerät gleicht ohne Passwort ab, Briefkasten und Verzeichnis */
async function serviceReadsEverything(dataDir, envFile, data) {
  const service = await startService(dataDir, envFile);
  try {
    const got = await api(service.url, 'GET', `/v1/sync/${data.device.syncId}`, { headers: deviceHeaders(data.device) });
    assert.equal(got.status, 200);
    assert.deepEqual(await decryptCloudData(data.device.keys, got.data), data.state);
    const list = await api(service.url, 'GET', `/v1/boxes/${data.mailbox.id}/messages`, { token: data.mailbox.secret });
    assert.equal(list.data.messages.length, data.payloads.length);
    assert.equal((await decryptForTeacher(data.mailbox.privateKey, list.data.messages[0])).app, 'ParentsDay');
    assert.deepEqual((await api(service.url, 'GET', `/v1/directory/${data.dirId}`)).data, { iv: data.entry.iv, ct: data.entry.ct });
  } finally {
    assert.equal(await service.stop(), 0, service.output());
  }
}

test('pruefen: in Ordnung, nur bei gestopptem Dienst; beschädigter Wert oder falsche Schlüssel → 3; Abweichung vom Stand → 1', async () => {
  const f = await filled();
  let r = await tool('pruefen', '--daten', f.dataDir, '--umgebung', f.envFile);
  assert.equal(r.code, 0, r.err);
  const out = lastJson(r.out);
  assert.equal(out.ok, true);
  assert.equal(out.integritaet, 'ok');
  assert.equal(out.werte.messages, 4);
  assert.equal(out.werte.directory, 1);
  assert.equal(out.werte.backups, 1);
  assert.ok(out.werte.chunks >= 3);
  assert.ok(!r.out.includes(f.data.mailbox.id));

  // Stand: gleiche Zahlen → in Ordnung, andere → Abweichung
  const db = new DatabaseSync(path.join(f.dataDir, 'db.sqlite'), { readOnly: true });
  const q = (sql) => db.prepare(sql).get();
  const b = q('SELECT MAX(MAX(updated_at, seen_at)) AS maxZeit, SUM(version) AS summe, SUM(chunks) AS stuecke, SUM(size) AS groesse FROM backups');
  const stand = {
    v: 1,
    eingefroren: { bis: 'dauerhaft' },
    seit: 1,
    tabellen: {
      messages: { anzahl: 4, maxZeit: q('SELECT MAX(created_at) AS v FROM messages').v, summe: q('SELECT SUM(created_at % 1000000000) AS v FROM messages').v },
      directory: { anzahl: 1, maxZeit: q('SELECT MAX(updated_at) AS v FROM directory').v, summe: q('SELECT SUM(updated_at % 1000000000) AS v FROM directory').v },
      backups: { anzahl: 1, ...b },
      backup_chunks: { anzahl: b.stuecke, laenge: b.groesse },
    },
    schluessel: {},
  };
  db.close();
  const standFile = path.join(f.dir, 'stand.json');
  fs.writeFileSync(standFile, JSON.stringify(stand));
  r = await tool('pruefen', '--daten', f.dataDir, '--umgebung', f.envFile, '--stand', standFile);
  assert.equal(r.code, 0, r.err);
  assert.equal(lastJson(r.out).standGleich, true);
  stand.tabellen.messages.anzahl = 5;
  stand.tabellen.backups.groesse += 1;
  fs.writeFileSync(standFile, JSON.stringify(stand));
  r = await tool('pruefen', '--daten', f.dataDir, '--umgebung', f.envFile, '--stand', standFile);
  assert.equal(r.code, 1);
  assert.deepEqual(lastJson(r.out).abweichungen, ['messages.anzahl', 'backups.groesse']);

  // läuft der Dienst, verweigert das Werkzeug
  const service = await startService(f.dataDir, f.envFile);
  try {
    r = await tool('pruefen', '--daten', f.dataDir, '--umgebung', f.envFile);
    assert.equal(r.code, 1);
    assert.match(r.err, /Dienst läuft noch/);
  } finally {
    await service.stop();
  }
  // falsche Schlüssel → 3
  const other = writeEnv(path.join(f.dir, 'andere.env'), freshKeys());
  assert.equal((await tool('pruefen', '--daten', f.dataDir, '--umgebung', other)).code, 3);
  // ein beschädigter Wert → 3 (Zahlen in der Meldung, kein Wert)
  const rw = new DatabaseSync(path.join(f.dataDir, 'db.sqlite'));
  rw.prepare("UPDATE messages SET body = substr(body, 1, 20) || 'AAAA' || substr(body, 25) WHERE rowid = (SELECT MIN(rowid) FROM messages)").run();
  rw.close();
  r = await tool('pruefen', '--daten', f.dataDir, '--umgebung', f.envFile);
  assert.equal(r.code, 3);
  assert.match(r.err, /messages 1/);
  // Angaben fehlen oder unsicher → 2; keine Datenbank → 1
  assert.equal((await tool('pruefen', '--daten', f.dataDir)).code, 2);
  assert.equal((await tool('gibt-es-nicht')).code, 2);
  const loose = writeEnv(path.join(f.dir, 'lose.env'), f.keys);
  fs.chmodSync(loose, 0o644);
  assert.equal((await tool('pruefen', '--daten', f.dataDir, '--umgebung', loose)).code, 2);
  const empty = path.join(f.dir, 'leer');
  fs.mkdirSync(empty, { mode: 0o700 });
  r = await tool('pruefen', '--daten', empty, '--umgebung', f.envFile);
  assert.equal(r.code, 1);
  assert.match(r.err, /keine Datenbank/);
});

test('versiegeln: neuer Versiegelungs-Schlüssel hinten angehängt → alles neu versiegelt; danach geht es ohne den alten (wiederholbar)', async () => {
  const f = await filled();
  const fresh = newKey();
  const both = writeEnv(path.join(f.dir, 'beide.env'), { ...f.keys, PD_SEAL_KEYS: `${f.keys.PD_SEAL_KEYS},2:${fresh}` });
  const onlyNew = writeEnv(path.join(f.dir, 'neu.env'), { ...f.keys, PD_SEAL_KEYS: `2:${fresh}` });
  // ohne den alten Schlüssel startet der Dienst noch nicht (fail closed)
  await assert.rejects(startService(f.dataDir, onlyNew), (err) => err.exitCode === 3);
  let r = await tool('versiegeln', '--daten', f.dataDir, '--umgebung', both);
  assert.equal(r.code, 0, r.err);
  const out = lastJson(r.out);
  assert.equal(out.schluessel, 2);
  assert.equal(out.neuVersiegelt.messages, 4);
  assert.equal(out.neuVersiegelt.directory, 1);
  assert.equal(out.neuVersiegelt.backups, 1);
  assert.ok(out.neuVersiegelt.chunks >= 3);
  assert.equal(out.neuVersiegelt.kennung, 1);
  const db = new DatabaseSync(path.join(f.dataDir, 'db.sqlite'), { readOnly: true });
  for (const [t, c] of [
    ['messages', 'body'],
    ['directory', 'body'],
    ['backups', 'devices'],
    ['backup_chunks', 'data'],
  ]) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${c} NOT LIKE 's1.2.%'`).get().n, 0, t);
  }
  db.close();
  r = await tool('versiegeln', '--daten', f.dataDir, '--umgebung', both);
  assert.equal(r.code, 0);
  assert.deepEqual(lastJson(r.out).neuVersiegelt, { messages: 0, directory: 0, backups: 0, chunks: 0, kennung: 0 });
  await serviceReadsEverything(f.dataDir, onlyNew, f.data);
  assert.equal((await tool('pruefen', '--daten', f.dataDir, '--umgebung', onlyNew)).code, 0);
});

test('neu-indizieren: neuer Index-Schlüssel → Kennungen weitergerechnet, neu versiegelt, Zähler gelöscht; Geräte gleichen ohne Passwort ab', async () => {
  const f = await filled();
  const db0 = new DatabaseSync(path.join(f.dataDir, 'db.sqlite'), { readOnly: true });
  assert.ok(db0.prepare('SELECT COUNT(*) AS n FROM cloud_limits').get().n > 0);
  const oldIds = db0.prepare('SELECT box_id FROM messages').all().map((r) => r.box_id);
  db0.close();
  const appended = writeEnv(path.join(f.dir, 'tiefe2.env'), { ...f.keys, PD_INDEX_KEYS: `${f.keys.PD_INDEX_KEYS},${newKey()}` });
  // vor dem Neu-Indizieren startet der Dienst mit dem angehängten Schlüssel nicht (Abfragen liefen sonst ins Leere)
  await assert.rejects(startService(f.dataDir, appended), (err) => err.exitCode === 3);
  let r = await tool('neu-indizieren', '--daten', f.dataDir, '--umgebung', appended);
  assert.equal(r.code, 0, r.err);
  const out = lastJson(r.out);
  assert.equal(out.tiefeVorher, 1);
  assert.equal(out.tiefe, 2);
  assert.equal(out.neuIndiziert.messages, 4);
  assert.equal(out.neuIndiziert.directory, 1);
  assert.equal(out.neuIndiziert.backups, 1);
  assert.ok(out.neuIndiziert.chunks >= 3);
  assert.ok(out.zaehlerGeloescht > 0);
  const db = new DatabaseSync(path.join(f.dataDir, 'db.sqlite'), { readOnly: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cloud_limits').get().n, 0);
  assert.ok(db.prepare('SELECT box_id FROM messages').all().every((row) => !oldIds.includes(row.box_id)));
  assert.equal(JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'protection'").get().value).depth, 2);
  db.close();
  await serviceReadsEverything(f.dataDir, appended, f.data);
  // ohne neuen Schlüssel: nichts zu tun
  r = await tool('neu-indizieren', '--daten', f.dataDir, '--umgebung', appended);
  assert.equal(r.code, 0);
  assert.deepEqual(lastJson(r.out).neuIndiziert, { messages: 0, directory: 0, backups: 0, chunks: 0 });
  // der alte Index-Schlüssel darf nicht fehlen
  assert.equal((await tool('neu-indizieren', '--daten', f.dataDir, '--umgebung', f.envFile)).code, 3);
});

test('Schlüsselwechsel wie der Auftrag: beide Schlüssel angehängt, versiegeln, neu-indizieren, alten Versiegelungs-Schlüssel entfernen', async () => {
  const f = await filled();
  const seal = newKey();
  const index = newKey();
  const appended = writeEnv(path.join(f.dir, 'angehaengt.env'), { PD_SEAL_KEYS: `${f.keys.PD_SEAL_KEYS},2:${seal}`, PD_INDEX_KEYS: `${f.keys.PD_INDEX_KEYS},${index}` });
  const final = writeEnv(path.join(f.dir, 'danach.env'), { PD_SEAL_KEYS: `2:${seal}`, PD_INDEX_KEYS: `${f.keys.PD_INDEX_KEYS},${index}` });
  let r = await tool('versiegeln', '--daten', f.dataDir, '--umgebung', appended);
  assert.equal(r.code, 0, r.err);
  r = await tool('neu-indizieren', '--daten', f.dataDir, '--umgebung', appended);
  assert.equal(r.code, 0, r.err);
  assert.equal((await tool('pruefen', '--daten', f.dataDir, '--umgebung', final)).code, 0);
  await serviceReadsEverything(f.dataDir, final, f.data);
});

test('last: Lasttest im eigenen Ordner – voller Briefkasten (8 MB), Speicherzuwachs beim Abholen unter 80 MB (O2); kleine Grenze per Umgebungsdatei', async () => {
  const dir = tmpDir('pd-last-');
  let r = await tool('last', '--ordner', dir);
  assert.equal(r.code, 0, r.err);
  const full = lastJson(r.out);
  assert.equal(full.ok, true);
  assert.equal(full.grenzeBytes, 8000000);
  assert.ok(full.nachrichten >= 360, String(full.nachrichten));
  assert.ok(full.antwortBytes > 5e6);
  assert.ok(full.rssZuwachsBytes < 80e6, `Speicherzuwachs ${full.rssZuwachsBytes}`);
  assert.deepEqual(fs.readdirSync(dir), [], 'temporärer Ordner wieder entfernt');
  const env = writeEnv(path.join(tmpDir('pd-last-env-'), 'last.env'), { MAX_BOX_BYTES: '200000' });
  r = await tool('last', '--umgebung', env, '--ordner', dir);
  assert.equal(r.code, 0, r.err);
  const small = lastJson(r.out);
  assert.equal(small.grenzeBytes, 200000);
  assert.ok(small.nachrichten >= 9 && small.nachrichten <= 11, String(small.nachrichten));
});
