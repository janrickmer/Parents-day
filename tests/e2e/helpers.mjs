// Hilfen für Browser-Tests (Playwright + Chromium).
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { findPdfPayloadInText } from '../../js/core/transport.js';
import { newKey } from '../../server/protection.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const OUTPUT = path.join(ROOT, 'tests/e2e/output');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};

const CLOUDFLARE_RE = /const CLOUDFLARE_URL = '[^']*';/;

/**
 * Startet einen Webserver für die Seite.
 *
 * mode 'pages' (Vorgabe): statischer Webserver für das Projekt wie GitHub Pages; unbekannte Pfade liefern die 404.html.
 * Die Seite wird immer mit dem Briefkasten `mailboxUrl` ausgeliefert (CLOUDFLARE_URL in js/config.js und connect-src der
 * Content-Security-Policy in index.html) – ohne Angabe also OHNE Briefkasten. So erreichen Tests nie den echten Briefkasten
 * aus js/config.js und schreiben keine Testdaten in dessen Datenbank.
 *
 * mode 'eigen': wie auf dem eigenen Server – server/build.mjs baut die Seite in ein temporäres Verzeichnis (mit der
 * Markierung „parentsday-dienst“ und connect-src 'self'), server/start.mjs liefert sie mit --statisch aus und beantwortet
 * /v1 unter derselben Adresse (Entwicklungsbetrieb auf 127.0.0.1, freier Port, Wegwerf-Schlüssel, eigene Datenbank).
 * `env`: weitere Werte für start.mjs (z. B. MAX_BOX_BYTES). Zusätzlich zu { url, close } gibt es: origin, stand, site
 * (gebaute Seite), dataDir (db.sqlite), keys (die Wegwerf-Schlüssel, für Prüfungen der Datenbank) und output().
 */
export async function startServer({ mailboxUrl = '', mode = 'pages', env = {} } = {}) {
  if (mode === 'eigen') return startOwnServer({ env });
  if (mode !== 'pages') throw new Error(`Unbekannter Modus: ${mode}`);
  // Ohne die Stelle in js/config.js lieferte der Server die echte Adresse aus – dann lieber gar nicht starten
  const config = await fs.readFile(path.join(ROOT, 'js/config.js'), 'utf8');
  if (!CLOUDFLARE_RE.test(config)) throw new Error('js/config.js: const CLOUDFLARE_URL = \'…\'; nicht gefunden – startServer kann die Adresse nicht ersetzen.');
  const server = http.createServer(async (req, res) => {
    try {
      const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      let file = path.join(ROOT, urlPath);
      if (!file.startsWith(ROOT)) throw new Error('forbidden');
      const stat = await fs.stat(file).catch(() => null);
      if (stat?.isDirectory()) file = path.join(file, 'index.html');
      let data = await fs.readFile(file);
      if (file === path.join(ROOT, 'js/config.js')) {
        data = Buffer.from(data.toString('utf8').replace(CLOUDFLARE_RE, `const CLOUDFLARE_URL = '${mailboxUrl}';`));
      }
      if (file === path.join(ROOT, 'index.html')) {
        const connect = mailboxUrl ? `'self' ${new URL(mailboxUrl).origin}` : "'self'";
        data = Buffer.from(data.toString('utf8').replace(/connect-src [^;"]*/, `connect-src ${connect}`));
      }
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(data);
    } catch {
      const page = await fs.readFile(path.join(ROOT, '404.html')).catch(() => null);
      res.writeHead(404, page ? { 'content-type': TYPES['.html'] } : {});
      res.end(page || 'not found');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/`, mode: 'pages', close: () => new Promise((r) => server.close(r)) };
}

/* Modus 'eigen': bauen (server/build.mjs), dann server/start.mjs mit --port 0 und --statisch starten */
async function startOwnServer({ env = {} } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'parentsday-eigen-'));
  const site = path.join(dir, 'public');
  const dataDir = path.join(dir, 'daten');
  const stand = randomBytes(20).toString('hex');
  const cleanup = () => fs.rm(dir, { recursive: true, force: true });
  try {
    await runNode([path.join(ROOT, 'server/build.mjs'), '--ziel', site, '--stand', stand]);
  } catch (err) {
    await cleanup();
    throw err;
  }
  // Wegwerf-Schlüssel nur für diesen Server; nur bekannte Werte, keine Umgebung des Testprozesses (kein echtes Geheimnis)
  const keys = { PD_SEAL_KEYS: `1:${newKey()}`, PD_INDEX_KEYS: newKey() };
  const childEnv = {
    PATH: process.env.PATH,
    ...keys,
    POSTS_PER_MINUTE: '1000',
    SYNC_WRITES_PER_MINUTE: '10000',
    // Der Platzwächter misst die echte Platte des Testrechners – hier nie „voll“ (eigene Tests prüfen ihn mit statfs-Attrappe)
    PD_MIN_FREE_PERCENT: '0',
    ...env,
  };
  const child = spawn(process.execPath, [path.join(ROOT, 'server/start.mjs'), '--port', '0', '--daten', dataDir, '--statisch', site], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  const port = await new Promise((resolve) => {
    const check = () => {
      const m = /läuft \(Entwicklung\): http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    };
    child.stdout.on('data', check);
    exited.then(() => resolve(null));
    setTimeout(() => resolve(null), 30000).unref();
  });
  if (!port) {
    child.kill('SIGKILL');
    await cleanup();
    throw new Error(`server/start.mjs ist nicht gestartet:\n${out}`);
  }
  const origin = `http://127.0.0.1:${port}`;
  let closed = null;
  return {
    url: `${origin}/`,
    origin,
    mode: 'eigen',
    stand,
    site,
    dataDir,
    keys,
    output: () => out,
    close: () =>
      (closed ||= (async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
        const result = await exited;
        clearTimeout(timer);
        await cleanup();
        if (result.code !== 0) throw new Error(`server/start.mjs endete mit ${result.code ?? result.signal}:\n${out}`);
      })()),
  };
}

/* Node-Skript ausführen; wirft mit der Ausgabe, wenn es nicht mit 0 endet */
function runNode(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`${path.basename(args[0])} endete mit ${code}:\n${out}`))));
  });
}

/** Startet Chromium mit deutscher Sprache/Zeitzone. Sammelt Konsolenfehler in `errors`. */
export async function launch({ viewport = { width: 1280, height: 900 }, hasTouch = false, isMobile = false } = {}) {
  // UTF-8-Locale: sonst ersetzt Chromium Download-Namen mit Umlauten durch „download“.
  // --lang=de-DE: Uhrzeitfelder im 24-Stunden-Format wie bei deutschen Nutzern.
  const browser = await chromium.launch({ env: { ...process.env, LANG: 'C.UTF-8' }, args: ['--lang=de-DE'] });
  const context = await browser.newContext({ acceptDownloads: true, locale: 'de-DE', timezoneId: 'Europe/Berlin', viewport, hasTouch, isMobile });
  const page = await context.newPage();
  const errors = [];
  // Sicherheitsnetz: Tests dürfen den echten Briefkasten (workers.dev) nie erreichen.
  await context.route(/\.workers\.dev(\/|$)/, (route) => {
    errors.push(`Anfrage an den echten Briefkasten blockiert: ${route.request().url()}`);
    return route.abort();
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });
  return { browser, context, page, errors };
}

/**
 * Führt `action` aus und wartet auf den dadurch ausgelösten Download.
 * @returns {Promise<{filename:string, file:string, buffer:Buffer}>}
 */
export async function captureDownload(page, action, { timeout = 30000, dir } = {}) {
  const [download] = await Promise.all([page.waitForEvent('download', { timeout }), action()]);
  // Eigener Unterordner je Download, damit parallel laufende Tests gleichnamige Dateien nicht überschreiben.
  await fs.mkdir(OUTPUT, { recursive: true });
  const target = dir || (await fs.mkdtemp(path.join(OUTPUT, 'dl-')));
  await fs.mkdir(target, { recursive: true });
  const filename = download.suggestedFilename();
  const file = path.join(target, filename);
  await download.saveAs(file);
  return { filename, file, buffer: await fs.readFile(file) };
}

/** Liest die eingebetteten ParentsDay-Daten aus einem PDF-Buffer. */
export function pdfPayload(buffer) {
  return findPdfPayloadInText(buffer.toString('latin1'));
}

/** Anzahl der Seiten eines (von jsPDF erzeugten) PDFs. */
export function pdfPageCount(buffer) {
  return (buffer.toString('latin1').match(/\/Type\s*\/Page(?!s)/g) || []).length;
}

/** Legt eine angemeldete Lehrkraft direkt im localStorage an (für Tests einzelner Seiten). */
export async function seedTeacher(page, baseUrl, state) {
  await page.goto(baseUrl);
  await page.evaluate((s) => {
    localStorage.setItem(`parentsday.teacher.${s.teacher.teacherCode}`, JSON.stringify(s));
    sessionStorage.setItem('parentsday.session', s.teacher.teacherCode);
  }, state);
}

/** Beispiel-Lehrkraft: Anna Meier, 15.03.1990 */
export const SAMPLE_TEACHER = {
  firstName: 'Anna',
  lastName: 'Meier',
  birthDate: '1990-03-15',
  email: 'anna.meier@schule.example',
  registrationCode: 'AM60127960',
  teacherCode: 'A16595316960M',
};

export function sampleState(overrides = {}) {
  return {
    app: 'ParentsDay',
    type: 'teacher-state',
    version: 1,
    savedAt: new Date().toISOString(),
    teacher: { ...SAMPLE_TEACHER },
    event: {
      schoolAddress: 'Gesamtschule Süd\nSchulstraße 1\n12345 Musterstadt',
      slotMinutes: 10,
      days: [
        { date: '2026-11-12', start: '14:00', end: '18:00' },
        { date: '2026-11-13', start: '15:00', end: '17:00' },
      ],
    },
    classes: [],
    ...overrides,
  };
}
