// d1.mjs – env.DB der Node-Laufzeit: node:sqlite mit dem Verhalten von Cloudflare D1, das worker/briefkasten.js benutzt.
// Dieselbe Umsetzung dient den Tests (tests/e2e/mailbox-server.mjs öffnet sie mit einer Datenbank im Arbeitsspeicher).
//
//   const db = openD1('/var/lib/parentsday/db.sqlite');                 // oder ':memory:'
//   await db.prepare('SELECT … WHERE id = ?').bind(id).first();          // Zeile | null; first('spalte') → Wert
//   await db.prepare('INSERT …').bind(…).run();                          // { success, results, meta: { changes } }
//   await db.batch([st1, st2]);                                            // EINE Transaktion: scheitert eine Anweisung, gilt keine
//
// Wie D1: Zeilen als einfache Objekte, meta.changes (auch im Stapel), RETURNING liefert results, undefined wird als NULL gebunden,
// true/false als 1/0. node:sqlite arbeitet synchron: Ein Stapel läuft am Stück (BEGIN IMMEDIATE … COMMIT), keine andere Anfrage
// kommt dazwischen – der Worker muss daher alles Versiegeln (await) erledigt haben, bevor er batch aufruft.
// Dateien: WAL, synchronous=FULL (eine bestätigte Transaktion übersteht einen Stromausfall), busy_timeout; immer secure_delete=ON
// (gelöschte Inhalte werden überschrieben).
import { DatabaseSync } from 'node:sqlite';

const INTERNAL = Symbol('statement');
const CACHE_MAX = 400; // vorbereitete Anweisungen je Datenbank (gleicher SQL-Text → dieselbe Anweisung)

/* Werte wie D1 binden: boolean → 0/1, undefined → NULL; Objekte lehnt D1 ab (node:sqlite läse sie als benannte Parameter) */
function value(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number' || typeof v === 'string' || typeof v === 'bigint') return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return v;
  throw new TypeError(`D1_TYPE_ERROR: Type '${typeof v}' not supported`); // nie den Wert: die Meldung kann im Protokoll landen
}
const plain = (row) => (row ? { ...row } : null); // node:sqlite liefert Objekte ohne Prototyp

/**
 * Öffnet eine Datenbank. path: Datei oder ':memory:'.
 * counter (nur Tests): { n } zählt jede ausgeführte Anweisung (im Stapel einzeln).
 * → { db (DatabaseSync), prepare, batch, sizeBytes, checkpoint, close }
 */
export function openD1(path, { busyMs = 5000, counter = null } = {}) {
  const db = new DatabaseSync(path);
  const file = path !== ':memory:' && path !== '';
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyMs))}`);
    if (file) {
      const jm = db.prepare('PRAGMA journal_mode = WAL').get();
      if (!jm || String(jm.journal_mode).toLowerCase() !== 'wal') throw new Error('Der WAL-Modus ließ sich nicht einschalten.');
      db.exec('PRAGMA synchronous = FULL');
    }
    db.exec('PRAGMA secure_delete = ON');
  } catch (err) {
    try {
      db.close();
    } catch {}
    throw err;
  }

  const cache = new Map();
  const prepared = (sql) => {
    let st = cache.get(sql);
    if (st) {
      cache.delete(sql);
      cache.set(sql, st);
      return st;
    }
    st = db.prepare(sql);
    cache.set(sql, st);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return st;
  };
  const qChanges = db.prepare('SELECT total_changes() AS n');
  const qPages = db.prepare('PRAGMA page_count');
  const pageSize = Number(db.prepare('PRAGMA page_size').get().page_size);
  let open = true;
  const ensureOpen = () => {
    if (!open) throw new Error('D1_ERROR: Die Datenbank ist geschlossen.');
  };
  const count = () => {
    if (counter) counter.n = (counter.n || 0) + 1;
  };

  /* eine Anweisung ausführen: alle Zeilen (auch RETURNING) und die Zahl der Änderungen */
  const all = (sql, args) => {
    ensureOpen();
    count();
    const st = prepared(sql);
    const before = Number(qChanges.get().n);
    const rows = st.all(...args.map(value));
    const changes = Number(qChanges.get().n) - before;
    return { success: true, results: rows.map(plain), meta: { changes, changed_db: changes > 0 } };
  };
  const first = (sql, args, column) => {
    ensureOpen();
    count();
    const row = plain(prepared(sql).get(...args.map(value)));
    if (column === undefined || column === null) return row;
    if (!row) return null;
    if (!Object.prototype.hasOwnProperty.call(row, column)) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`);
    return row[column];
  };

  const statement = (sql, args = []) => {
    const st = {
      bind: (...a) => statement(sql, a),
      first: async (column) => first(sql, args, column),
      all: async () => all(sql, args),
      run: async () => all(sql, args),
    };
    Object.defineProperty(st, INTERNAL, { value: { sql, args, db } });
    return st;
  };

  /* Stapel wie D1: eine Transaktion – scheitert eine Anweisung, wird alles zurückgenommen und der Fehler geworfen */
  const batch = async (list) => {
    if (!Array.isArray(list)) throw new TypeError('D1_ERROR: batch erwartet eine Liste von Anweisungen.');
    const plan = list.map((s) => (s && s[INTERNAL] && s[INTERNAL].db === db ? s[INTERNAL] : null));
    if (plan.some((p) => !p)) throw new TypeError('D1_ERROR: batch erwartet Anweisungen dieser Datenbank (prepare).');
    if (!plan.length) return [];
    ensureOpen();
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = plan.map((p) => all(p.sql, p.args));
      db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  };

  return {
    db,
    counter,
    prepare: (sql) => statement(String(sql)),
    batch,
    /** Größe der Datenbankdatei: Seitenzahl × Seitengröße (ohne WAL) */
    sizeBytes: () => {
      ensureOpen();
      return Number(qPages.get().page_count) * pageSize;
    },
    /** WAL in die Datenbank zurückschreiben und kürzen (nach dem Aufräumen und beim Beenden) */
    checkpoint: () => {
      if (open && file) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    },
    close: () => {
      if (!open) return;
      open = false;
      cache.clear();
      try {
        db.close();
      } catch {}
    },
    get open() {
      return open;
    },
  };
}
