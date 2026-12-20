// bridge.mjs – HTTP ↔ Fetch der Node-Laufzeit: Aus einer node:http-Anfrage wird ein Fetch-Request für worker.fetch
// (worker/briefkasten.js), aus dessen Response die Antwort.
//
// CF-Connecting-IP setzt immer die Brücke – ein mitgeschickter Wert zählt nie (alle Kopfzeilen mit „cf-“ fallen weg):
//   Unix-Socket (Server-Betrieb, mode 'socket'): die vom Proxy gemeldete Adresse – der letzte Eintrag von X-Forwarded-For,
//     den Caddy selbst anhängt. Den Socket darf nur Caddy öffnen (Dateirechte) – das ist die Vertrauensgrenze. Fehlt die
//     Adresse, wird die Anfrage mit 400 abgelehnt.
//   Port (Entwicklung, Tests, mode 'port'): die Adresse der Verbindung selbst – X-Forwarded-For zählt dort nie.
// Grenzen: Anfragen über MAX_BODY_BYTES → 413 (der Worker nimmt höchstens 724 096 Byte an, SYNC_MAX_BODY_BYTES); HEAD ohne
// Körper; bricht der Aufrufer ab, erreicht eine halbe Anfrage den Worker nie, und eine angefangene Antwort wird abgebrochen.
// Ein Fehler außerhalb des Workers → 500 ohne Stapelspur. Protokolliert wird nie eine Adresse oder ein Wert.
import { isIP } from 'node:net';

export const MAX_BODY_BYTES = 1024 * 1024;
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'http2-settings', 'host']);
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

/* IPv6 ausgeschrieben (acht Gruppen ohne führende Nullen, klein, ohne Zone) – der Worker bildet das Netz aus den ersten
   Gruppen (network() in worker/briefkasten.js); mit verkürzter Schreibweise bekäme jede Schreibweise einen eigenen Zähler */
function ipv6Long(ip) {
  let s = ip.toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4) {
    const b = v4.slice(1).map(Number);
    s = `${s.slice(0, v4.index)}${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  const i = s.indexOf('::');
  const head = (i < 0 ? s : s.slice(0, i)).split(':').filter((g) => g !== '');
  const tail = i < 0 ? [] : s.slice(i + 2).split(':').filter((g) => g !== '');
  const groups = i < 0 ? head : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  return groups.length === 8 ? groups.map((g) => parseInt(g, 16).toString(16)).join(':') : null;
}

/** Adresse vereinheitlichen: IPv4 in IPv6 (::ffff:a.b.c.d in jeder Schreibweise) → a.b.c.d, IPv6 ausgeschrieben; ungültig → null */
export function normalizeIp(text) {
  const ip = String(text || '').trim();
  const kind = isIP(ip);
  if (kind === 4) return ip;
  if (kind !== 6) return null;
  const long = ipv6Long(ip);
  const m = long && /^0:0:0:0:0:ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(long);
  if (!m) return long;
  const a = parseInt(m[1], 16);
  const b = parseInt(m[2], 16);
  return [a >> 8, a & 255, b >> 8, b & 255].join('.');
}

/** Adresse des Aufrufers: am Port die der Verbindung; am Socket der letzte Eintrag von X-Forwarded-For; sonst null */
export function clientIp(req, mode) {
  if (mode !== 'socket') return normalizeIp(req.socket?.remoteAddress);
  const xff = req.headers['x-forwarded-for'];
  const list = (Array.isArray(xff) ? xff.join(',') : String(xff || ''))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? normalizeIp(list[list.length - 1]) : null;
}

function sendJson(res, status, data, close = false) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const text = JSON.stringify(data);
  const headers = { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  if (close) headers.connection = 'close';
  res.writeHead(status, headers);
  res.end(text);
}

class TooLarge extends Error {}
class Aborted extends Error {}

/* Körper lesen (höchstens max Byte). Zu groß → TooLarge (der Rest wird verworfen), Abbruch durch den Aufrufer → Aborted. */
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > max) return fail(new TooLarge());
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, size));
    });
    req.on('error', () => fail(new Aborted()));
    req.on('close', () => {
      if (!req.complete) fail(new Aborted());
    });
  });
}

/**
 * Erzeugt den Handler für node:http. worker: { fetch(request, env, ctx) }; mode: 'socket' | 'port';
 * maxBody: Obergrenze des Körpers in Byte; log: Fehlermeldungen (ohne Adressen und Werte).
 */
export function createBridge({ worker, env, mode = 'port', maxBody = MAX_BODY_BYTES, log = console.error, ctx = { waitUntil() {}, passThroughOnException() {} } }) {
  if (mode !== 'socket' && mode !== 'port') throw new Error('bridge: mode muss „socket“ oder „port“ sein.');
  return async function bridge(req, res) {
    const ip = clientIp(req, mode);
    if (!ip) {
      req.resume();
      return sendJson(res, 400, { error: 'no-client-address' });
    }
    const path = String(req.url || '');
    if (!path.startsWith('/')) {
      req.resume();
      return sendJson(res, 400, { error: 'bad-request' });
    }
    const hostRaw = String(req.headers.host || '');
    const port = /:(\d{1,5})$/.exec(hostRaw);
    const host = HOST_RE.test(hostRaw) && !(port && Number(port[1]) > 65535) ? hostRaw.toLowerCase() : 'localhost';
    const proto = mode === 'socket' ? 'https' : 'http';
    const headers = new Headers();
    const raw = req.rawHeaders || [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const name = raw[i].toLowerCase();
      if (HOP.has(name) || name.startsWith('cf-') || name.startsWith(':')) continue;
      try {
        headers.append(name, raw[i + 1]);
      } catch {}
    }
    headers.set('cf-connecting-ip', ip);
    const method = String(req.method || 'GET').toUpperCase();

    const lengthHeader = req.headers['content-length'];
    const declared = lengthHeader !== undefined ? Number(lengthHeader) : null;
    if (declared !== null && (!Number.isSafeInteger(declared) || declared < 0)) {
      req.resume();
      return sendJson(res, 400, { error: 'bad-request' }, true);
    }
    if (declared !== null && declared > maxBody) {
      req.resume();
      return sendJson(res, 413, { error: 'too-large' }, true);
    }

    const abort = new AbortController();
    let finished = false;
    res.on('close', () => {
      if (!finished) abort.abort();
    });

    let body;
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        body = await readBody(req, maxBody);
      } catch (err) {
        if (err instanceof TooLarge) {
          req.resume();
          return sendJson(res, 413, { error: 'too-large' }, true);
        }
        res.destroy();
        return;
      }
    } else {
      req.resume();
    }

    let request;
    try {
      request = new Request(`${proto}://${host}${path}`, { method, headers, body: body && body.length ? body : undefined, signal: abort.signal, redirect: 'manual' });
    } catch {
      return sendJson(res, 400, { error: 'bad-request' });
    }

    let response;
    try {
      response = await worker.fetch(request, env, ctx);
      if (!(response instanceof Response)) throw new TypeError('Der Worker hat keine Response geliefert.');
    } catch (err) {
      if (abort.signal.aborted || res.destroyed) {
        res.destroy();
        return;
      }
      log(`Fehler im Worker: ${err?.name || 'Error'}${err?.code ? ` (${err.code})` : ''}`);
      return sendJson(res, 500, { error: 'server-error' });
    }
    if (res.destroyed) {
      response.body?.cancel().catch(() => {});
      return;
    }

    const out = {};
    for (const [name, value] of response.headers) {
      if (HOP.has(name) || name === 'set-cookie') continue;
      out[name] = value;
    }
    const empty = method === 'HEAD' || response.status === 204 || response.status === 304;
    try {
      res.writeHead(response.status, out);
    } catch (err) {
      log(`Antwort des Workers ungültig: ${err?.name || 'Error'}`);
      response.body?.cancel().catch(() => {});
      return sendJson(res, 500, { error: 'server-error' });
    }
    if (empty || !response.body) {
      response.body?.cancel().catch(() => {});
      finished = true;
      res.end();
      return;
    }
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (res.destroyed) {
          await reader.cancel().catch(() => {});
          return;
        }
        if (!res.write(value)) {
          await new Promise((resolve) => {
            const go = () => {
              res.off('drain', go);
              res.off('close', go);
              resolve();
            };
            res.on('drain', go);
            res.on('close', go);
          });
        }
      }
      finished = true;
      res.end();
    } catch {
      await reader.cancel().catch(() => {});
      res.destroy();
    }
  };
}
