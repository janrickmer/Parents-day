// Schutz der gespeicherten Daten auf dem eigenen Server (server/protection.mjs): Schlüssel, Versiegeln, verkettete HMACs,
// IP-Pseudonyme, Kennung (check) und Prüfung aller Zeilen (scan). Nur mit Wegwerf-Schlüsseln.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createProtection, newKey, parseKeyList, validateKeys, ProtectionError } from '../../server/protection.mjs';

const keys = (seal = [`1:${newKey()}`], index = [newKey()]) => ({ PD_SEAL_KEYS: seal.join(','), PD_INDEX_KEYS: index.join(',') });

test('Schlüssel: Format [Kennung:]Schlüssel, Meldungen ohne Wert', () => {
  const k = newKey();
  assert.match(k, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(
    parseKeyList('PD_SEAL_KEYS', `${k},7:${newKey()}`).map((e) => e.kid),
    [1, 7],
  );
  assert.equal(validateKeys(keys([newKey(), newKey()], [newKey(), newKey(), newKey()])).indexKeys, 3);
  const bad = [
    ['', /fehlt/],
    ['abc', /kein gültiger Schlüssel/],
    [`0:${k}`, /ungültige Kennung/],
    [`10000:${k}`, /Form|ungültige Kennung/],
    [`01:${k}`, /ungültige Kennung/],
    [`3:${k},3:${newKey()}`, /Kennung 3 kommt doppelt/],
    [`${k},${k}`, /wiederholt/],
  ];
  for (const [text, re] of bad) {
    assert.throws(() => parseKeyList('PD_SEAL_KEYS', text), (err) => err instanceof ProtectionError && re.test(err.message) && !err.message.includes(k));
  }
  // bei PD_INDEX_KEYS zählt nur die Reihenfolge – gleiche Kennungen stören nicht
  assert.equal(parseKeyList('PD_INDEX_KEYS', `1:${newKey()},1:${newKey()}`, { uniqueKids: false }).length, 2);
  assert.equal(validateKeys({ PD_SEAL_KEYS: k, PD_INDEX_KEYS: `2:${newKey()},2:${newKey()}` }).indexKeys, 2);
  // 43 Zeichen, aber nicht die eindeutige Schreibweise von 32 Byte (letztes Zeichen mit gesetzten Füllbits)
  const raw = Buffer.alloc(32, 1).toString('base64url');
  const noncanonical = raw.slice(0, 42) + String.fromCharCode(raw.charCodeAt(42) + 1);
  assert.throws(() => parseKeyList('PD_INDEX_KEYS', noncanonical), /kein gültiger Schlüssel/);
});

test('Versiegeln: Hin und zurück, Format s1, Auffüllen, Kontext gebunden', async () => {
  const p = await createProtection(keys([`5:${newKey()}`]));
  const text = JSON.stringify({ v: 1, epk: 'x'.repeat(87), iv: 'y'.repeat(16), ct: 'Grüße 🙂' });
  const sealed = await p.seal(text, 'msg|box|1', 1024);
  assert.match(sealed, /^s1\.5\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
  // 1024 Byte Klartext + 16 Byte Tag → 1387 Zeichen base64url
  assert.equal(sealed.split('.')[3].length, Math.ceil(((1024 + 16) * 4) / 3));
  assert.equal(await p.unseal(sealed, 'msg|box|1'), text);
  assert.notEqual(await p.seal(text, 'msg|box|1', 1024), sealed, 'jedes Mal ein neuer IV');
  assert.equal(await p.unseal(await p.seal('', 'leer'), 'leer'), '');
  const long = 'z'.repeat(1500);
  assert.equal((await p.seal(long, 'a', 1024)).split('.')[3].length, Math.ceil(((2048 + 16) * 4) / 3));
  assert.equal(await p.unseal(await p.seal(long, 'a', 1024), 'a'), long);
  // falscher Kontext, verändert, falsches Format → ProtectionError
  await assert.rejects(() => p.unseal(sealed, 'msg|box|2'), ProtectionError);
  const parts = sealed.split('.');
  const flipped = parts[3][5] === 'A' ? 'B' : 'A';
  await assert.rejects(() => p.unseal([...parts.slice(0, 3), parts[3].slice(0, 5) + flipped + parts[3].slice(6)].join('.'), 'msg|box|1'), ProtectionError);
  await assert.rejects(() => p.unseal(text, 'msg|box|1'), /Format/);
  await assert.rejects(() => p.unseal(sealed.replace(/^s1\.5\./, 's1.6.'), 'msg|box|1'), /Kennung 6/);
});

test('Versiegeln: falscher Schlüssel öffnet nicht; nach dem Anhängen eines Schlüssels öffnen beide, versiegelt wird mit dem letzten', async () => {
  const k1 = newKey();
  const a = await createProtection(keys([`1:${k1}`]));
  const other = await createProtection(keys([`1:${newKey()}`]));
  const sealed = await a.seal('geheim', 'c');
  await assert.rejects(() => other.unseal(sealed, 'c'), /lässt sich nicht öffnen/);
  const rotated = await createProtection(keys([`1:${k1}`, `2:${newKey()}`]));
  assert.equal(rotated.sealKid, 2);
  assert.equal(await rotated.unseal(sealed, 'c'), 'geheim');
  const fresh = await rotated.seal('neu', 'c');
  assert.match(fresh, /^s1\.2\./);
  await assert.rejects(() => a.unseal(fresh, 'c'), /Kennung 2/);
});

test('Index: verketteter HMAC über alle Index-Schlüssel, je Label verschieden', async () => {
  const [i1, i2] = [newKey(), newKey()];
  const one = await createProtection(keys(undefined, [i1]));
  const two = await createProtection(keys(undefined, [i1, i2]));
  const hmac = (k, x) => createHmac('sha256', Buffer.from(k, 'base64url')).update(x).digest('base64url');
  assert.equal(one.depth, 1);
  assert.equal(two.depth, 2);
  assert.equal(await one.idx('msgbox', 'B'.repeat(32)), hmac(i1, `msgbox|${'B'.repeat(32)}`));
  assert.equal(await two.idx('msgbox', 'B'.repeat(32)), hmac(i2, hmac(i1, `msgbox|${'B'.repeat(32)}`)));
  // Ein Schlüssel mehr = einmal HMAC über den gespeicherten Wert (so funktioniert „neu-indizieren“)
  assert.equal(await two.idx('x', 'y'), hmac(i2, await one.idx('x', 'y')));
  assert.notEqual(await one.idx('msgbox', 'v'), await one.idx('dirbox', 'v'), 'Briefkasten und Verzeichnis nicht verknüpfbar');
  assert.match(await one.idx('who', 'w'), /^[A-Za-z0-9_-]{43}$/);
});

test('IP-Pseudonym: stabil am selben Tag, neu am nächsten Tag und je Prozess', async () => {
  let t = Date.UTC(2026, 11, 19, 10);
  const p = await createProtection(keys(), { now: () => t });
  const a = await p.ipKey('198.51.100.7');
  assert.match(a, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(await p.ipKey('198.51.100.7'), a);
  assert.notEqual(await p.ipKey('198.51.100.8'), a);
  t += 15 * 3600e3; // nächster UTC-Tag (01:00)
  assert.notEqual(await p.ipKey('198.51.100.7'), a);
  const q = await createProtection(keys(), { now: () => Date.UTC(2026, 11, 19, 10) });
  assert.notEqual(await q.ipKey('198.51.100.7'), a, 'neuer Prozess, neuer Tagesschlüssel');
});

/* Datenbank mit den Tabellen des Workers und je einer versiegelten Zeile */
async function filledDb(p) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE messages (id TEXT PRIMARY KEY, box_id TEXT NOT NULL, created_at INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE TABLE directory (dir_id TEXT PRIMARY KEY, box_id TEXT NOT NULL, updated_at INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE TABLE backups (id TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, auth_hash TEXT NOT NULL, admin_hash TEXT NOT NULL, devices TEXT NOT NULL, iv TEXT NOT NULL, z INTEGER NOT NULL, chunks INTEGER NOT NULL, size INTEGER NOT NULL, writer TEXT NOT NULL);
    CREATE TABLE backup_chunks (backup_id TEXT NOT NULL, idx INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (backup_id, idx));
    CREATE TABLE cloud_limits (key TEXT PRIMARY KEY, win INTEGER NOT NULL, n INTEGER NOT NULL);`);
  const box = await p.idx('msgbox', 'B'.repeat(32));
  for (const id of ['m1', 'm2']) db.prepare('INSERT INTO messages VALUES (?, ?, 1, ?)').run(id, box, await p.seal('{"v":1}', `msg|${box}|${id}`, 1024));
  const dir = await p.idx('dir', 'D'.repeat(32));
  db.prepare('INSERT INTO directory VALUES (?, ?, 1, ?)').run(dir, await p.idx('dirbox', 'B'.repeat(32)), await p.seal('{"iv":"x"}', `dir|${dir}`, 512));
  const id = await p.idx('cloud', 'c');
  db.prepare("INSERT INTO backups VALUES (?, 1, 1, 1, 'a', 'b', ?, 'iv', 0, 2, 10, 'w1')").run(id, await p.seal('["d"]', `dev|${id}`));
  for (const i of [0, 1]) db.prepare('INSERT INTO backup_chunks VALUES (?, ?, ?)').run(id, i, await p.seal(`teil${i}`, `chunk|${id}|${i}|w1`));
  return { db, box, dir, id };
}

test('Kennung: leere Datenbank bekommt sie; danach prüft sie Tiefe, Index- und Versiegelungs-Schlüssel', async () => {
  const k = keys();
  const p = await createProtection(k);
  const db = new DatabaseSync(':memory:');
  assert.deepEqual(await p.check(db), { created: true });
  const row = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'protection'").get().value);
  assert.equal(row.v, 1);
  assert.equal(row.depth, 1);
  assert.match(row.seal, /^s1\.1\./);
  assert.deepEqual(await (await createProtection(k)).check(db), { created: false });
  // falscher Index-Schlüssel, ein Index-Schlüssel mehr, falscher Versiegelungs-Schlüssel
  await assert.rejects(async () => (await createProtection({ ...k, PD_INDEX_KEYS: newKey() })).check(db), /Index-Schlüssel .*passen nicht/);
  await assert.rejects(async () => (await createProtection({ ...k, PD_INDEX_KEYS: `${k.PD_INDEX_KEYS},${newKey()}` })).check(db), /erwartet 1 Index-Schlüssel, eingestellt sind 2/);
  await assert.rejects(async () => (await createProtection({ ...k, PD_SEAL_KEYS: `1:${newKey()}` })).check(db), /Versiegelungs-Schlüssel .*passen nicht/);
  // Kennung beschädigt
  db.prepare("UPDATE meta SET value = '{' WHERE key = 'protection'").run();
  await assert.rejects(() => p.check(db), /unlesbar/);
});

test('Kennung: fehlt sie bei vorhandenen Daten, startet der Dienst nicht', async () => {
  const p = await createProtection(keys());
  const { db } = await filledDb(p);
  await assert.rejects(() => p.check(db), (err) => err instanceof ProtectionError && /fehlt.*messages, directory, backups, backup_chunks/.test(err.message));
  const db2 = new DatabaseSync(':memory:');
  db2.exec('CREATE TABLE cloud_limits (key TEXT PRIMARY KEY, win INTEGER NOT NULL, n INTEGER NOT NULL)');
  db2.prepare("INSERT INTO cloud_limits VALUES ('c|x', 1, 1)").run();
  await assert.rejects(() => p.check(db2), /cloud_limits/);
});

test('Prüfung aller Zeilen: alles lesbar → Zahlen; eine beschädigte Zeile, falscher Kontext oder ein verwaistes Stück → ProtectionError', async () => {
  const p = await createProtection(keys());
  const { db, box, id } = await filledDb(p);
  assert.deepEqual(await p.scan(db), { messages: 2, directory: 1, backups: 1, chunks: 2 });
  assert.deepEqual(await p.scan(new DatabaseSync(':memory:')), { messages: 0, directory: 0, backups: 0, chunks: 0 }, 'ohne Tabellen');

  // ein Zeichen einer Rückmeldung verändert
  const body = db.prepare("SELECT body FROM messages WHERE id = 'm1'").get().body;
  const c = body.at(-3) === 'A' ? 'B' : 'A';
  db.prepare("UPDATE messages SET body = ? WHERE id = 'm1'").run(body.slice(0, -3) + c + body.slice(-2));
  await assert.rejects(
    () => p.scan(db),
    (err) => err instanceof ProtectionError && /messages 1\./.test(err.message) && err.details.failed.messages === 1 && err.details.counts.messages === 1,
  );
  db.prepare("UPDATE messages SET body = ? WHERE id = 'm1'").run(body);

  // ein Wert in eine andere Zeile kopiert (Kontext passt nicht)
  db.prepare("UPDATE messages SET body = (SELECT body FROM messages WHERE id = 'm1') WHERE id = 'm2'").run();
  await assert.rejects(() => p.scan(db), /messages 1/);
  db.prepare("UPDATE messages SET body = ? WHERE id = 'm2'").run(await p.seal('{"v":1}', `msg|${box}|m2`, 1024));

  // ein Stück eines anderen Schreibvorgangs bzw. ohne Sicherung
  db.prepare("UPDATE backups SET writer = 'w2' WHERE id = ?").run(id);
  await assert.rejects(() => p.scan(db), /chunks 2/);
  db.prepare("UPDATE backups SET writer = 'w1' WHERE id = ?").run(id);
  db.prepare('INSERT INTO backup_chunks VALUES (?, 0, ?)').run('verwaist', await p.seal('x', 'chunk|verwaist|0|w1'));
  await assert.rejects(() => p.scan(db), /chunks 1/);
  db.prepare("DELETE FROM backup_chunks WHERE backup_id = 'verwaist'").run();
  assert.equal((await p.scan(db)).chunks, 2);

  // mit anderem Versiegelungs-Schlüssel öffnet nichts
  await assert.rejects(async () => (await createProtection(keys())).scan(db), /messages 2, directory 1, backups 1, chunks 2/);
});
