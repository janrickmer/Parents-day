// dev-static.mjs – nur für Entwicklung und Tests: liefert die gebaute Seite (public/) so aus wie Caddy auf dem Server
// (file_server: Datei, Verzeichnis → index.html, sonst 404 mit der Fehlerseite 404.html; dieselben Sicherheits-Kopfzeilen wie
// im Caddy-Block). Verknüpfungen (Symlinks) und andere Sonderdateien werden nie ausgeliefert. Im Server-Betrieb verweigert –
// dort liefert Caddy die Dateien aus einem root gehörenden Ordner aus, und /v1 erreicht allein die Laufzeit.
import { createReadStream, realpathSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { SettingsError } from './settings.mjs';

export const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
};

/** Kopfzeilen wie im Caddy-Block (programme.json „kopfzeilen“), dazu nosniff */
export const SECURITY_HEADERS = {
  'Content-Security-Policy': "connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'X-Content-Type-Options': 'nosniff',
};

/**
 * root: Verzeichnis der gebauten Seite. → async (req, res) für node:http.
 */
export function createDevStatic(root, { serverMode = false } = {}) {
  if (serverMode) throw new SettingsError('Die Entwicklungs-Auslieferung (--statisch) gibt es im Server-Betrieb nicht – dort liefert Caddy die Seite aus.');
  let base;
  try {
    base = realpathSync(resolve(root));
  } catch (err) {
    if (err?.code === 'ENOENT') throw new SettingsError(`Die gebaute Seite fehlt (${resolve(root)}) – zuerst bauen: npm run build (server/build.mjs).`);
    throw err;
  }

  /* reguläre Datei unterhalb von base – sonst null (Verknüpfungen zählen nie) */
  async function regularFile(path) {
    const st = await lstat(path).catch(() => null);
    if (!st) return null;
    if (st.isDirectory()) {
      const index = join(path, 'index.html');
      const ist = await lstat(index).catch(() => null);
      return ist?.isFile() ? { path: index, size: ist.size } : null;
    }
    return st.isFile() ? { path, size: st.size } : null;
  }

  async function notFound(req, res) {
    const page = await readFile(join(base, '404.html')).catch(() => null);
    res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': page ? TYPES['.html'] : TYPES['.txt'], 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : page || 'Nicht gefunden');
  }

  return async function devStatic(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      req.resume();
      res.writeHead(405, { ...SECURITY_HEADERS, Allow: 'GET, HEAD', 'Content-Type': TYPES['.txt'] });
      res.end('Methode nicht erlaubt');
      return;
    }
    req.resume();
    let path;
    try {
      path = decodeURIComponent(String(req.url || '/').split('?')[0].split('#')[0]);
    } catch {
      return notFound(req, res);
    }
    if (!path.startsWith('/') || path.includes('\0') || path.split('/').some((part) => part === '..')) return notFound(req, res);
    const target = resolve(base, `.${path}`);
    if (target !== base && !target.startsWith(base + sep)) return notFound(req, res);
    // jede Stufe des Pfads muss ein echtes Verzeichnis sein (keine Verknüpfung auf dem Weg)
    const parts = target.slice(base.length).split(sep).filter(Boolean);
    let walk = base;
    for (const part of parts.slice(0, -1)) {
      walk = join(walk, part);
      const st = await lstat(walk).catch(() => null);
      if (!st?.isDirectory()) return notFound(req, res);
    }
    const file = await regularFile(target);
    if (!file) return notFound(req, res);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': TYPES[extname(file.path).toLowerCase()] || 'application/octet-stream',
      'Content-Length': file.size,
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') return res.end();
    const stream = createReadStream(file.path);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  };
}
