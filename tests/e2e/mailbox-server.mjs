// Startet den Briefkasten-Dienst (worker/briefkasten.js) lokal für Tests – mit der Datenbank der Node-Laufzeit
// (server/d1.mjs, node:sqlite im Arbeitsspeicher). Nie gegen den echten Dienst, nie mit echten Schlüsseln.
//   mode 'cloudflare' (Vorgabe): wie bei Cloudflare – ohne env.PROTECTION. CF-Connecting-IP kommt wie bei Cloudflare mit der
//     Anfrage (Tests simulieren damit verschiedene Anschlüsse).
//   mode 'server': wie auf dem eigenen Server – env.RUNTIME 'server', env.PROTECTION mit Wegwerf-Schlüsseln (je Testprozess neu
//     erzeugt), die Brücke aus server/bridge.mjs: mit X-Forwarded-For wie hinter Caddy (letzter Eintrag), sonst die Adresse der
//     Verbindung. Gespeichert wird dann versiegelt bzw. als HMAC – idxOf/sealOf/unsealOf (bzw. srv.idx/seal/unseal) rechnen um.
//   Umzug (server/migrate.mjs): loadUmzugWorker() lädt eine Kopie von worker/briefkasten.js mit eingetragenen Umzugsschlüsseln
//     (die Konstanten UMZUG_* in der echten Datei bleiben leer); umzugKeyPair() erzeugt Wegwerf-Schlüssel (P-256). Die Kopie geht als
//     startMailboxServer({ worker }) in den Dienst.
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import defaultWorker from '../../worker/briefkasten.js';
import { openD1 } from '../../server/d1.mjs';
import { createProtection, newKey } from '../../server/protection.mjs';
import { createBridge } from '../../server/bridge.mjs';
import { rawPublicKey } from '../../server/migrate.mjs';

export const WORKER_FILE = fileURLToPath(new URL('../../worker/briefkasten.js', import.meta.url));

/** Wegwerf-Schlüsselpaar P-256 für den Umzug: { privateKey (KeyObject), pem (PKCS#8), raw (öffentlich, base64url, 87 Zeichen) } */
export function umzugKeyPair() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { privateKey, pem: privateKey.export({ type: 'pkcs8', format: 'pem' }), raw: rawPublicKey(privateKey).toString('base64url') };
}

/**
 * Kopie von worker/briefkasten.js mit eingetragenen Umzugs-Konstanten (eigenes Modul: eigener Zustand je Aufruf).
 * bis: JJJJ-MM-TT (erster Tag ohne Umzugswege); ohne Angabe übermorgen.
 */
export async function loadUmzugWorker({ signatur = '', verschluesselung = '', bis = new Date(Date.now() + 2 * 86400e3).toISOString().slice(0, 10) } = {}) {
  let src = await fs.readFile(WORKER_FILE, 'utf8');
  for (const [name, value] of [
    ['UMZUG_SIGNATUR_KEY', signatur],
    ['UMZUG_VERSCHLUESSELUNG_KEY', verschluesselung],
    ['UMZUG_BIS', bis],
  ]) {
    const re = new RegExp(`^const ${name} = '[^']*';$`, 'm');
    if (!re.test(src)) throw new Error(`worker/briefkasten.js: const ${name} = '…'; nicht gefunden.`);
    src = src.replace(re, `const ${name} = '${value}';`);
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pd-umzug-worker-'));
  try {
    const file = path.join(dir, 'briefkasten.mjs'); // .mjs: außerhalb des Projekts gilt sonst CommonJS
    await fs.writeFile(file, src);
    return (await import(pathToFileURL(file).href)).default;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// Wegwerf-Schlüssel – nur in diesem Testprozess, nie gespeichert
const TEST_KEYS = { PD_SEAL_KEYS: `1:${newKey()}`, PD_INDEX_KEYS: newKey() };
let testProtection = null;
/** Schutz mit den Wegwerf-Schlüsseln dieses Testprozesses (für alle Dienste im Modus 'server') */
export const protectionForTests = () => (testProtection ||= createProtection(TEST_KEYS));
/** Kennung → wie sie im Modus 'server' gespeichert wird */
export const idxOf = async (label, value) => (await protectionForTests()).idx(label, value);
/** Text → wie er im Modus 'server' gespeichert wird */
export const sealOf = async (text, aad, pad = 0) => (await protectionForTests()).seal(text, aad, pad);
/** gespeicherter Text (Modus 'server') → Klartext */
export const unsealOf = async (text, aad) => (await protectionForTests()).unseal(text, aad);

/** Frühere Test-Attrappe – jetzt die Datenbank der Laufzeit im Arbeitsspeicher (db.db ist die node:sqlite-Datenbank). */
export class FakeD1 {
  constructor() {
    return openD1(':memory:');
  }
}

const SKIP_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'host', 'expect']);

/* Modus 'cloudflare': wie bisher – alle Kopfzeilen (auch CF-Connecting-IP) gehen unverändert an den Worker */
function cloudflareHandler(env, worker) {
  return async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (!SKIP_HEADERS.has(k) && v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
      const hasBody = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
      const request = new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers, body: hasBody ? Buffer.concat(chunks) : undefined });
      const response = await worker.fetch(request, env);
      const out = {};
      response.headers.forEach((v, k) => (out[k] = v));
      res.writeHead(response.status, out);
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (err) {
      res.writeHead(500);
      res.end(String(err));
    }
  };
}

/**
 * @param {{allowedOrigins?: string[], postsPerMinute?: number, mode?: 'cloudflare'|'server', env?: object, worker?: object, db?: object}} [opts]
 *   env: zusätzliche bzw. abweichende Werte für den Worker (z. B. MAX_BOX_BYTES im Modus 'server')
 *   worker: anderer Worker (z. B. loadUmzugWorker()); db: eigene Datenbank (openD1) statt einer im Arbeitsspeicher
 * @returns {Promise<{url:string, db:object, env:object, mode:string, idx:Function, seal:Function, unseal:Function, close:()=>Promise<void>}>}
 */
export async function startMailboxServer({ allowedOrigins = [], postsPerMinute = 1000, mode = 'cloudflare', env: extra = {}, worker = defaultWorker, db = null } = {}) {
  if (mode !== 'cloudflare' && mode !== 'server') throw new Error(`Unbekannter Modus: ${mode}`);
  const env = { DB: db || openD1(':memory:'), ALLOWED_ORIGINS: allowedOrigins.join(','), POSTS_PER_MINUTE: String(postsPerMinute), SYNC_WRITES_PER_MINUTE: '10000' };
  let handler;
  if (mode === 'server') {
    const protection = await protectionForTests();
    Object.assign(env, {
      RUNTIME: 'server',
      PROTECTION: protection,
      STAND: '0'.repeat(40),
      SYNC_MAX_TOTAL_CHARS: '100000000',
      MAX_BOX_BYTES: '8000000',
      POST_BYTES_PER_DAY: '5000000',
    });
    Object.assign(env, extra);
    await protection.check(env.DB.db);
    const viaProxy = createBridge({ worker, env, mode: 'socket' });
    const direct = createBridge({ worker, env, mode: 'port' });
    handler = (req, res) => (req.headers['x-forwarded-for'] ? viaProxy : direct)(req, res);
  } else {
    Object.assign(env, extra);
    handler = cloudflareHandler(env, worker);
  }
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const onServer = mode === 'server';
  return {
    url: `http://127.0.0.1:${port}`,
    db: env.DB,
    env,
    mode,
    idx: async (label, value) => (onServer ? idxOf(label, value) : value),
    seal: async (text, aad, pad = 0) => (onServer ? sealOf(text, aad, pad) : text),
    unseal: async (text, aad) => (onServer ? unsealOf(text, aad) : text),
    close: () => new Promise((r) => server.close(r)),
  };
}
