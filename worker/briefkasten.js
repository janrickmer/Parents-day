// ParentsDay-Briefkasten (Cloudflare Worker + D1-Datenbank)
//
// Nimmt die Rückmeldungen der Eltern entgegen und gibt sie an die Lehrkraft heraus. Die Rückmeldungen
// werden schon im Browser der Eltern mit dem öffentlichen Schlüssel der Lehrkraft verschlüsselt
// (ECDH P-256 + AES-GCM). Dieser Dienst sieht nur unlesbare Daten – keine Namen, keine Zeiten.
//
// Einrichtung: siehe docs/BRIEFKASTEN.md. Benötigt wird die D1-Bindung `DB`.
// Optionale Variablen: ALLOWED_ORIGINS – erlaubte Web-Adressen, kommagetrennt
// (Standard: https://parentsday.janrickmer.de); POSTS_PER_MINUTE – Rückmeldungen je IP und Minute (Standard 30);
// IP_HASH_KEY (als Secret, nur bei Cloudflare) – Schlüssel für die pseudonymen Hashwerte der IP-Adressen (sonst ein
// täglicher Zufallswert in der Tabelle meta, Zeile „ip-salt“ – ebenfalls nur bei Cloudflare).
//
// Zwei Betriebsarten – dieselbe Datei:
//   Cloudflare (heute): Die Lehrkraft fügt diese Datei im Cloudflare-Dashboard ein (docs/BRIEFKASTEN.md). Es gibt kein
//     env.PROTECTION – alle Hilfen für den Schutz (ix, sealed, opened) geben den Wert unverändert zurück.
//   Eigener Server (env.RUNTIME === 'server', server/runtime.mjs, docs/SERVER.md): Die Node-Laufzeit gibt den Schutz als
//     env.PROTECTION mit (server/protection.mjs). Dann steht jede Kennung (Briefkasten, Verzeichniseintrag, Sicherung,
//     Prüfwerte der Tokens, who in den Zählern) nur als verketteter HMAC in der Datenbank, und jeder gespeicherte
//     Geheimtext ist zusätzlich mit AES-256-GCM versiegelt – gebunden an Tabelle und Zeile. Zum Zählen dient ein
//     IP-Pseudonym mit einem Tagesschlüssel, der nur im Arbeitsspeicher liegt (kein IP_HASH_KEY, kein „ip-salt“); Zähler
//     werden nach einem Tag gelöscht. Zusätzliche Grenzen: MAX_BOX_BYTES (Umfang je Briefkasten), POST_BYTES_PER_DAY
//     (Rückmeldungen und Verzeichniseinträge je Netz und Tag), SYNC_MAX_TOTAL_CHARS (alle Sicherungen zusammen).
//     Ohne env.PROTECTION antwortet der Dienst dort mit 503.
// Aufräumen: Ein täglicher Cron-Trigger (scheduled) löscht Rückmeldungen und Verzeichniseinträge, bevor sie
// 200 Tage alt sind. Ältere gibt der Dienst auch ohne Cron-Trigger nicht mehr heraus. Cloud-Sicherungen, die
// 400 Tage weder geändert noch abgerufen wurden, löscht er ebenfalls.
//
// Schnittstelle (alle Antworten JSON):
//   GET    /v1/health                         → { ok: true }
//   POST   /v1/boxes/<boxId>/messages          Rückmeldung einwerfen: { v:1, epk, iv, ct } → 201 { id }
//   GET    /v1/boxes/<boxId>/messages          Rückmeldungen abholen (Authorization: Bearer <secret>)
//   DELETE /v1/boxes/<boxId>/messages          Briefkasten leeren   (Authorization: Bearer <secret>)
//          ?before=<Zeitpunkt in ms>           nur Rückmeldungen, die davor eingegangen sind (→ { deleted })
//   PUT    /v1/directory/<dirId>               Eintrag für den Termin-Schlüssel ablegen (Bearer <secret>)
//   GET    /v1/directory/<dirId>               Eintrag lesen → { iv, ct }, ohne Eintrag { found: false }
// boxId = die ersten 32 Zeichen von base64url(SHA-256(secret)). Nur wer das Geheimnis kennt
// (die Lehrkraft), kann den Briefkasten lesen oder leeren.
//
// Cloud-Sicherung (kompletter Stand der Lehrkraft, im Browser mit ihrem Passwort verschlüsselt, js/core/cloud.js).
// Adresse (syncId), Schlüssel und Tokens entstehen im Browser aus Passwort, Name und Geburtsdatum – ohne das Passwort
// lässt sich eine Sicherung weder finden noch öffnen, überschreiben oder löschen. who ist ein Hashwert aus Name und
// Geburtsdatum; gespeichert wird eine Sicherung (Tabelle backups) unter SHA-256(who|syncId) – who selbst steht nur in den
// Schlüsseln der Zähler (Tabelle cloud_limits, siehe unten; auf dem eigenen Server auch dort nur als HMAC).
//   POST   /v1/sync/<syncId>/open          Sicherung auf einem Gerät öffnen: Bearer <token>, { who, device }
//                                          → { found:false } oder { found:true, version, updatedAt, iv, ct, z }
//                                          device: SHA-256 eines zufälligen Geräte-Geheimnisses – das Gerät darf
//                                          danach abgleichen
//   GET    /v1/sync/<syncId>[?since=<v>]   Stand abrufen (Bearer <token>, X-Who, X-Device: <Geräte-Geheimnis>)
//                                          mit since und unveränderter Version nur { …, unchanged:true }
//   PUT    /v1/sync/<syncId>               neu anlegen: { baseVersion:0, who, authHash, adminHash, device, iv, ct, z }
//                                          (Bearer <token>); ändern: { baseVersion, iv, ct, z } (Bearer <token>,
//                                          X-Who, X-Device) → { version, updatedAt }; 409, wenn es sie schon gibt
//                                          bzw. sie inzwischen geändert wurde
//   DELETE /v1/sync/<syncId>               löschen (Bearer <adminToken>, X-Who, X-Device)
// Versuche, eine Sicherung zu öffnen oder anzulegen, werden je Lehrkraft (who) gezählt: höchstens 10 je Stunde und
// Anschluss und 30 am Tag insgesamt – so lässt sich ein Passwort nicht durch Ausprobieren finden. Erfolgreiches
// Öffnen zählt nicht, Anlegen immer. Abgleichen von einem eingetragenen Gerät zählt nie. Abrufen, Speichern und
// Löschen antworten bei jedem Fehler gleich (403) – ohne Passwort ist nicht zu erkennen, ob es eine Sicherung gibt.
// Zum Zählen wird statt der IP-Adresse ein pseudonymer Hashwert gespeichert (HMAC mit IP_HASH_KEY bzw. täglich
// neuem Zufallswert), spätestens drei Tage nach dem letzten Versuch gelöscht (auf dem eigenen Server: HMAC mit einem
// Tagesschlüssel nur im Arbeitsspeicher, nach spätestens 26 Stunden gelöscht). Sicherungen, die nach dem Anlegen
// nie geändert oder abgerufen wurden, werden nach 30 Tagen gelöscht, alle anderen nach 400 Tagen ohne Änderung
// oder Abruf.
//
// Umzug auf den eigenen Server (nur Cloudflare; docs/SERVER.md, Abschnitt „Umzug“). Solange die Konstanten UMZUG_* leer
// sind (so ist es heute), gibt es die folgenden Wege nicht und der Dienst verhält sich genau wie bisher. Eingetragen werden
// die beiden öffentlichen Schlüssel des Servers erst kurz vor dem Umzug – samt UMZUG_BIS (Umzugstermin + 28 Tage); danach
// verschwinden die Wege von selbst. Mit eingetragenen Schlüsseln meldet /v1/health die Fassung 5 (sonst wie bisher 4) – daran
// ist zu erkennen, dass die richtige Datei eingefügt wurde. Jede Anfrage trägt eine Signatur des Servers (ECDSA P-256/SHA-256 über
// „METHODE\nPFAD\nQUERY\nZEIT\nbase64url(SHA-256(Anfragetext))“, Kopfzeilen X-Umzug-Zeit (ms) und X-Umzug-Signatur, ±5 Minuten).
// Sie wird geprüft, bevor die Datenbank berührt wird; scheitert sie, kommt dieselbe 404 wie bei einem unbekannten Weg.
//   GET  /v1/umzug/stand                       → Zahlen je Tabelle (Anzahl, jüngster Zeitstempel, Prüfsummen), eingefroren?,
//                                                Fingerabdrücke der Schlüssel – keine Inhalte
//   GET  /v1/umzug/seite?tabelle=&nach=        → Zeilen einer Tabelle nach rowid (höchstens 256 KB), verschlüsselt für den
//                                                Server (ECDH P-256 mit Einmal-Schlüssel + HKDF-SHA256 + AES-256-GCM)
//   POST /v1/umzug/einfrieren?bis=<ms|dauerhaft> → keine Änderungen mehr annehmen (bis zum Zeitpunkt bzw. dauerhaft);
//                                                leert die Zähler (cloud_limits) und löscht „ip-salt“
//   POST /v1/umzug/auftauen                    → wieder Änderungen annehmen
// Eingefroren antworten alle POST, PUT und DELETE unter boxes, directory und sync mit 503 { error:'umzug', retryAfter:600 };
// Lesen bleibt möglich. Der Cron-Trigger räumt weiter auf (die Löschfristen gelten auch dann). cloud_limits und meta werden
// nie herausgegeben.

const DEFAULT_ORIGINS = ['https://parentsday.janrickmer.de'];
const ID_RE = /^[A-Za-z0-9_-]{32}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const B64_RE = /^[A-Za-z0-9_-]+$/;
const MAX_MESSAGE_BYTES = 16 * 1024;
const MAX_DIRECTORY_BYTES = 4 * 1024;
const MAX_MESSAGES_PER_BOX = 3000;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_MS = 200 * DAY_MS; // Rückmeldungen und Verzeichniseinträge gelten 200 Tage
const POSTS_PER_MINUTE = 30; // je IP-Adresse und Worker-Instanz

// Cloud-Sicherung
const WHO_RE = /^[A-Za-z0-9_-]{22}$/;
const HOUR_MS = 60 * 60 * 1000;
const SYNC_CHUNK_CHARS = 90000; // je Datenbankzeile – bleibt unter der Grenze von 100 KB je SQL-Anweisung
const SYNC_MAX_CT_CHARS = 8 * SYNC_CHUNK_CHARS; // ≈ 540 KB verschlüsselt und komprimiert – reicht für sehr viele Klassen
const SYNC_MAX_BODY_BYTES = SYNC_MAX_CT_CHARS + 4096;
const SYNC_MAX_TOTAL_CHARS = 250 * 1000 * 1000; // alle Sicherungen zusammen (die Datenbank fasst im kostenlosen Tarif 500 MB)
const SYNC_MAX_DEVICES = 20; // eingetragene Geräte je Sicherung (die am längsten nicht geöffneten fallen heraus)
const OPEN_PER_HOUR_PER_IP = 10; // Fehlversuche je Lehrkraft, Stunde und Anschluss
const OPEN_PER_DAY = 30; // Fehlversuche je Lehrkraft und Tag insgesamt
const CREATES_PER_DAY_PER_IP = 20; // neue Sicherungen je Anschluss und Tag (Schulen teilen sich oft eine Adresse)
const CREATE_CHARS_PER_DAY_PER_IP = 5 * 1000 * 1000; // Umfang neuer Sicherungen je Anschluss und Tag
const SYNC_RETENTION_MS = 400 * DAY_MS; // ohne Änderung oder Abruf
const UNUSED_RETENTION_MS = 30 * DAY_MS; // nach dem Anlegen nie geändert oder abgerufen
const LIMIT_RETENTION_MS = 2 * DAY_MS;
const SYNC_WRITES_PER_MINUTE = 120; // je IP-Adresse und Worker-Instanz

// Nur auf dem eigenen Server (env.RUNTIME === 'server'; die Laufzeit gibt die Werte aus ihren Einstellungen mit)
const SERVER_LIMIT_RETENTION_MS = DAY_MS; // Zähler: mit stündlichem Aufräumen nach spätestens 26 Stunden gelöscht
const SERVER_MAX_BOX_BYTES = 8 * 1000 * 1000; // Umfang je Briefkasten (gespeichert, versiegelt)
const SERVER_POST_BYTES_PER_DAY = 5 * 1000 * 1000; // Rückmeldungen und Verzeichniseinträge je Netz und Tag

// Umzug auf den eigenen Server (nur Cloudflare, siehe oben). Öffentliche Schlüssel des Servers: P-256, unkomprimiert,
// base64url (87 Zeichen) – der erste prüft Signaturen, für den zweiten werden die Seiten verschlüsselt. UMZUG_BIS: erster Tag
// ohne Umzugswege (JJJJ-MM-TT, UTC). Leer = kein Umzug (heute). Nur aus dem Commit-Link einfügen, den Claude nennt.
const UMZUG_SIGNATUR_KEY = '';
const UMZUG_VERSCHLUESSELUNG_KEY = '';
const UMZUG_BIS = '';

const schemaReady = new WeakMap(); // je Datenbank-Bindung nur einmal Tabellen anlegen
const postLog = new Map();

// Schutz der gespeicherten Daten auf dem eigenen Server (server/protection.mjs). Bei Cloudflare gibt es kein
// env.PROTECTION – dann geben alle drei Hilfen den Wert unverändert zurück.
const PR = (env) => env.PROTECTION || null;
/** Kennung → wie sie gespeichert wird (eigener Server: verketteter HMAC) */
const ix = async (env, label, v) => (PR(env) ? PR(env).idx(label, v) : v);
/** Text → wie er gespeichert wird (eigener Server: versiegelt, gebunden an `aad`, auf ein Vielfaches von `pad` Byte aufgefüllt) */
const sealed = async (env, text, aad, pad = 0) => (PR(env) ? PR(env).seal(text, aad, pad) : text);
/** Gespeicherter Text → Klartext (eigener Server: öffnen; scheitert, wenn Schlüssel oder Zeile nicht passen) */
const opened = async (env, text, aad) => (PR(env) ? PR(env).unseal(text, aad) : text);
const onServer = (env) => env.RUNTIME === 'server';
const syncMaxTotalChars = (env) => (onServer(env) ? Number(env.SYNC_MAX_TOTAL_CHARS) || SYNC_MAX_TOTAL_CHARS : SYNC_MAX_TOTAL_CHARS);

function ensureSchema(db) {
  if (!schemaReady.has(db)) {
    const ready = db
      .batch([
        db.prepare('CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, box_id TEXT NOT NULL, created_at INTEGER NOT NULL, body TEXT NOT NULL)'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_messages_box ON messages (box_id, created_at)'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_messages_created ON messages (created_at)'),
        db.prepare('CREATE TABLE IF NOT EXISTS directory (dir_id TEXT PRIMARY KEY, box_id TEXT NOT NULL, updated_at INTEGER NOT NULL, body TEXT NOT NULL)'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_directory_updated ON directory (updated_at)'),
        db.prepare(
          'CREATE TABLE IF NOT EXISTS backups (id TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, auth_hash TEXT NOT NULL, admin_hash TEXT NOT NULL, devices TEXT NOT NULL, iv TEXT NOT NULL, z INTEGER NOT NULL, chunks INTEGER NOT NULL, size INTEGER NOT NULL, writer TEXT NOT NULL)',
        ),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_backups_seen ON backups (seen_at)'),
        db.prepare('CREATE TABLE IF NOT EXISTS backup_chunks (backup_id TEXT NOT NULL, idx INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (backup_id, idx))'),
        // Tabellen der Vorabfassungen der Cloud-Sicherung entfernen (anderes Format, nicht mehr lesbar)
        db.prepare('DROP TABLE IF EXISTS sync_chunks'),
        db.prepare('DROP TABLE IF EXISTS sync'),
        db.prepare('DROP TABLE IF EXISTS cloud_chunks'),
        db.prepare('DROP TABLE IF EXISTS cloud'),
        db.prepare('CREATE TABLE IF NOT EXISTS cloud_limits (key TEXT PRIMARY KEY, win INTEGER NOT NULL, n INTEGER NOT NULL)'),
        db.prepare('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, day INTEGER NOT NULL)'),
      ])
      .catch((err) => {
        schemaReady.delete(db);
        throw err;
      });
    schemaReady.set(db, ready);
  }
  return schemaReady.get(db);
}

function allowedOrigins(env) {
  const list = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? list : DEFAULT_ORIGINS;
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Device, X-Who',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (origin && allowedOrigins(env).includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function json(request, env, status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...corsHeaders(request, env) },
  });
}

async function sha256B64(text) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  let bin = '';
  for (const b of hash) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function boxIdFromSecret(secret) {
  return (await sha256B64(secret)).slice(0, 32);
}

/** Geheimnis bzw. Token aus „Authorization: Bearer …“ oder ''. */
function bearer(request) {
  const m = /^Bearer\s+(\S+)$/.exec(request.headers.get('Authorization') || '');
  return m && SECRET_RE.test(m[1]) ? m[1] : '';
}

/** Prüft „Authorization: Bearer <secret>“ gegen die Briefkasten-ID. */
async function authorized(request, boxId) {
  const secret = bearer(request);
  return Boolean(secret) && (await boxIdFromSecret(secret)) === boxId;
}

/** Vergleich in konstanter Zeit (verrät nicht, ab welchem Zeichen sich zwei Werte unterscheiden). */
function sameText(a, b) {
  const x = String(a);
  const y = String(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  return diff === 0;
}

/** Liest den Anfragetext mit Größenbegrenzung. Gibt null zurück, wenn er zu groß oder kein JSON ist. */
async function readJson(request, maxBytes) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > maxBytes) return null;
  const buf = await request.arrayBuffer();
  if (buf.byteLength > maxBytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(buf));
  } catch {
    return null;
  }
}

function isB64(value, minLen, maxLen) {
  return typeof value === 'string' && value.length >= minLen && value.length <= maxLen && B64_RE.test(value);
}

function tooManyRequests(request, log, limit) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unbekannt';
  const now = Date.now();
  const recent = (log.get(ip) || []).filter((t) => now - t < 60000);
  recent.push(now);
  log.set(ip, recent);
  if (log.size > 5000) log.clear();
  return recent.length > limit;
}

function tooManyPosts(request, env) {
  return tooManyRequests(request, postLog, Number(env.POSTS_PER_MINUTE) || POSTS_PER_MINUTE);
}

async function postMessage(request, env, db, boxId) {
  if (tooManyPosts(request, env)) return json(request, env, 429, { error: 'too-many-requests' });
  const body = await readJson(request, MAX_MESSAGE_BYTES);
  // epk: öffentlicher P-256-Schlüssel (65 Byte → 87 Zeichen), iv: 12 Byte → 16 Zeichen
  if (!body || body.v !== 1 || !isB64(body.epk, 87, 87) || !isB64(body.iv, 16, 16) || !isB64(body.ct, 24, MAX_MESSAGE_BYTES)) {
    return json(request, env, 400, { error: 'invalid-message' });
  }
  const box = await ix(env, 'msgbox', boxId);
  const text = JSON.stringify({ v: 1, epk: body.epk, iv: body.iv, ct: body.ct });
  if (onServer(env)) {
    // Eigener Server: auch der Umfang je Briefkasten ist begrenzt (Speicher beim Abholen) und der Umfang je Netz und Tag.
    const used = await db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(body)), 0) AS b FROM messages WHERE box_id = ?').bind(box).first();
    if (Number(used?.n) >= MAX_MESSAGES_PER_BOX || Number(used?.b) >= (Number(env.MAX_BOX_BYTES) || SERVER_MAX_BOX_BYTES)) {
      return json(request, env, 507, { error: 'mailbox-full' });
    }
    const budget = await reservePostBytes(request, env, db, text.length);
    if (budget.exceeded) return json(request, env, 429, budget.exceeded);
  } else {
    const count = await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE box_id = ?').bind(box).first();
    if (Number(count?.n) >= MAX_MESSAGES_PER_BOX) return json(request, env, 507, { error: 'mailbox-full' });
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  await db
    .prepare('INSERT INTO messages (id, box_id, created_at, body) VALUES (?, ?, ?, ?)')
    .bind(id, box, now, await sealed(env, text, `msg|${box}|${id}`, 1024))
    .run();
  // Gelegentlich aufräumen – für den Fall, dass kein Cron-Trigger eingerichtet ist
  if (Math.random() < 0.02) await removeExpired(env, db, now);
  return json(request, env, 201, { id, createdAt: now });
}

/**
 * Löscht Rückmeldungen und Verzeichniseinträge, die bald 200 Tage alt sind. Der Cron-Trigger läuft einmal
 * am Tag – mit einem Tag Vorlauf liegt so nichts länger als 200 Tage in der Datenbank.
 * Cloud-Sicherungen werden gelöscht, wenn sie 400 Tage weder geändert noch abgerufen wurden – oder schon nach
 * 30 Tagen, wenn sie nach dem Anlegen nie geändert oder abgerufen wurden (z. B. Müll von Fremden); Zähler, deren
 * Zeitraum älter als 2 Tage ist (eigener Server: 1 Tag – dort räumt die Laufzeit stündlich auf).
 */
async function removeExpired(env, db, now = Date.now()) {
  const limitRetention = onServer(env) ? SERVER_LIMIT_RETENTION_MS : LIMIT_RETENTION_MS;
  const limit = now - (RETENTION_MS - DAY_MS);
  const syncLimit = now - (SYNC_RETENTION_MS - DAY_MS);
  const [messages, directory, cloud] = await db.batch([
    db.prepare('DELETE FROM messages WHERE created_at < ?').bind(limit),
    db.prepare('DELETE FROM directory WHERE updated_at < ?').bind(limit),
    db.prepare('DELETE FROM backups WHERE seen_at < ? OR (version = 1 AND seen_at = updated_at AND seen_at < ?)').bind(syncLimit, now - UNUSED_RETENTION_MS),
    db.prepare('DELETE FROM backup_chunks WHERE backup_id NOT IN (SELECT id FROM backups)'),
    db.prepare('DELETE FROM cloud_limits WHERE win < ?').bind(now - limitRetention),
  ]);
  return { messages: Number(messages?.meta?.changes ?? 0), directory: Number(directory?.meta?.changes ?? 0), sync: Number(cloud?.meta?.changes ?? 0) };
}

async function listMessages(request, env, db, boxId) {
  if (!(await authorized(request, boxId))) return json(request, env, 403, { error: 'forbidden' });
  const box = await ix(env, 'msgbox', boxId);
  const { results } = await db
    .prepare('SELECT id, created_at, body FROM messages WHERE box_id = ? AND created_at >= ? ORDER BY created_at LIMIT ?')
    .bind(box, Date.now() - RETENTION_MS, MAX_MESSAGES_PER_BOX)
    .all();
  const messages = PR(env)
    ? await openMessages(env, box, results || [])
    : (results || []).map((row) => ({ id: row.id, createdAt: Number(row.created_at), ...JSON.parse(row.body) }));
  return json(request, env, 200, { messages });
}

/**
 * Eigener Server: Rückmeldungen öffnen. Eine Zeile, die sich nicht öffnen lässt, fällt heraus und wird gezählt – der Start
 * der Laufzeit prüft jede Zeile und startet mit einer solchen gar nicht erst (server/runtime.mjs).
 */
async function openMessages(env, box, rows) {
  const messages = [];
  let broken = 0;
  for (const row of rows) {
    let text;
    try {
      text = await opened(env, row.body, `msg|${box}|${row.id}`);
    } catch {
      broken++;
      continue;
    }
    messages.push({ id: row.id, createdAt: Number(row.created_at), ...JSON.parse(text) });
  }
  if (broken) console.error(`Rückmeldungen abholen: ${broken} Zeile(n) ließen sich nicht öffnen.`);
  return messages;
}

async function clearMessages(request, env, db, boxId) {
  if (!(await authorized(request, boxId))) return json(request, env, 403, { error: 'forbidden' });
  // ?before=<ms>: nur, was die Lehrkraft schon abgeholt hat – Rückmeldungen, die inzwischen eingegangen sind, bleiben.
  const before = new URL(request.url).searchParams.get('before');
  if (before !== null && !/^\d{1,15}$/.test(before)) return json(request, env, 400, { error: 'invalid-before' });
  const box = await ix(env, 'msgbox', boxId);
  const result =
    before === null
      ? await db.prepare('DELETE FROM messages WHERE box_id = ?').bind(box).run()
      : await db.prepare('DELETE FROM messages WHERE box_id = ? AND created_at < ?').bind(box, Number(before)).run();
  return json(request, env, 200, { deleted: Number(result?.meta?.changes ?? 0) });
}

async function putDirectory(request, env, db, dirId) {
  if (tooManyPosts(request, env)) return json(request, env, 429, { error: 'too-many-requests' });
  const body = await readJson(request, MAX_DIRECTORY_BYTES);
  if (!body || !ID_RE.test(String(body.box || '')) || !isB64(body.iv, 16, 16) || !isB64(body.ct, 24, MAX_DIRECTORY_BYTES)) {
    return json(request, env, 400, { error: 'invalid-entry' });
  }
  if (!(await authorized(request, body.box))) return json(request, env, 403, { error: 'forbidden' });
  // Eigener Server: eigenes Label für den Briefkasten – Verzeichnis und Rückmeldungen lassen sich nicht verknüpfen.
  const dir = await ix(env, 'dir', dirId);
  const owner = await ix(env, 'dirbox', body.box);
  const existing = await db.prepare('SELECT box_id, updated_at FROM directory WHERE dir_id = ?').bind(dir).first();
  // Ein Eintrag gehört dem Briefkasten, der ihn zuerst angelegt hat – bis er 200 Tage nicht mehr aktualisiert wurde.
  if (existing && existing.box_id !== owner && Number(existing.updated_at) >= Date.now() - RETENTION_MS) return json(request, env, 409, { error: 'taken' });
  const text = JSON.stringify({ iv: body.iv, ct: body.ct });
  if (onServer(env)) {
    const budget = await reservePostBytes(request, env, db, text.length);
    if (budget.exceeded) return json(request, env, 429, budget.exceeded);
  }
  await db
    .prepare('INSERT INTO directory (dir_id, box_id, updated_at, body) VALUES (?, ?, ?, ?) ON CONFLICT(dir_id) DO UPDATE SET box_id = excluded.box_id, updated_at = excluded.updated_at, body = excluded.body')
    .bind(dir, owner, Date.now(), await sealed(env, text, `dir|${dir}`, 512))
    .run();
  return json(request, env, existing ? 200 : 201, { ok: true });
}

async function getDirectory(request, env, db, dirId) {
  const dir = await ix(env, 'dir', dirId);
  const row = await db.prepare('SELECT body FROM directory WHERE dir_id = ? AND updated_at >= ?').bind(dir, Date.now() - RETENTION_MS).first();
  // Kein Eintrag ist bei Eltern mit Termin-Schlüssel normal (z. B. Brief ohne Briefkasten) – daher kein 404,
  // das der Browser als Fehler in der Konsole meldet.
  if (!row) return json(request, env, 200, { found: false });
  return json(request, env, 200, JSON.parse(await opened(env, row.body, `dir|${dir}`)));
}

// ---------- Cloud-Sicherung ----------

const syncWriteLog = new Map();

function tooManySyncWrites(request, env) {
  return tooManyRequests(request, syncWriteLog, Number(env.SYNC_WRITES_PER_MINUTE) || SYNC_WRITES_PER_MINUTE);
}

function randomB64(bytes) {
  let bin = '';
  for (const b of crypto.getRandomValues(new Uint8Array(bytes))) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Netz der IP-Adresse: IPv4 unverändert, IPv6 die ersten `groups` Gruppen (4 = /64 – ein Anschluss hat meist ein
 * ganzes /64-Netz; 3 = /48 – so viel bekommt ein Kunde höchstens).
 */
function network(ip, groups = 4) {
  if (!ip.includes(':')) return ip;
  const [head, tail = ''] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return full
    .slice(0, groups)
    .map((part) => part.replace(/^0+(?=.)/, ''))
    .join(':');
}

let ipSalt = null; // { day, value } – je Worker-Instanz zwischengespeichert
let ipHmac = null; // { secret, key }

async function dailySalt(db, day) {
  if (ipSalt?.day === day) return ipSalt.value;
  const read = () => db.prepare("SELECT value, day FROM meta WHERE key = 'ip-salt'").first();
  let row = await read();
  if (!row || Number(row.day) !== day) {
    await db
      .prepare("INSERT INTO meta (key, value, day) VALUES ('ip-salt', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, day = excluded.day WHERE meta.day <> excluded.day")
      .bind(randomB64(24), day)
      .run();
    row = await read();
  }
  ipSalt = { day, value: row.value };
  return row.value;
}

/**
 * Pseudonymer Hashwert der IP-Adresse (bzw. ihres Netzes) zum Zählen von Versuchen – er wechselt täglich.
 * Mit dem Secret IP_HASH_KEY: HMAC-SHA256 (der Schlüssel steht nicht in der Datenbank); sonst SHA-256 mit einem
 * täglich neuen Zufallswert aus der Tabelle meta. Beides nur bei Cloudflare – auf dem eigenen Server liefert
 * env.PROTECTION das Pseudonym.
 */
async function ipKey(request, env, db, { groups = 4 } = {}) {
  const day = Math.floor(Date.now() / DAY_MS);
  const net = network(request.headers.get('CF-Connecting-IP') || 'unbekannt', groups);
  // Eigener Server: HMAC mit einem Tagesschlüssel, der nur im Arbeitsspeicher liegt (kein IP_HASH_KEY, kein „ip-salt“)
  if (PR(env)) return PR(env).ipKey(net);
  if (env.IP_HASH_KEY) {
    if (ipHmac?.secret !== env.IP_HASH_KEY) {
      ipHmac = { secret: env.IP_HASH_KEY, key: await crypto.subtle.importKey('raw', new TextEncoder().encode(env.IP_HASH_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']) };
    }
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', ipHmac.key, new TextEncoder().encode(`${day}|${net}`)));
    let bin = '';
    for (const b of mac) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '').slice(0, 22);
  }
  return (await sha256B64(`${await dailySalt(db, day)}|${net}`)).slice(0, 22);
}

/** Erhöht einen Zähler atomar (UPSERT … RETURNING) um `amount` und liefert den neuen Stand. */
function countStatement(db, key, win, amount = 1) {
  return db
    .prepare(
      'INSERT INTO cloud_limits (key, win, n) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET n = CASE WHEN cloud_limits.win = excluded.win THEN cloud_limits.n + excluded.n ELSE excluded.n END, win = excluded.win RETURNING n',
    )
    .bind(key, win, amount);
}

function uncountStatement(db, key, win, amount = 1) {
  return db.prepare('UPDATE cloud_limits SET n = MAX(n - ?, 0) WHERE key = ? AND win = ?').bind(amount, key, win);
}

const secondsUntil = (ms) => Math.max(1, Math.ceil((ms - Date.now()) / 1000));

/**
 * Nur eigener Server: Umfang der Rückmeldungen und Verzeichniseinträge je Netz (IPv6: /48) und Tag. Der Zähler wird vor
 * der Prüfung erhöht; ein abgewiesener Umfang wird zurückgegeben.
 */
async function reservePostBytes(request, env, db, bytes) {
  const day = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  const key = `p|${await ipKey(request, env, db, { groups: 3 })}`;
  const [used] = await db.batch([countStatement(db, key, day, bytes)]);
  if (Number(used?.results?.[0]?.n ?? Infinity) > (Number(env.POST_BYTES_PER_DAY) || SERVER_POST_BYTES_PER_DAY)) {
    await db.batch([uncountStatement(db, key, day, bytes)]);
    return { exceeded: { error: 'too-many-requests', retryAfter: secondsUntil(day + DAY_MS) } };
  }
  return { exceeded: null };
}

/**
 * Reserviert einen Versuch, eine Sicherung zu öffnen oder anzulegen (je Lehrkraft, Stunde und Anschluss sowie je
 * Lehrkraft und Tag). Der Zähler wird VOR der Prüfung erhöht – auch viele gleichzeitige Anfragen kommen so nicht
 * über die Grenze. Abgewiesene Versuche werden zurückgegeben (ein einzelner Anschluss kann so nicht das
 * Tageskontingent aufbrauchen), ebenso erfolgreiches Öffnen (release).
 */
async function reserveAttempt(request, env, db, who) {
  const now = Date.now();
  const hour = Math.floor(now / HOUR_MS) * HOUR_MS;
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  const ip = await ipKey(request, env, db);
  const teacher = await ix(env, 'who', who);
  const limits = [
    { key: `o|${teacher}|${ip}`, win: hour, max: OPEN_PER_HOUR_PER_IP, until: hour + HOUR_MS },
    { key: `o|${teacher}`, win: day, max: OPEN_PER_DAY, until: day + DAY_MS },
  ];
  const results = await db.batch(limits.map((l) => countStatement(db, l.key, l.win)));
  const exceeded = limits.find((l, i) => Number(results[i]?.results?.[0]?.n ?? Infinity) > l.max);
  const release = () => db.batch(limits.map((l) => uncountStatement(db, l.key, l.win)));
  if (exceeded) await release();
  return { exceeded: exceeded ? { error: 'locked', retryAfter: secondsUntil(exceeded.until) } : null, release };
}

/** Schlüssel der Zeile: Die Sicherung gehört zur Lehrkraft (who) – mit einem anderen who ist sie nicht zu erreichen. */
async function cloudRowId(env, who, syncId) {
  return ix(env, 'cloud', await sha256B64(`cloud|${who}|${syncId}`));
}

function getCloudRow(db, id) {
  return db.prepare('SELECT version, updated_at, seen_at, auth_hash, admin_hash, devices, chunks FROM backups WHERE id = ?').bind(id).first();
}

function parseDevices(text) {
  try {
    const list = JSON.parse(text || '[]');
    return Array.isArray(list) ? list.filter((d) => typeof d === 'string') : [];
  } catch {
    return [];
  }
}

function validSyncData(body) {
  return Boolean(body) && isB64(body.iv, 16, 16) && isB64(body.ct, 24, SYNC_MAX_CT_CHARS) && (body.z === 0 || body.z === 1);
}

async function tokenMatchesHash(request, hash) {
  const token = bearer(request);
  return Boolean(token) && sameText(await sha256B64(token), hash);
}

/** Token gegen den gespeicherten Prüfwert (label 'auth' bzw. 'admin'; eigener Server: als HMAC gespeichert). */
async function tokenMatchesStored(request, env, label, stored) {
  const token = bearer(request);
  return Boolean(token) && sameText(await ix(env, label, await sha256B64(token)), stored);
}

/**
 * Prüft Lehrkraft (X-Who), Token (bzw. Admin-Token) und eingetragenes Gerät (X-Device). Gibt { id, row } zurück
 * oder null – dann antwortet der Dienst mit 403, gleich ob es die Sicherung gibt oder nicht.
 */
async function authorizedRow(request, env, db, syncId, { admin = false } = {}) {
  const who = request.headers.get('X-Who') || '';
  const device = request.headers.get('X-Device') || '';
  const token = bearer(request);
  const id = await cloudRowId(env, who, syncId);
  const [tokenHash, deviceHash, row] = await Promise.all([sha256B64(token), sha256B64(device), getCloudRow(db, id)]);
  if (!row || !WHO_RE.test(who) || !token || !SECRET_RE.test(device)) return null;
  if (!sameText(await ix(env, admin ? 'admin' : 'auth', tokenHash), admin ? row.admin_hash : row.auth_hash)) return null;
  let devices;
  try {
    devices = parseDevices(await opened(env, row.devices, `dev|${id}`));
  } catch {
    return null;
  }
  return devices.some((d) => sameText(d, deviceHash)) ? { id, row } : null;
}

/**
 * Anweisungen zum Speichern der verschlüsselten Daten in Stücken (je höchstens SYNC_CHUNK_CHARS Zeichen).
 * Sie wirken nur, wenn die Zeile in `cloud` noch von diesem Schreibvorgang (`writer`) stammt – kam ein anderer
 * Schreibvorgang dazwischen, bleibt dessen Stand vollständig erhalten. Eigener Server: Jedes Stück wird hier schon
 * versiegelt (gebunden an Zeile, Nummer und Schreibvorgang) – der Stapel selbst läuft dort am Stück (server/d1.mjs).
 */
async function chunkStatements(env, db, id, ct, writer) {
  const statements = [];
  let count = 0;
  for (let i = 0; i < ct.length; i += SYNC_CHUNK_CHARS, count++) {
    statements.push(
      db
        .prepare(
          'INSERT INTO backup_chunks (backup_id, idx, data) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM backups WHERE id = ? AND writer = ?) ON CONFLICT(backup_id, idx) DO UPDATE SET data = excluded.data',
        )
        .bind(id, count, await sealed(env, ct.slice(i, i + SYNC_CHUNK_CHARS), `chunk|${id}|${count}|${writer}`), id, writer),
    );
  }
  statements.push(db.prepare('DELETE FROM backup_chunks WHERE backup_id = ? AND idx >= ? AND EXISTS (SELECT 1 FROM backups WHERE id = ? AND writer = ?)').bind(id, count, id, writer));
  return { statements, count };
}

/** Zeile und Stücke in einem Zug lesen (gehören sicher zum selben Stand). */
async function readCloudData(env, db, id) {
  const [head, parts] = await db.batch([
    db.prepare('SELECT version, updated_at, iv, z, chunks, writer FROM backups WHERE id = ?').bind(id),
    db.prepare('SELECT idx, data FROM backup_chunks WHERE backup_id = ? ORDER BY idx').bind(id),
  ]);
  const current = head?.results?.[0];
  if (!current) return null;
  const chunks = (parts?.results || []).filter((c) => Number(c.idx) < Number(current.chunks));
  if (chunks.length !== Number(current.chunks)) throw new Error('Cloud-Sicherung unvollständig');
  const ct = PR(env)
    ? (await Promise.all(chunks.map((c) => opened(env, c.data, `chunk|${id}|${c.idx}|${current.writer}`)))).join('')
    : chunks.map((c) => c.data).join('');
  return {
    found: true,
    version: Number(current.version),
    updatedAt: Number(current.updated_at),
    iv: current.iv,
    z: Number(current.z),
    ct,
  };
}

/** Trägt ein Gerät ein (die zuletzt geöffneten bleiben). Bedingt geschrieben – gleichzeitiges Öffnen verliert kein Gerät. */
async function addDevice(env, db, id, deviceHash) {
  for (let i = 0; i < 5; i++) {
    const row = await db.prepare('SELECT devices FROM backups WHERE id = ?').bind(id).first();
    if (!row) return;
    const devices = [...parseDevices(await opened(env, row.devices, `dev|${id}`)).filter((d) => d !== deviceHash), deviceHash].slice(-SYNC_MAX_DEVICES);
    // bedingt auf den eben gelesenen (gespeicherten) Text – auf dem eigenen Server der versiegelte
    const res = await db
      .prepare('UPDATE backups SET devices = ?, seen_at = ? WHERE id = ? AND devices = ?')
      .bind(await sealed(env, JSON.stringify(devices), `dev|${id}`), Date.now(), id, row.devices)
      .run();
    if (Number(res?.meta?.changes)) return;
  }
}

/** Neues Gerät: Passwort prüfen (gezählt), Gerät eintragen und den Stand herausgeben. */
async function openSync(request, env, db, syncId) {
  if (tooManySyncWrites(request, env)) return json(request, env, 429, { error: 'too-many-requests' });
  const body = await readJson(request, 2048);
  if (!body || !WHO_RE.test(String(body.who || '')) || !SECRET_RE.test(String(body.device || ''))) return json(request, env, 400, { error: 'invalid-request' });
  const attempt = await reserveAttempt(request, env, db, body.who);
  if (attempt.exceeded) return json(request, env, 429, attempt.exceeded);
  const id = await cloudRowId(env, body.who, syncId);
  const row = await getCloudRow(db, id);
  if (!row || !(await tokenMatchesStored(request, env, 'auth', row.auth_hash))) return json(request, env, 200, { found: false });
  await attempt.release();
  await addDevice(env, db, id, body.device);
  return json(request, env, 200, (await readCloudData(env, db, id)) || { found: false });
}

async function getSync(request, env, db, syncId) {
  const auth = await authorizedRow(request, env, db, syncId);
  if (!auth) return json(request, env, 403, { error: 'forbidden' });
  const { id, row } = auth;
  const now = Date.now();
  // Abruf zählt als Nutzung (für das Aufräumen) – höchstens einmal am Tag geschrieben; der erste Abruf nach dem
  // Anlegen immer (sonst gälte die Sicherung als „nie genutzt“).
  // Eingefroren (Umzug): nichts schreiben – der Stand bei Cloudflare bleibt so, wie er herausgegeben wurde.
  if ((now - Number(row.seen_at) > DAY_MS || Number(row.seen_at) === Number(row.updated_at)) && !(await umzugEingefroren(env, db))) {
    await db.prepare('UPDATE backups SET seen_at = ? WHERE id = ?').bind(now === Number(row.updated_at) ? now + 1 : now, id).run();
  }
  const since = new URL(request.url).searchParams.get('since');
  if (since !== null && /^\d{1,15}$/.test(since) && Number(since) === Number(row.version)) {
    return json(request, env, 200, { found: true, version: Number(row.version), updatedAt: Number(row.updated_at), unchanged: true });
  }
  const data = await readCloudData(env, db, id);
  return json(request, env, data ? 200 : 403, data || { error: 'forbidden' });
}

async function createSync(request, env, db, syncId, body) {
  if (
    !WHO_RE.test(String(body.who || '')) ||
    !SECRET_RE.test(String(body.authHash || '')) ||
    !SECRET_RE.test(String(body.adminHash || '')) ||
    !SECRET_RE.test(String(body.device || '')) ||
    body.authHash === body.adminHash ||
    !(await tokenMatchesHash(request, body.authHash))
  ) {
    return json(request, env, 400, { error: 'invalid-keys' });
  }
  const now = Date.now();
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  // Zuerst die Grenzen je Anschluss (IPv6: ganzes /48) und für den Speicher – sie zählen nicht als Versuch der Lehrkraft.
  const ip = await ipKey(request, env, db, { groups: 3 });
  const [creates, chars, total] = await db.batch([
    countStatement(db, `c|${ip}`, day),
    countStatement(db, `cb|${ip}`, day, body.ct.length),
    db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM backups'),
  ]);
  if (Number(creates?.results?.[0]?.n ?? Infinity) > CREATES_PER_DAY_PER_IP || Number(chars?.results?.[0]?.n ?? Infinity) > CREATE_CHARS_PER_DAY_PER_IP) {
    return json(request, env, 429, { error: 'too-many-creates', retryAfter: secondsUntil(day + DAY_MS) });
  }
  if (Number(total?.results?.[0]?.n) + body.ct.length > syncMaxTotalChars(env)) {
    await db.batch([uncountStatement(db, `c|${ip}`, day), uncountStatement(db, `cb|${ip}`, day, body.ct.length)]);
    return json(request, env, 507, { error: 'storage-full' });
  }
  // Jedes Anlegen zählt als Versuch der Lehrkraft – sonst ließe sich über „gibt es schon“ (409) ohne Grenze raten.
  const attempt = await reserveAttempt(request, env, db, body.who);
  if (attempt.exceeded) return json(request, env, 429, attempt.exceeded);
  const id = await cloudRowId(env, body.who, syncId);
  const writer = crypto.randomUUID();
  const { statements, count } = await chunkStatements(env, db, id, body.ct, writer);
  const authStored = await ix(env, 'auth', body.authHash);
  const adminStored = await ix(env, 'admin', body.adminHash);
  const devicesStored = await sealed(env, JSON.stringify([body.device]), `dev|${id}`);
  const [inserted] = await db.batch([
    db
      .prepare(
        'INSERT INTO backups (id, version, updated_at, seen_at, auth_hash, admin_hash, devices, iv, z, chunks, size, writer) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
      )
      .bind(id, now, now, authStored, adminStored, devicesStored, body.iv, body.z, count, body.ct.length, writer),
    ...statements,
  ]);
  if (!Number(inserted?.meta?.changes)) return json(request, env, 409, { error: 'exists' });
  return json(request, env, 201, { version: 1, updatedAt: now });
}

async function putSync(request, env, db, syncId) {
  if (tooManySyncWrites(request, env)) return json(request, env, 429, { error: 'too-many-requests' });
  const body = await readJson(request, SYNC_MAX_BODY_BYTES);
  if (!validSyncData(body) || !Number.isInteger(body.baseVersion) || body.baseVersion < 0) return json(request, env, 400, { error: 'invalid-data' });
  if (body.baseVersion === 0) return createSync(request, env, db, syncId, body);
  const auth = await authorizedRow(request, env, db, syncId);
  if (!auth) return json(request, env, 403, { error: 'forbidden' });
  const { id, row } = auth;
  if (body.baseVersion !== Number(row.version)) {
    return json(request, env, 409, { error: 'conflict', version: Number(row.version), updatedAt: Number(row.updated_at) });
  }
  const now = Date.now();
  const version = Number(row.version) + 1;
  const writer = crypto.randomUUID();
  const { statements, count } = await chunkStatements(env, db, id, body.ct, writer);
  const [updated] = await db.batch([
    db
      .prepare('UPDATE backups SET version = ?, updated_at = ?, seen_at = ?, iv = ?, z = ?, chunks = ?, size = ?, writer = ? WHERE id = ? AND version = ?')
      .bind(version, now, now, body.iv, body.z, count, body.ct.length, writer, id, row.version),
    ...statements,
  ]);
  // Ein anderer Schreibvorgang kam dazwischen: Der Browser holt den neuen Stand und entscheidet neu.
  if (!Number(updated?.meta?.changes)) return json(request, env, 409, { error: 'conflict' });
  return json(request, env, 200, { version, updatedAt: now });
}

async function deleteSync(request, env, db, syncId) {
  const auth = await authorizedRow(request, env, db, syncId, { admin: true });
  if (!auth) return json(request, env, 403, { error: 'forbidden' });
  await db.batch([db.prepare('DELETE FROM backups WHERE id = ?').bind(auth.id), db.prepare('DELETE FROM backup_chunks WHERE backup_id = ?').bind(auth.id)]);
  return json(request, env, 200, { deleted: true });
}

// ---------- Umzug auf den eigenen Server (nur Cloudflare; ruht, solange UMZUG_* leer sind) ----------

const P256_RE = /^[A-Za-z0-9_-]{87}$/;
const UMZUG_ZEIT_MS = 5 * 60 * 1000; // erlaubte Abweichung der Uhr des Servers
const UMZUG_SEITE_ZEICHEN = 256 * 1024; // Klartext je Seite (CPU-Zeit im kostenlosen Tarif)
const UMZUG_MAX_TEXT = 1024; // Anfragetext eines Umzugswegs
const UMZUG_INFO = 'ParentsDay-Umzug-v1';
const UMZUG_META = 'umzug-eingefroren';
// Tabellen, die herausgegeben werden (Spalten in fester Reihenfolge; höchstens so viele Zeilen je Seite). Nie cloud_limits, nie meta.
const UMZUG_TABELLEN = {
  messages: { spalten: 'id, box_id, created_at, body', zeilen: 100 },
  directory: { spalten: 'dir_id, box_id, updated_at, body', zeilen: 200 },
  backups: { spalten: 'id, version, updated_at, seen_at, auth_hash, admin_hash, devices, iv, z, chunks, size, writer', zeilen: 200 },
  backup_chunks: { spalten: 'backup_id, idx, data', zeilen: 3 },
};
const umzugSchluessel = {}; // importierte öffentliche Schlüssel (je Worker-Instanz)

/** Sind die Umzugsschlüssel eingetragen? (nur Cloudflare) – dann gilt auch das Einfrieren */
function umzugEingerichtet(env) {
  return !onServer(env) && P256_RE.test(UMZUG_SIGNATUR_KEY) && P256_RE.test(UMZUG_VERSCHLUESSELUNG_KEY);
}

/** Gibt es die Umzugswege? Nur mit Schlüsseln und vor UMZUG_BIS (erster Tag ohne Wege, 00:00 UTC). */
function umzugOffen(env) {
  if (!umzugEingerichtet(env) || !/^\d{4}-\d{2}-\d{2}$/.test(UMZUG_BIS)) return false;
  const ende = Date.parse(`${UMZUG_BIS}T00:00:00Z`);
  return Number.isFinite(ende) && Date.now() < ende;
}

function bytesB64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64Bytes(text) {
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function umzugKey(art) {
  if (!umzugSchluessel[art]) {
    umzugSchluessel[art] =
      art === 'signatur'
        ? crypto.subtle.importKey('raw', b64Bytes(UMZUG_SIGNATUR_KEY), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
        : crypto.subtle.importKey('raw', b64Bytes(UMZUG_VERSCHLUESSELUNG_KEY), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  }
  return umzugSchluessel[art];
}

/** Fingerabdruck eines öffentlichen Schlüssels: base64url(SHA-256(roher Schlüssel)) – derselbe auf der Statusseite */
async function fingerabdruck(raw) {
  return bytesB64(new Uint8Array(await crypto.subtle.digest('SHA-256', b64Bytes(raw))));
}

/**
 * Signatur des Servers prüfen – ohne jeden Zugriff auf die Datenbank. Falsch, abgelaufen, für einen anderen Weg, eine andere
 * Abfrage oder einen anderen Anfragetext signiert → false.
 */
async function umzugSigniert(request, url) {
  const zeit = request.headers.get('X-Umzug-Zeit') || '';
  const signatur = request.headers.get('X-Umzug-Signatur') || '';
  if (!/^\d{13}$/.test(zeit) || Math.abs(Date.now() - Number(zeit)) > UMZUG_ZEIT_MS || !/^[A-Za-z0-9_-]{86}$/.test(signatur)) return false;
  if (Number(request.headers.get('Content-Length') || 0) > UMZUG_MAX_TEXT) return false;
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength > UMZUG_MAX_TEXT) return false;
  const digest = bytesB64(new Uint8Array(await crypto.subtle.digest('SHA-256', body)));
  const text = `${request.method}\n${url.pathname}\n${url.search.slice(1)}\n${zeit}\n${digest}`;
  try {
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await umzugKey('signatur'), b64Bytes(signatur), new TextEncoder().encode(text));
  } catch {
    return false;
  }
}

/** Klartext für den Server verschlüsseln: ECDH P-256 (Einmal-Schlüssel) → HKDF-SHA256 (Salt: Einmal-Schlüssel) → AES-256-GCM */
async function umzugVerschluesseln(text, aad) {
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const epk = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: await umzugKey('verschluesselung') }, eph.privateKey, 256);
  const base = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: epk, info: new TextEncoder().encode(UMZUG_INFO) }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(`${UMZUG_INFO}|${aad}`) }, key, new TextEncoder().encode(text)));
  return { epk: bytesB64(epk), iv: bytesB64(iv), ct: bytesB64(ct) };
}

function freezeStatement(db) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').bind(UMZUG_META);
}

/** Zeile „umzug-eingefroren“ → { aktiv, bis, seit }. Eingefroren: die Zeile gibt es und bis ist 'dauerhaft' oder noch nicht erreicht. */
function freezeState(row) {
  let value = null;
  try {
    value = row ? JSON.parse(row.value) : null;
  } catch {
    value = null;
  }
  if (!value) return { aktiv: false, bis: null, seit: null };
  const bis = value.bis === 'dauerhaft' ? 'dauerhaft' : Number(value.bis);
  return { aktiv: bis === 'dauerhaft' || (Number.isFinite(bis) && Date.now() < bis), bis, seit: Number(value.seit) || null };
}

/** Ist der Dienst für den Umzug eingefroren? Ohne Umzugsschlüssel nie (dann keine Abfrage). */
async function umzugEingefroren(env, db) {
  if (!umzugEingerichtet(env)) return false;
  return freezeState(await freezeStatement(db).first()).aktiv;
}

function umzugGesperrt(request, env) {
  return json(request, env, 503, { error: 'umzug', retryAfter: 600 });
}

/** GET /v1/umzug/stand – Zahlen je Tabelle in einem Zug (eine Transaktion), keine Inhalte. */
async function umzugStand(request, env, db) {
  const [m, d, b, c, f] = await db.batch([
    db.prepare('SELECT COUNT(*) AS anzahl, COALESCE(MAX(created_at), 0) AS maxZeit, COALESCE(SUM(created_at % 1000000000), 0) AS summe FROM messages'),
    db.prepare('SELECT COUNT(*) AS anzahl, COALESCE(MAX(updated_at), 0) AS maxZeit, COALESCE(SUM(updated_at % 1000000000), 0) AS summe FROM directory'),
    db.prepare(
      'SELECT COUNT(*) AS anzahl, COALESCE(MAX(MAX(updated_at, seen_at)), 0) AS maxZeit, COALESCE(SUM(version), 0) AS summe, COALESCE(SUM(chunks), 0) AS stuecke, COALESCE(SUM(size), 0) AS groesse FROM backups',
    ),
    db.prepare('SELECT COUNT(*) AS anzahl, COALESCE(SUM(LENGTH(data)), 0) AS laenge FROM backup_chunks'),
    freezeStatement(db),
  ]);
  const zahlen = (r, felder) => Object.fromEntries(felder.map((k) => [k, Number(r?.results?.[0]?.[k] ?? 0)]));
  const frozen = freezeState(f?.results?.[0]);
  return json(request, env, 200, {
    v: 1,
    eingefroren: frozen.aktiv ? { bis: frozen.bis } : false,
    seit: frozen.aktiv ? frozen.seit : null,
    tabellen: {
      messages: zahlen(m, ['anzahl', 'maxZeit', 'summe']),
      directory: zahlen(d, ['anzahl', 'maxZeit', 'summe']),
      backups: zahlen(b, ['anzahl', 'maxZeit', 'summe', 'stuecke', 'groesse']),
      backup_chunks: zahlen(c, ['anzahl', 'laenge']),
    },
    schluessel: { signatur: await fingerabdruck(UMZUG_SIGNATUR_KEY), verschluesselung: await fingerabdruck(UMZUG_VERSCHLUESSELUNG_KEY) },
    jetzt: Date.now(),
  });
}

/**
 * GET /v1/umzug/seite?tabelle=&nach=<rowid>[&max=] – Zeilen nach rowid (die Fortsetzung verrät so keine Kennung), höchstens
 * UMZUG_SEITE_ZEICHEN Klartext, mindestens eine Zeile. Verschlüsselt: { v, tabelle, nach, next, rows, sha256 } mit
 * sha256 = base64url(SHA-256(JSON der Zeilen)); offen bleiben nur tabelle, nach und next (für das Weiterblättern).
 */
async function umzugSeite(request, env, db, url) {
  const tabelle = url.searchParams.get('tabelle') || '';
  const def = Object.prototype.hasOwnProperty.call(UMZUG_TABELLEN, tabelle) ? UMZUG_TABELLEN[tabelle] : null;
  const nachText = url.searchParams.get('nach') ?? '0';
  const maxText = url.searchParams.get('max');
  if (!def) return json(request, env, 400, { error: 'invalid-table' });
  if (!/^\d{1,15}$/.test(nachText) || (maxText !== null && !/^[1-9]\d{0,3}$/.test(maxText))) return json(request, env, 400, { error: 'invalid-request' });
  const nach = Number(nachText);
  const limit = Math.min(def.zeilen, maxText === null ? def.zeilen : Number(maxText));
  // eine Zeile mehr lesen: so ist bekannt, ob es weitergeht (keine leere letzte Seite)
  const { results } = await db.prepare(`SELECT rowid AS umzug_rowid, ${def.spalten} FROM ${tabelle} WHERE rowid > ? ORDER BY rowid LIMIT ?`).bind(nach, limit + 1).all();
  const all = (results || []).slice(0, limit);
  const rows = [];
  let chars = 2;
  let last = nach;
  let more = (results || []).length > limit;
  for (const row of all) {
    const { umzug_rowid: rowid, ...data } = row;
    const size = JSON.stringify(data).length + 1;
    if (rows.length && chars + size > UMZUG_SEITE_ZEICHEN) {
      more = true;
      break;
    }
    rows.push(data);
    chars += size;
    last = Number(rowid);
  }
  const next = more && rows.length ? last : null;
  const page = { v: 1, tabelle, nach, next, rows, sha256: await sha256B64(JSON.stringify(rows)) };
  return json(request, env, 200, { v: 1, tabelle, nach, next, ...(await umzugVerschluesseln(JSON.stringify(page), `${tabelle}|${nach}`)) });
}

/**
 * POST /v1/umzug/einfrieren?bis=<ms|dauerhaft> – meta „umzug-eingefroren“ = { bis, seit } (seit bleibt, solange schon eingefroren
 * ist), dazu Zähler und „ip-salt“ löschen. Wiederholbar.
 */
async function umzugEinfrieren(request, env, db, url) {
  const bisText = url.searchParams.get('bis') || '';
  const now = Date.now();
  if (bisText !== 'dauerhaft' && !(/^\d{13}$/.test(bisText) && Number(bisText) > now)) return json(request, env, 400, { error: 'invalid-bis' });
  const bis = bisText === 'dauerhaft' ? 'dauerhaft' : Number(bisText);
  const current = freezeState(await freezeStatement(db).first());
  const seit = current.aktiv && current.seit ? current.seit : now;
  await db.batch([
    db
      .prepare('INSERT INTO meta (key, value, day) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, day = excluded.day')
      .bind(UMZUG_META, JSON.stringify({ bis, seit }), Math.floor(now / DAY_MS)),
    db.prepare('DELETE FROM cloud_limits'),
    db.prepare("DELETE FROM meta WHERE key = 'ip-salt'"),
  ]);
  ipSalt = null;
  return json(request, env, 200, { eingefroren: { bis }, seit });
}

/** POST /v1/umzug/auftauen – wieder Änderungen annehmen. Wiederholbar. */
async function umzugAuftauen(request, env, db) {
  await db.prepare('DELETE FROM meta WHERE key = ?').bind(UMZUG_META).run();
  return json(request, env, 200, { eingefroren: false });
}

const UMZUG_WEGE = {
  'GET /v1/umzug/stand': umzugStand,
  'GET /v1/umzug/seite': umzugSeite,
  'POST /v1/umzug/einfrieren': umzugEinfrieren,
  'POST /v1/umzug/auftauen': umzugAuftauen,
};

/** Umzugswege: erst die Signatur (ohne Datenbank), dann der Weg. Unbekannt oder nicht signiert → dieselbe 404 wie sonst. */
async function umzugRoute(request, env, url) {
  const route = UMZUG_WEGE[`${request.method} ${url.pathname}`];
  if (!route || !(await umzugSigniert(request, url))) return json(request, env, 404, { error: 'not-found' });
  if (!env.DB) return json(request, env, 500, { error: 'no-database' });
  await ensureSchema(env.DB);
  return route(request, env, env.DB, url);
}

export default {
  async fetch(request, env) {
    try {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(request, env) });
      const url = new URL(request.url);
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] !== 'v1') return json(request, env, 404, { error: 'not-found' });
      // Eigener Server ohne Schutz: nichts annehmen, nichts herausgeben (server/runtime.mjs gibt env.PROTECTION immer mit)
      if (onServer(env) && !PR(env)) return json(request, env, 503, { error: 'not-configured' });
      if (parts[1] === 'health' && parts.length === 2 && request.method === 'GET') {
        if (onServer(env)) return json(request, env, 200, { ok: true, service: 'ParentsDay-Briefkasten', version: 5, sync: 3, protection: 1, stand: env.STAND || null });
        // Cloudflare: Fassung 5, sobald die Umzugsschlüssel eingetragen sind (so lässt sich das Einfügen prüfen), sonst wie bisher 4
        return json(request, env, 200, { ok: true, service: 'ParentsDay-Briefkasten', version: umzugEingerichtet(env) ? 5 : 4, sync: 3 });
      }
      // Umzugswege (nur mit Umzugsschlüsseln, vor UMZUG_BIS): Signatur prüfen, bevor die Datenbank berührt wird
      if (parts[1] === 'umzug' && umzugOffen(env)) return await umzugRoute(request, env, url);
      if (!env.DB) return json(request, env, 500, { error: 'no-database' });
      await ensureSchema(env.DB);
      // Eingefroren für den Umzug: keine Änderungen (ohne Umzugsschlüssel gibt es diese Prüfung nicht)
      const writes = request.method === 'POST' || request.method === 'PUT' || request.method === 'DELETE';
      const frozen = async () => writes && ['boxes', 'directory', 'sync'].includes(parts[1]) && (await umzugEingefroren(env, env.DB));

      if (parts[1] === 'boxes' && parts.length === 4 && parts[3] === 'messages' && ID_RE.test(parts[2])) {
        if (await frozen()) return umzugGesperrt(request, env);
        if (request.method === 'POST') return await postMessage(request, env, env.DB, parts[2]);
        if (request.method === 'GET') return await listMessages(request, env, env.DB, parts[2]);
        if (request.method === 'DELETE') return await clearMessages(request, env, env.DB, parts[2]);
        return json(request, env, 405, { error: 'method-not-allowed' });
      }
      if (parts[1] === 'directory' && parts.length === 3 && ID_RE.test(parts[2])) {
        if (await frozen()) return umzugGesperrt(request, env);
        if (request.method === 'PUT') return await putDirectory(request, env, env.DB, parts[2]);
        if (request.method === 'GET') return await getDirectory(request, env, env.DB, parts[2]);
        return json(request, env, 405, { error: 'method-not-allowed' });
      }
      if (parts[1] === 'sync' && ID_RE.test(parts[2] || '') && (parts.length === 3 || (parts.length === 4 && parts[3] === 'open'))) {
        if (await frozen()) return umzugGesperrt(request, env);
        if (parts.length === 4) {
          if (request.method === 'POST') return await openSync(request, env, env.DB, parts[2]);
          return json(request, env, 405, { error: 'method-not-allowed' });
        }
        if (request.method === 'GET') return await getSync(request, env, env.DB, parts[2]);
        if (request.method === 'PUT') return await putSync(request, env, env.DB, parts[2]);
        if (request.method === 'DELETE') return await deleteSync(request, env, env.DB, parts[2]);
        return json(request, env, 405, { error: 'method-not-allowed' });
      }
      return json(request, env, 404, { error: 'not-found' });
    } catch (err) {
      // Eigener Server: nur Art und Code des Fehlers ins Protokoll – keine Werte, keine Adressen
      if (onServer(env)) console.error(`Fehler im Worker: ${err?.name || 'Error'}${err?.code ? ` (${err.code})` : ''}`);
      else console.error(err);
      return json(request, env, 500, { error: 'server-error' });
    }
  },

  // Täglicher Cron-Trigger (siehe docs/BRIEFKASTEN.md bzw. worker/wrangler.toml)
  async scheduled(event, env) {
    if (!env.DB) return;
    await ensureSchema(env.DB);
    const removed = await removeExpired(env, env.DB);
    // Eingefroren (Umzug): trotzdem aufräumen (die Löschfristen gelten weiter) – und „ip-salt“ löschen, gezählt wird nicht mehr
    if (await umzugEingefroren(env, env.DB)) await env.DB.prepare("DELETE FROM meta WHERE key = 'ip-salt'").run();
    console.log(`Aufgeräumt: ${removed.messages} Rückmeldungen, ${removed.directory} Verzeichniseinträge, ${removed.sync} Cloud-Sicherungen`);
  },
};
