// Datenbank der Node-Laufzeit (server/d1.mjs): Verhalten von Cloudflare D1, wie es worker/briefkasten.js nutzt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openD1 } from '../../server/d1.mjs';

function fresh() {
  const db = openD1(':memory:');
  db.db.exec('CREATE TABLE t (k TEXT PRIMARY KEY, n INTEGER NOT NULL)');
  return db;
}

test('D1: first, all, run mit meta.changes und RETURNING; Zeilen als einfache Objekte', async () => {
  const db = fresh();
  const ins = await db.prepare('INSERT INTO t (k, n) VALUES (?, ?)').bind('a', 1).run();
  assert.equal(ins.success, true);
  assert.equal(ins.meta.changes, 1);
  await db.prepare('INSERT INTO t (k, n) VALUES (?, ?)').bind('b', true).run();
  const row = await db.prepare('SELECT k, n FROM t WHERE k = ?').bind('b').first();
  assert.deepEqual(row, { k: 'b', n: 1 }, 'true → 1');
  assert.equal(Object.getPrototypeOf(row), Object.prototype);
  assert.equal(await db.prepare('SELECT n FROM t WHERE k = ?').bind('a').first('n'), 1);
  assert.equal(await db.prepare('SELECT n FROM t WHERE k = ?').bind('fehlt').first(), null);
  const up = await db.prepare('INSERT INTO t (k, n) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET n = t.n + excluded.n RETURNING n').bind('a', 5).first();
  assert.deepEqual(up, { n: 6 });
  const all = await db.prepare('SELECT k FROM t ORDER BY k').all();
  assert.deepEqual(all.results, [{ k: 'a' }, { k: 'b' }]);
  assert.equal((await db.prepare('UPDATE t SET n = 0').run()).meta.changes, 2);
  assert.equal((await db.prepare('UPDATE t SET n = 0 WHERE k = ?').bind(undefined).run()).meta.changes, 0, 'undefined → NULL');
  await assert.rejects(() => db.prepare('SELECT ?').bind({ x: 1 }).first(), /D1_TYPE_ERROR/);
});

test('D1: batch ist eine Transaktion – SELECT und RETURNING liefern results, ein Fehler nimmt alles zurück', async () => {
  const db = fresh();
  const out = await db.batch([
    db.prepare('INSERT INTO t (k, n) VALUES (?, 1)').bind('a'),
    db.prepare('INSERT INTO t (k, n) VALUES (?, 2) RETURNING n').bind('b'),
    db.prepare('SELECT COUNT(*) AS c FROM t'),
    db.prepare('DELETE FROM t WHERE k = ?').bind('zz'),
  ]);
  assert.deepEqual(
    out.map((r) => r.meta.changes),
    [1, 1, 0, 0],
  );
  assert.deepEqual(out[1].results, [{ n: 2 }]);
  assert.deepEqual(out[2].results, [{ c: 2 }], 'sieht die eigenen Änderungen');
  await assert.rejects(() => db.batch([db.prepare("UPDATE t SET n = 99 WHERE k = 'a'"), db.prepare("INSERT INTO t (k, n) VALUES ('a', 1)")]), /UNIQUE/);
  assert.equal(await db.prepare("SELECT n FROM t WHERE k = 'a'").first('n'), 1, 'zurückgenommen');
  assert.deepEqual(await db.batch([]), []);
  const other = fresh();
  await assert.rejects(() => db.batch([other.prepare('SELECT 1')]), /dieser Datenbank/);
  await assert.rejects(() => db.batch('SELECT 1'), /Liste/);
  // nach dem Fehler ist keine Transaktion mehr offen
  await db.batch([db.prepare("INSERT INTO t (k, n) VALUES ('c', 3)")]);
  assert.equal(db.db.isTransaction, false);
});

test('D1: batch läuft am Stück – keine andere Anfrage dazwischen', async () => {
  const db = fresh();
  await db.prepare("INSERT INTO t (k, n) VALUES ('z', 0)").run();
  const inc = () => db.batch([db.prepare("UPDATE t SET n = n + 1 WHERE k = 'z'"), db.prepare("SELECT n FROM t WHERE k = 'z'")]);
  const results = await Promise.all(Array.from({ length: 50 }, inc));
  assert.deepEqual(results.map((r) => r[1].results[0].n).sort((a, b) => a - b), Array.from({ length: 50 }, (_, i) => i + 1));
});

test('D1: Datei mit WAL, synchronous=FULL, secure_delete; Größe, Checkpoint, Schließen; Zähler der Anweisungen', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-d1-'));
  try {
    const counter = { n: 0 };
    const db = openD1(path.join(dir, 'db.sqlite'), { counter });
    assert.equal(db.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.db.prepare('PRAGMA synchronous').get().synchronous, 2);
    assert.equal(db.db.prepare('PRAGMA secure_delete').get().secure_delete, 1);
    assert.ok(db.db.prepare('PRAGMA busy_timeout').get().timeout >= 1000);
    db.db.exec('CREATE TABLE t (k TEXT)');
    await db.batch([db.prepare("INSERT INTO t VALUES ('a')"), db.prepare("INSERT INTO t VALUES ('b')")]);
    await db.prepare('SELECT * FROM t').all();
    assert.equal(counter.n, 3, 'jede Anweisung im Stapel einzeln');
    assert.ok(db.sizeBytes() >= 4096);
    db.checkpoint();
    assert.equal(fs.statSync(path.join(dir, 'db.sqlite-wal')).size, 0, 'WAL gekürzt');
    db.close();
    db.close();
    assert.equal(db.open, false);
    await assert.rejects(() => db.prepare('SELECT 1').first(), /geschlossen/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
