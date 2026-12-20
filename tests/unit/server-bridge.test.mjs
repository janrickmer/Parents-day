// Brücke node:http ↔ fetch (server/bridge.mjs): Adresse des Aufrufers, Kopfzeilen, Grenze der Anfrage, Fehler.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridge, normalizeIp, MAX_BODY_BYTES } from '../../server/bridge.mjs';

const seen = [];
const logs = [];
/* Attrappe des Workers: meldet, was ankam */
const echo = {
  async fetch(request) {
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : null;
    const entry = { method: request.method, url: request.url, ip: request.headers.get('cf-connecting-ip'), cf: [...request.headers.keys()].filter((k) => k.startsWith('cf-')), bytes: body ? body.length : 0 };
    seen.push(entry);
    if (new URL(request.url).pathname === '/v1/kaputt') throw new Error('geheimer Inhalt /v1/kaputt?token=abc');
    return new Response(JSON.stringify(entry), { status: 200, headers: { 'Content-Type': 'application/json', Connection: 'x', 'Set-Cookie': 'a=b' } });
  },
};

let dir;
let socketServer;
let portServer;
let sock;
let port;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-bruecke-'));
  sock = path.join(dir, 'api.sock');
  const log = (m) => logs.push(m);
  socketServer = http.createServer(createBridge({ worker: echo, env: {}, mode: 'socket', log }));
  portServer = http.createServer(createBridge({ worker: echo, env: {}, mode: 'port', log }));
  await new Promise((r) => socketServer.listen(sock, r));
  await new Promise((r) => portServer.listen(0, '127.0.0.1', r));
  port = portServer.address().port;
});
after(async () => {
  await new Promise((r) => socketServer.close(r));
  await new Promise((r) => portServer.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Anfrage über Socket ({socketPath}) oder Port; body als Buffer/String; chunked: ohne content-length in Stücken */
function request({ socket = false, method = 'GET', url = '/v1/health', headers = {}, body, chunks }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ ...(socket ? { socketPath: sock } : { host: '127.0.0.1', port }), method, path: url, headers }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (chunks) {
      for (const c of chunks) req.write(c);
      req.end();
    } else req.end(body);
  });
}

test('Adresse: am Socket der letzte Eintrag von X-Forwarded-For, ohne ihn 400; mitgeschicktes CF-Connecting-IP zählt nie', async () => {
  const a = await request({ socket: true, headers: { 'X-Forwarded-For': '203.0.113.9, 198.51.100.4', 'CF-Connecting-IP': '1.1.1.1', 'CF-Ray': 'x' } });
  assert.equal(a.status, 200);
  assert.equal(a.json.ip, '198.51.100.4');
  assert.deepEqual(a.json.cf, ['cf-connecting-ip']);
  assert.match(a.json.url, /^https:\/\/localhost\/v1\/health$/);
  const b = await request({ socket: true, headers: { 'CF-Connecting-IP': '1.1.1.1' } });
  assert.equal(b.status, 400);
  assert.equal(b.json.error, 'no-client-address');
  assert.equal((await request({ socket: true, headers: { 'X-Forwarded-For': 'kein-ip' } })).status, 400);
  // IPv6 einheitlich ausgeschrieben, IPv4 in IPv6 als IPv4
  assert.equal((await request({ socket: true, headers: { 'X-Forwarded-For': '2001:DB8::a:1' } })).json.ip, '2001:db8:0:0:0:0:a:1');
  assert.equal((await request({ socket: true, headers: { 'X-Forwarded-For': '::ffff:198.51.100.4' } })).json.ip, '198.51.100.4');
});

test('Adresse: am Port die der Verbindung – X-Forwarded-For und CF-Connecting-IP zählen nicht', async () => {
  const a = await request({ headers: { 'X-Forwarded-For': '203.0.113.9', 'CF-Connecting-IP': '1.1.1.1', Host: 'parentsday.janrickmer.de' } });
  assert.equal(a.status, 200);
  assert.equal(a.json.ip, '127.0.0.1');
  assert.equal(a.json.url, 'http://parentsday.janrickmer.de/v1/health');
  assert.equal(a.headers.connection === 'x', false, 'Verbindungs-Kopfzeilen des Workers fallen weg');
  assert.equal(a.headers['set-cookie'], undefined);
  assert.equal(normalizeIp('::ffff:7f00:1'), '127.0.0.1');
  assert.equal(normalizeIp('1.2.3'), null);
});

test('Grenze der Anfrage: bis 1 MiB an den Worker, darüber 413 – mit und ohne content-length', async () => {
  seen.length = 0;
  const ok = await request({ method: 'PUT', url: '/v1/sync/x', body: Buffer.alloc(MAX_BODY_BYTES, 65), headers: { 'Content-Type': 'application/json' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.bytes, MAX_BODY_BYTES);
  const declared = await request({ method: 'PUT', url: '/v1/sync/x', body: Buffer.alloc(MAX_BODY_BYTES + 1, 65) });
  assert.equal(declared.status, 413);
  assert.equal(declared.json.error, 'too-large');
  const chunked = await request({ method: 'POST', url: '/v1/boxes/x/messages', chunks: [Buffer.alloc(600000, 66), Buffer.alloc(600000, 66)] });
  assert.equal(chunked.status, 413);
  assert.equal(seen.length, 1, 'zu große Anfragen erreichen den Worker nie');
});

test('HEAD ohne Körper; Fehler außerhalb des Workers → 500 ohne Stapelspur, Protokoll ohne Adresse und Inhalt', async () => {
  const head = await request({ method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  logs.length = 0;
  const broken = await request({ url: '/v1/kaputt?token=abc' });
  assert.equal(broken.status, 500);
  assert.deepEqual(broken.json, { error: 'server-error' });
  assert.ok(!broken.text.includes('geheim') && !broken.text.includes('at '));
  assert.equal(logs.length, 1);
  assert.ok(!logs[0].includes('/v1') && !logs[0].includes('token') && !logs[0].includes('geheim'), logs[0]);
});

test('Abbruch durch den Aufrufer: eine halbe Anfrage erreicht den Worker nie', async () => {
  seen.length = 0;
  await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'PUT', path: '/v1/sync/x', headers: { 'Content-Length': '1000' } });
    req.on('error', () => resolve());
    req.write(Buffer.alloc(10));
    setTimeout(() => {
      req.destroy();
      setTimeout(resolve, 100);
    }, 50);
  });
  assert.equal(seen.length, 0);
});
