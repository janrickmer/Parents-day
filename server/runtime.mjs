// runtime.mjs – baut die ParentsDay-Laufzeit zusammen: der unveränderte Worker (worker/briefkasten.js) auf node:sqlite
// (d1.mjs), mit dem Schutz der gespeicherten Daten als env.PROTECTION (protection.mjs), hinter der Brücke node:http ↔ fetch
// (bridge.mjs). Muster: Unterricks server/laufzeit/laufzeit.mjs.
//
// Start (in dieser Reihenfolge; scheitert ein Schritt, wird nichts ausgeliefert):
//   1. Datenverzeichnis (Server-Betrieb: vorhanden, kein Symlink, nur für den Benutzer – 0700), Sperrdatei laeuft.pid
//   2. db.sqlite öffnen, PROTECTION.check (Kennung in meta „protection“), PROTECTION.scan (jeder versiegelte Wert jeder Zeile)
//      → ProtectionError, Exit-Code 3: Ein Stand, der die Daten nicht lesen kann, besteht die Gesundheitsprüfung nicht und
//      wird zurückgerollt.
//   3. Selbsttest: Tabellen anlegen (über den Worker) und ein Schreibversuch, der zurückgenommen wird
//   4. lauschen: im Server-Betrieb am Socket von systemd (Dateideskriptor 3), sonst Unix-Socket oder 127.0.0.1:Port
//   5. Aufräumen: erster Lauf nach 15 Minuten, danach stündlich (cleanup.mjs)
// Wege: /v1 und /v1/* → Worker; alles andere 404 (in der Entwicklung mit --statisch: die gebaute Seite, dev-static.mjs).
// Platzwächter: POST /v1/boxes/*/messages, PUT /v1/directory/* und PUT /v1/sync/* bekommen 507 { error: 'storage-full' },
// wenn die Datenbank PD_MAX_DB_BYTES erreicht oder das Dateisystem zu mehr als (100 − PD_MIN_FREE_PERCENT) % voll ist –
// beides höchstens alle 30 Sekunden gemessen.
// Zeitgrenzen: Kopfzeilen 15 s, ganze Anfrage 60 s, Keep-Alive 5 s. Beenden (stop): keine neuen Anfragen, laufende höchstens
// 10 s abwarten, laufendes Aufräumen abwarten, WAL zurückschreiben, Datenbank schließen, Sperrdatei freigeben.
import http from 'node:http';
import { connect } from 'node:net';
import { chmodSync, closeSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statfsSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../worker/briefkasten.js';
import { openD1 } from './d1.mjs';
import { createProtection, newKey } from './protection.mjs';
import { createBridge } from './bridge.mjs';
import { createCleanup } from './cleanup.mjs';
import { createDevStatic } from './dev-static.mjs';
import { SettingsError, parseEnvFile } from './settings.mjs';

export const LOCK_FILE = 'laeuft.pid';
export const DB_FILE = 'db.sqlite';
export const DEV_KEYS_FILE = 'entwicklung.env';
export const CAPACITY_CHECK_MS = 30 * 1000;
const DEFAULT_ORIGINS = ['https://parentsday.janrickmer.de'];
const STAND_RE = /^[0-9a-f]{40}$/;
const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));

/* ---------- Sperrdatei ---------- */

/* Startzeit eines Prozesses (Feld 22 aus /proc/<pid>/stat) – so gilt eine nach einem Neustart wiederverwendete Prozessnummer
   nicht als laufende Laufzeit */
export function processStart(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const field = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    return /^\d+$/.test(field || '') ? field : null;
  } catch {
    return null;
  }
}
const processAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

/**
 * Sperrdatei im Datenverzeichnis: nie zwei Prozesse auf denselben Daten. Inhalt: Prozessnummer und Startzeit. Angelegt in einem
 * Schritt (Zwischendatei + link); die Datei eines nicht mehr laufenden Prozesses wird übernommen. → Funktion zum Freigeben
 * name: andere Sperrdatei (server/migrate.mjs: umzug.pid – das Einspielen darf neben dem laufenden Dienst arbeiten).
 */
export function acquireLock(dir, name = LOCK_FILE) {
  if (!/^[a-z]+\.pid$/.test(name)) throw new Error('Ungültiger Name der Sperrdatei.');
  const path = join(dir, name);
  const stale = new RegExp(`^${name.replace('.', '\\.')}\\.[0-9a-f]{12}$`);
  const mine = `${process.pid} ${processStart(process.pid) || '-'}\n`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const tmp = `${path}.${randomBytes(6).toString('hex')}`;
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeSync(fd, mine);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, path);
      for (const f of readdirSync(dir)) {
        if (!stale.test(f)) continue;
        try {
          if (Date.now() - lstatSync(join(dir, f)).mtimeMs > 60e3) unlinkSync(join(dir, f));
        } catch {}
      }
      return () => {
        try {
          if (readFileSync(path, 'utf8') === mine) unlinkSync(path);
        } catch {}
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    } finally {
      try {
        unlinkSync(tmp);
      } catch {}
    }
    let content;
    try {
      content = readFileSync(path, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    const [pidText, start] = content.trim().split(/\s+/);
    const pid = Number(pidText);
    if (Number.isInteger(pid) && pid > 0 && processAlive(pid)) {
      const now = processStart(pid);
      if (!start || start === '-' || now === null || now === start) {
        throw new Error(`Mit diesem Datenverzeichnis läuft schon ParentsDay (Prozess ${pid}). Läuft es nicht mehr, die Datei ${path} löschen.`);
      }
    }
    // verwaist: erst beiseiteziehen, dann prüfen, ob es wirklich die geprüfte Datei war
    const aside = `${path}.${randomBytes(6).toString('hex')}`;
    try {
      renameSync(path, aside);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    let moved = null;
    try {
      moved = readFileSync(aside, 'utf8');
    } catch {}
    if (moved !== content) {
      try {
        linkSync(aside, path);
      } catch {}
      try {
        unlinkSync(aside);
      } catch {}
      throw new Error(`Mit diesem Datenverzeichnis startet gerade ein anderer Prozess. Läuft keiner, die Datei ${path} löschen.`);
    }
    unlinkSync(aside);
  }
  throw new Error(`Die Sperrdatei ${path} ließ sich nicht anlegen.`);
}

/* ---------- Platzwächter ---------- */

const WRITE_ROUTES = [
  ['POST', /^\/v1\/boxes\/[^/]+\/messages$/],
  ['PUT', /^\/v1\/directory\/[^/]+$/],
  ['PUT', /^\/v1\/sync\/[^/]+$/],
];

/**
 * Platzwächter (Speicher der Datenbank und Dateisystem). statfs: wie fs.statfsSync (Tests: Attrappe); now: Uhr.
 * → { blocks(request), response(request, env), state() }
 */
export function createCapacityGuard({ db, dataDir, maxDbBytes, minFreePercent, statfs = statfsSync, now = () => Date.now(), everyMs = CAPACITY_CHECK_MS, log = console.error }) {
  let dbState = { at: -Infinity, full: false };
  let diskState = { at: -Infinity, full: false };
  const dbFull = () => {
    const t = now();
    if (t - dbState.at >= everyMs) dbState = { at: t, full: db.sizeBytes() >= maxDbBytes };
    return dbState.full;
  };
  const diskFull = () => {
    const t = now();
    if (t - diskState.at >= everyMs) {
      let full;
      try {
        const s = statfs(dataDir);
        const used = Number(s.blocks) - Number(s.bfree);
        const total = used + Number(s.bavail); // wie df: was Nicht-root-Prozesse nutzen können
        full = total > 0 && (used / total) * 100 > 100 - minFreePercent;
      } catch (err) {
        log(`Platz auf dem Datenträger nicht messbar (${err?.code || 'Fehler'}) – Schreiben vorerst abgewiesen.`);
        full = true;
      }
      diskState = { at: t, full };
    }
    return diskState.full;
  };
  return {
    blocks(request) {
      const path = new URL(request.url).pathname;
      if (!WRITE_ROUTES.some(([m, re]) => m === request.method && re.test(path))) return false;
      return dbFull() || diskFull();
    },
    response(request, env) {
      const origin = request.headers.get('Origin');
      const list = String(env.ALLOWED_ORIGINS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Origin' };
      if (origin && (list.length ? list : DEFAULT_ORIGINS).includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
      return new Response(JSON.stringify({ error: 'storage-full' }), { status: 507, headers });
    },
    state: () => ({ db: dbState.full, disk: diskState.full }),
  };
}

/* ---------- Hilfen ---------- */

/** Stand des ausgelieferten Releases (version.json der gebauten Seite, von server/build.mjs geschrieben) – sonst null */
export function readStand(dir = PUBLIC_DIR) {
  try {
    const text = readFileSync(join(dir, 'version.json'), 'utf8');
    if (text.length > 4096) return null;
    const stand = JSON.parse(text)?.stand;
    return typeof stand === 'string' && STAND_RE.test(stand) ? stand : null;
  } catch {
    return null;
  }
}

/** Nur Entwicklung: Wegwerf-Schlüssel im Datenverzeichnis (einmal angelegt, danach wiederverwendet) */
export function devKeys(dataDir) {
  const path = join(dataDir, DEV_KEYS_FILE);
  try {
    const fd = openSync(path, 'wx', 0o600);
    try {
      writeSync(fd, `# Nur für die Entwicklung (npm start) – nie auf dem Server. Gehört zu den Daten in diesem Ordner.\nPD_SEAL_KEYS=1:${newKey()}\nPD_INDEX_KEYS=${newKey()}\n`);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  const values = parseEnvFile(readFileSync(path, 'utf8'));
  return { PD_SEAL_KEYS: values.PD_SEAL_KEYS, PD_INDEX_KEYS: values.PD_INDEX_KEYS };
}

/* Antwortet an diesem Socket noch ein Prozess? „tot“ nur, wenn niemand lauscht (ECONNREFUSED) oder die Datei weg ist */
const socketAlive = (path) =>
  new Promise((done) => {
    const c = connect(path);
    const t = setTimeout(() => {
      c.destroy();
      done(true);
    }, 2000);
    c.once('connect', () => {
      clearTimeout(t);
      c.destroy();
      done(true);
    });
    c.once('error', (err) => {
      clearTimeout(t);
      done(!(err.code === 'ECONNREFUSED' || err.code === 'ENOENT'));
    });
  });

function prepareDataDir(dir, serverMode) {
  if (!serverMode) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return;
  }
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    throw new SettingsError(`Das Datenverzeichnis ${dir} fehlt – im Server-Betrieb legt es die Einrichtung an.`);
  }
  if (!st.isDirectory()) throw new SettingsError(`${dir} ist kein Verzeichnis (oder eine Verknüpfung) – im Server-Betrieb nicht erlaubt.`);
  if (st.mode & 0o077) throw new SettingsError(`Das Datenverzeichnis ${dir} ist für Gruppe oder andere zugänglich – im Server-Betrieb nicht erlaubt (chmod 700).`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new SettingsError(`Das Datenverzeichnis ${dir} gehört einem anderen Benutzer.`);
}

const sendJson = (res, status, data) => {
  const text = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(text);
};

/* ---------- Laufzeit ---------- */

/**
 * Startet die Laufzeit mit Einstellungen aus settings.mjs. → { server, address, env, db, protection, scan, guard, cleanup, stop(ms) }
 * address: { fd } | { socket } | { port, host }. Optionen (Tests): log, statfs, now, timers, firstDelayMs, intervalMs.
 * Wirft SettingsError (Exit 2), ProtectionError (Exit 3) oder einen anderen Fehler (Exit 1) – siehe start.mjs.
 */
export async function startRuntime(settings, { log = console.error, statfs = statfsSync, now = () => Date.now(), timers = globalThis, firstDelayMs, intervalMs } = {}) {
  if (settings.serverMode) process.umask(0o077);
  prepareDataDir(settings.dataDir, settings.serverMode);
  if (!settings.keys && settings.serverMode) throw new SettingsError('Im Server-Betrieb fehlen die Schlüssel.');
  const protection = await createProtection(settings.keys || devKeys(settings.dataDir));
  const stand = readStand(settings.staticDir || PUBLIC_DIR);
  const staticHandler = settings.staticDir ? createDevStatic(settings.staticDir, { serverMode: settings.serverMode }) : null;

  const release = acquireLock(settings.dataDir);
  let db;
  try {
    db = openD1(join(settings.dataDir, DB_FILE));
  } catch (err) {
    release();
    throw err;
  }
  const env = { ...settings.workerValues, DB: db, RUNTIME: 'server', PROTECTION: protection, STAND: stand };
  let scan;
  let server;
  let cleanup;
  let guard;
  const inflight = new Set();
  try {
    await protection.check(db.db);
    scan = await protection.scan(db.db);

    // Selbsttest: Tabellen anlegen (der Worker legt sie bei der ersten Anfrage an) und ein Schreibversuch, der zurückgenommen wird
    const probe = await worker.fetch(new Request(`http://localhost/v1/directory/${'A'.repeat(32)}`, { headers: { 'CF-Connecting-IP': '127.0.0.1' } }), env);
    if (probe.status !== 200) throw new Error(`Selbsttest gescheitert: Der Dienst antwortet mit Status ${probe.status}.`);
    db.db.exec('BEGIN IMMEDIATE');
    try {
      db.db.prepare("INSERT INTO meta (key, value, day) VALUES ('selbsttest', '1', 0) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    } finally {
      db.db.exec('ROLLBACK');
    }

    guard = createCapacityGuard({ db, dataDir: settings.dataDir, maxDbBytes: settings.maxDbBytes, minFreePercent: settings.minFreePercent, statfs, now, log });
    const guarded = { fetch: (request, e, ctx) => (guard.blocks(request) ? guard.response(request, e) : worker.fetch(request, e, ctx)) };
    const bridge = createBridge({ worker: guarded, env, mode: settings.mode, log });

    server = http.createServer({ headersTimeout: 15e3, requestTimeout: 60e3, keepAliveTimeout: 5e3 }, (req, res) => {
      inflight.add(res);
      res.on('close', () => inflight.delete(res));
      const raw = String(req.url || '');
      const path = raw.split('?')[0];
      const fail = (err) => {
        log(`Fehler in der Laufzeit: ${err?.name || 'Error'}`);
        try {
          if (!res.headersSent) sendJson(res, 500, { error: 'server-error' });
          else res.destroy();
        } catch {}
      };
      if (path === '/v1' || path.startsWith('/v1/')) return void bridge(req, res).catch(fail);
      if (staticHandler) return void staticHandler(req, res).catch(fail);
      req.resume();
      sendJson(res, 404, { error: 'not-found' });
    });
    server.on('clientError', (err, socket) => {
      try {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      } catch {}
    });

    const listen = (...args) =>
      new Promise((ok, no) => {
        server.once('error', no);
        server.listen(...args, () => {
          server.off('error', no);
          ok();
        });
      });
    let address;
    if (settings.listen.fd !== undefined) {
      await listen({ fd: settings.listen.fd });
      address = { fd: settings.listen.fd };
    } else if (settings.listen.socket) {
      const path = settings.listen.socket;
      let st = null;
      try {
        st = lstatSync(path);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      if (st) {
        if (!st.isSocket()) throw new Error(`An ${path} liegt schon eine Datei, die kein Socket ist.`);
        if (await socketAlive(path)) throw new Error(`Am Socket ${path} antwortet schon ein anderer Prozess – Start verweigert.`);
        unlinkSync(path);
      }
      await listen(path);
      chmodSync(path, 0o660);
      address = { socket: path };
    } else {
      await listen(settings.listen.port, '127.0.0.1');
      address = { port: server.address().port, host: server.address().address };
    }

    cleanup = createCleanup({ worker, env, db, log, timers, now, ...(firstDelayMs !== undefined ? { firstDelayMs } : {}), ...(intervalMs !== undefined ? { intervalMs } : {}) });
    cleanup.start();

    let stopping = null;
    const stop = (ms = 10e3) =>
      stopping ||
      (stopping = (async () => {
        const end = Date.now() + ms;
        // keine neuen Verbindungen; ruhende Keep-Alive-Verbindungen sofort schließen, laufende Anfragen bis zum Ende abwarten
        const closed = new Promise((ok) => server.close(() => ok()));
        server.closeIdleConnections();
        while (inflight.size && Date.now() < end) {
          await new Promise((r) => setTimeout(r, 50));
          server.closeIdleConnections();
        }
        server.closeAllConnections();
        let timer;
        await Promise.race([closed, new Promise((r) => (timer = setTimeout(r, Math.max(100, end - Date.now()))))]);
        clearTimeout(timer);
        await cleanup.stop(Math.max(500, end - Date.now()));
        try {
          db.checkpoint();
        } catch (err) {
          log(`WAL ließ sich beim Beenden nicht zurückschreiben: ${err?.name || 'Error'}`);
        }
        db.close();
        release();
      })());
    return { server, address, env, db, protection, scan, guard, cleanup, stop };
  } catch (err) {
    try {
      cleanup?.stop(0);
    } catch {}
    try {
      server?.close();
    } catch {}
    db.close();
    release();
    throw err;
  }
}
