// protection.mjs – Schutz der gespeicherten Daten auf dem eigenen Server (docs/SERVER.md, Abschnitt „Verschlüsselung“).
//
// Die Laufzeit (runtime.mjs) gibt das Ergebnis von createProtection() dem Worker als env.PROTECTION mit. Der Worker
// (worker/briefkasten.js) speichert dann
//   - jede Kennung (Briefkasten, Verzeichniseintrag, Sicherung, Prüfwerte der Tokens, Lehrkraft in Zählern) nur als
//     verketteten HMAC: idx(label, v) – x = label|v, dann x = base64url(HMAC-SHA256(k, x)) für jeden Index-Schlüssel k
//     (PD_INDEX_KEYS, in dieser Reihenfolge). Ohne die Schlüssel lässt sich aus der Datenbank keine Kennung zurückrechnen;
//   - jeden gespeicherten Geheimtext noch einmal versiegelt: AES-256-GCM mit dem letzten Schlüssel aus PD_SEAL_KEYS,
//     Format s1.<Kennung>.<iv>.<Geheimtext‖Tag> (base64url), zusätzlich authentifiziert mit „ParentsDay-Seal-v1|<Kontext>“.
//     Der Kontext nennt Tabelle und Zeile (z. B. msg|<Briefkasten>|<id>) – ein Wert lässt sich so nicht in eine andere
//     Zeile kopieren. Aufgefüllt wird mit Leerzeichen (die Größe einer Rückmeldung verrät dann weniger); unseal entfernt sie.
// Schlüssel: PD_SEAL_KEYS und PD_INDEX_KEYS, je „[Kennung:]Schlüssel{,[Kennung:]Schlüssel}“, Schlüssel = 32 zufällige Byte in
// base64url (43 Zeichen), Kennung 1–9999 (ohne Angabe: die Stelle in der Liste). Bei PD_SEAL_KEYS versiegelt der letzte,
// alle öffnen; bei PD_INDEX_KEYS zählt nur die Reihenfolge (die Kennung wird nicht gebraucht).
// IP-Pseudonyme (ipKey): HMAC mit einem Zufallsschlüssel, der nur im Arbeitsspeicher liegt – neu je Prozess und UTC-Tag.
//
// Beim Start (fail closed, runtime.mjs): check() prüft die Kennung in meta „protection“ ({v:1, depth, probe, seal}) – eine
// leere Datenbank bekommt sie; scan() öffnet jeden versiegelten Wert jeder Zeile. Passt etwas nicht, wirft beides einen
// ProtectionError, und der Prozess endet mit Code 3: Mit falschen Index-Schlüsseln liefen Abfragen sonst still ins Leere.
// Meldungen nennen nie einen Schlüssel oder gespeicherten Wert, nur Namen und Zahlen.
import { createCipheriv, createDecipheriv, createHmac, createSecretKey, randomBytes } from 'node:crypto';

export const SEAL_VERSION = 's1';
const AAD_PREFIX = 'ParentsDay-Seal-v1|';
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const ENTRY_RE = /^(?:([0-9]{1,4}):)?([A-Za-z0-9_-]+)$/;
const SEALED_RE = /^s1\.([1-9][0-9]{0,3})\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22,})$/;
const TAG_BYTES = 16;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Zeile in der Tabelle meta mit der Kennung des Schutzes */
export const CANARY_KEY = 'protection';
const PROBE_TEXT = 'ParentsDay-Schutzprobe-v1';
/** Tabellen mit Nutzdaten – liegt darin etwas, muss es die Kennung schon geben */
const DATA_TABLES = ['messages', 'directory', 'backups', 'backup_chunks', 'cloud_limits'];
const META_DDL = 'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, day INTEGER NOT NULL)';

/** Fehler des Schutzes (Schlüssel fehlen oder passen nicht, ein Wert lässt sich nicht öffnen) → Exit-Code 3 */
export class ProtectionError extends Error {
  constructor(message, details = undefined) {
    super(message);
    this.name = 'ProtectionError';
    if (details) this.details = details;
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
const b64u = (bytes) => Buffer.from(bytes).toString('base64url');

/** Neuer Schlüssel (32 zufällige Byte, base64url) – für die Einrichtung, die Entwicklung und Tests. */
export function newKey() {
  return b64u(randomBytes(32));
}

/**
 * Liest eine Schlüsselliste „[Kennung:]Schlüssel{,[Kennung:]Schlüssel}“ → [{kid, raw: Buffer}].
 * uniqueKids: Kennungen müssen eindeutig sein (PD_SEAL_KEYS; bei PD_INDEX_KEYS zählt nur die Reihenfolge).
 * Wirft ProtectionError mit dem Namen der Einstellung und der Nummer des Eintrags – nie mit dem Wert.
 */
export function parseKeyList(name, text, { uniqueKids = true } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new ProtectionError(`${name} fehlt.`);
  const out = [];
  const kids = new Set();
  const seen = new Set();
  raw.split(',').forEach((part, i) => {
    const n = i + 1;
    const m = ENTRY_RE.exec(part.trim());
    if (!m) throw new ProtectionError(`${name}: Eintrag ${n} hat nicht die Form [Kennung:]Schlüssel.`);
    const key = m[2];
    const bytes = KEY_RE.test(key) ? Buffer.from(key, 'base64url') : null;
    // genau 32 Byte und die eindeutige Schreibweise (sonst bedeuteten zwei Texte denselben Schlüssel)
    if (!bytes || bytes.length !== 32 || b64u(bytes) !== key) throw new ProtectionError(`${name}: Eintrag ${n} ist kein gültiger Schlüssel (32 zufällige Byte, base64url, 43 Zeichen).`);
    if (m[1] !== undefined && (!/^[1-9][0-9]{0,3}$/.test(m[1]) || Number(m[1]) > 9999)) throw new ProtectionError(`${name}: Eintrag ${n} hat eine ungültige Kennung (erlaubt 1–9999).`);
    const kid = m[1] !== undefined ? Number(m[1]) : n;
    if (uniqueKids && kids.has(kid)) throw new ProtectionError(`${name}: Die Kennung ${kid} kommt doppelt vor.`);
    if (seen.has(key)) throw new ProtectionError(`${name}: Eintrag ${n} wiederholt einen Schlüssel.`);
    kids.add(kid);
    seen.add(key);
    out.push({ kid, raw: bytes });
  });
  return out;
}

/** Prüft beide Schlüssellisten (ohne sie zu behalten) – für settings.mjs. → {sealKeys, indexKeys} (Anzahl) */
export function validateKeys(env) {
  const seal = parseKeyList('PD_SEAL_KEYS', env.PD_SEAL_KEYS);
  const index = parseKeyList('PD_INDEX_KEYS', env.PD_INDEX_KEYS, { uniqueKids: false });
  for (const k of [...seal, ...index]) k.raw.fill(0);
  return { sealKeys: seal.length, indexKeys: index.length };
}

/** Vergleich in konstanter Zeit */
function sameText(a, b) {
  const x = String(a);
  const y = String(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  return diff === 0;
}

/** Leerzeichen am Ende entfernen (Auffüllung). Versiegelt werden nur JSON und base64url – beides endet nie mit einem Leerzeichen. */
function withoutPadding(text) {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 32) end--;
  return end === text.length ? text : text.slice(0, end);
}

function existingTables(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
}

/**
 * Erzeugt den Schutz aus PD_SEAL_KEYS und PD_INDEX_KEYS (env). → {depth, sealKid, sealKids, idx, rehash, seal, unseal, ipKey,
 * canary, check, scan}. Alle Funktionen sind async (wie im Worker vorgesehen); now (nur Tests) ist die Uhr für den Tageswechsel von ipKey.
 * indexDepth (nur server/tool.mjs, neu-indizieren): nur die ersten indexDepth Index-Schlüssel – so, wie die Datenbank vor dem
 * Anhängen eines neuen Schlüssels gerechnet wurde.
 */
export async function createProtection(env, { now = () => Date.now(), indexDepth = null } = {}) {
  const sealList = parseKeyList('PD_SEAL_KEYS', env.PD_SEAL_KEYS);
  const allIndex = parseKeyList('PD_INDEX_KEYS', env.PD_INDEX_KEYS, { uniqueKids: false });
  if (indexDepth !== null && (!Number.isInteger(indexDepth) || indexDepth < 1 || indexDepth > allIndex.length)) {
    for (const k of [...sealList, ...allIndex]) k.raw.fill(0);
    throw new ProtectionError(`Die Datenbank erwartet ${Number(indexDepth) || 0} Index-Schlüssel, eingestellt sind ${allIndex.length} (PD_INDEX_KEYS).`);
  }
  const indexList = indexDepth === null ? allIndex : allIndex.slice(0, indexDepth);
  for (const k of allIndex.slice(indexList.length)) k.raw.fill(0);
  // Schlüssel als KeyObject (liegen außerhalb des JavaScript-Speichers); die gelesenen Bytes werden überschrieben
  const sealKeys = new Map(sealList.map((k) => [k.kid, createSecretKey(k.raw)]));
  const indexKeys = indexList.map((k) => createSecretKey(k.raw));
  for (const k of [...sealList, ...indexList]) k.raw.fill(0);
  const sealKid = sealList[sealList.length - 1].kid;
  const depth = indexKeys.length;

  /** Kennung → verketteter HMAC (43 Zeichen base64url) */
  async function idx(label, value) {
    let x = `${label}|${value}`;
    for (const key of indexKeys) x = createHmac('sha256', key).update(x, 'utf8').digest('base64url');
    return x;
  }

  /**
   * Gespeicherte Kennung, gerechnet mit den ersten fromDepth Index-Schlüsseln → dieselbe Kennung mit allen (die Kette weiterrechnen:
   * idx mit k1…kn = HMAC(kn, idx mit k1…kn-1)). Für neu-indizieren nach dem Anhängen eines Index-Schlüssels (server/tool.mjs).
   */
  async function rehash(stored, fromDepth) {
    if (!Number.isInteger(fromDepth) || fromDepth < 1 || fromDepth > depth) throw new ProtectionError('Ungültige Tiefe für neu-indizieren.');
    let x = String(stored);
    for (const key of indexKeys.slice(fromDepth)) x = createHmac('sha256', key).update(x, 'utf8').digest('base64url');
    return x;
  }

  /** Text versiegeln. pad > 0: mit Leerzeichen auf ein Vielfaches von pad Byte auffüllen. */
  async function seal(text, context, pad = 0) {
    let bytes = Buffer.from(String(text), 'utf8');
    if (pad > 0) {
      const size = Math.max(pad, Math.ceil(bytes.length / pad) * pad);
      if (size > bytes.length) bytes = Buffer.concat([bytes, Buffer.alloc(size - bytes.length, 0x20)]);
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', sealKeys.get(sealKid), iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(AAD_PREFIX + context, 'utf8'));
    const ct = Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
    return `${SEAL_VERSION}.${sealKid}.${b64u(iv)}.${b64u(ct)}`;
  }

  /** Versiegelten Wert öffnen; falscher Schlüssel, falscher Kontext oder verändert → ProtectionError */
  async function unseal(sealed, context) {
    const m = SEALED_RE.exec(typeof sealed === 'string' ? sealed : '');
    if (!m) throw new ProtectionError('Ein gespeicherter Wert hat nicht das Format s1.');
    const key = sealKeys.get(Number(m[1]));
    if (!key) throw new ProtectionError(`Für einen gespeicherten Wert fehlt der Schlüssel mit der Kennung ${m[1]}.`);
    const data = Buffer.from(m[3], 'base64url');
    if (data.length < TAG_BYTES) throw new ProtectionError('Ein gespeicherter Wert ist zu kurz.');
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(m[2], 'base64url'), { authTagLength: TAG_BYTES });
      decipher.setAAD(Buffer.from(AAD_PREFIX + context, 'utf8'));
      decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
      const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - TAG_BYTES)), decipher.final()]);
      return withoutPadding(utf8.decode(plain));
    } catch {
      throw new ProtectionError('Ein gespeicherter Wert lässt sich nicht öffnen.');
    }
  }

  // IP-Pseudonym: Tagesschlüssel nur im Arbeitsspeicher, neu je Prozess und UTC-Tag
  let dayKey = null;
  /** Netz (IPv4-Adresse bzw. IPv6-Präfix) → Pseudonym (22 Zeichen) */
  async function ipKey(network) {
    const day = Math.floor(now() / DAY_MS);
    if (!dayKey || dayKey.day !== day) dayKey = { day, key: createSecretKey(randomBytes(32)) };
    return createHmac('sha256', dayKey.key).update(String(network), 'utf8').digest('base64url').slice(0, 22);
  }

  const probe = () => idx('probe', PROBE_TEXT);
  /** Inhalt der Kennung (meta „protection“) für diese Schlüssel – neu versiegelt */
  const canary = async () => JSON.stringify({ v: 1, depth, probe: await probe(), seal: await seal(PROBE_TEXT, 'canary') });

  /**
   * Kennung des Schutzes prüfen (db: DatabaseSync aus node:sqlite). Eine leere Datenbank bekommt sie (→ {created:true}).
   * Wirft ProtectionError, wenn sie fehlt, obwohl Daten da sind, oder wenn Tiefe, Probe oder versiegelter Wert nicht passen.
   */
  async function check(db) {
    db.exec(META_DDL);
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(CANARY_KEY);
    if (!row) {
      const tables = existingTables(db);
      const filled = DATA_TABLES.filter((t) => tables.has(t) && db.prepare(`SELECT 1 AS x FROM ${t} LIMIT 1`).get());
      if (filled.length) throw new ProtectionError(`Die Kennung des Schutzes (meta „${CANARY_KEY}“) fehlt, die Datenbank enthält aber Daten (${filled.join(', ')}).`);
      db.prepare('INSERT INTO meta (key, value, day) VALUES (?, ?, 0)').run(CANARY_KEY, await canary());
      return { created: true };
    }
    let stored = null;
    try {
      stored = JSON.parse(row.value);
    } catch {
      stored = null;
    }
    if (!stored || stored.v !== 1 || typeof stored.probe !== 'string' || typeof stored.seal !== 'string') {
      throw new ProtectionError(`Die Kennung des Schutzes (meta „${CANARY_KEY}“) ist unlesbar oder hat eine unbekannte Fassung.`);
    }
    if (stored.depth !== depth) {
      throw new ProtectionError(`Die Datenbank erwartet ${Number(stored.depth) || 0} Index-Schlüssel, eingestellt sind ${depth} (PD_INDEX_KEYS).`);
    }
    if (!sameText(stored.probe, await probe())) throw new ProtectionError('Die Index-Schlüssel (PD_INDEX_KEYS) passen nicht zu dieser Datenbank.');
    let opened = null;
    try {
      opened = await unseal(stored.seal, 'canary');
    } catch {
      opened = null;
    }
    if (opened !== PROBE_TEXT) throw new ProtectionError('Die Versiegelungs-Schlüssel (PD_SEAL_KEYS) passen nicht zu dieser Datenbank.');
    return { created: false };
  }

  /**
   * Öffnet jeden versiegelten Wert jeder Zeile mit seinem Kontext (Zeile für Zeile über iterate()).
   * → {messages, directory, backups, chunks} (Anzahl geöffneter Werte); scheitert auch nur einer: ProtectionError mit den Zahlen.
   */
  async function scan(db) {
    const tables = existingTables(db);
    const counts = { messages: 0, directory: 0, backups: 0, chunks: 0 };
    const failed = { messages: 0, directory: 0, backups: 0, chunks: 0 };
    const tryOpen = async (kind, value, context) => {
      try {
        await unseal(value, context);
        counts[kind]++;
      } catch {
        failed[kind]++;
      }
    };
    if (tables.has('messages')) {
      for (const r of db.prepare('SELECT id, box_id, body FROM messages').iterate()) await tryOpen('messages', r.body, `msg|${r.box_id}|${r.id}`);
    }
    if (tables.has('directory')) {
      for (const r of db.prepare('SELECT dir_id, body FROM directory').iterate()) await tryOpen('directory', r.body, `dir|${r.dir_id}`);
    }
    if (tables.has('backups')) {
      for (const r of db.prepare('SELECT id, devices FROM backups').iterate()) await tryOpen('backups', r.devices, `dev|${r.id}`);
    }
    if (tables.has('backup_chunks')) {
      // ein Stück ohne Sicherung (writer unbekannt) lässt sich nicht prüfen – es zählt als nicht zu öffnen
      const sql = tables.has('backups')
        ? 'SELECT c.backup_id, c.idx, c.data, b.writer FROM backup_chunks c LEFT JOIN backups b ON b.id = c.backup_id'
        : 'SELECT backup_id, idx, data, NULL AS writer FROM backup_chunks';
      for (const r of db.prepare(sql).iterate()) {
        if (r.writer === null || r.writer === undefined) failed.chunks++;
        else await tryOpen('chunks', r.data, `chunk|${r.backup_id}|${r.idx}|${r.writer}`);
      }
    }
    const bad = Object.entries(failed).filter(([, n]) => n > 0);
    if (bad.length) {
      throw new ProtectionError(`Gespeicherte Werte lassen sich nicht öffnen: ${bad.map(([t, n]) => `${t} ${n}`).join(', ')}.`, { failed, counts });
    }
    return counts;
  }

  return { depth, sealKid, sealKids: [...sealKeys.keys()], idx, rehash, seal, unseal, ipKey, canary, check, scan };
}
