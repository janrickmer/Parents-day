// cleanup.mjs – stündliches Aufräumen der Laufzeit: worker.scheduled() (löscht Abgelaufenes, Zähler nach einem Tag; siehe
// removeExpired in worker/briefkasten.js), danach wal_checkpoint(TRUNCATE) – gelöschte Inhalte bleiben so auch nicht in der
// WAL-Datei liegen.
// Der erste Lauf kommt erst 15 Minuten nach dem Start, nicht beim Start: Ein neuer Stand löscht nichts, bevor die Systemebene
// seine Gesundheit geprüft und ihn notfalls zurückgerollt hat. Danach stündlich (gezählt ab dem Ende des letzten Laufs).
// Beim Beenden wartet die Laufzeit auf einen laufenden Durchgang (stop).

export const FIRST_DELAY_MS = 15 * 60 * 1000;
export const INTERVAL_MS = 60 * 60 * 1000;

/**
 * worker: { scheduled(event, env, ctx) }; db: aus d1.mjs (checkpoint); timers: { setTimeout, clearTimeout } (Tests: Attrappe).
 * → { start(), stop(ms), runs (Zahl der Läufe), running }
 */
export function createCleanup({ worker, env, db, log = console.error, timers = globalThis, now = () => Date.now(), firstDelayMs = FIRST_DELAY_MS, intervalMs = INTERVAL_MS }) {
  let timer = null;
  let current = null;
  let stopped = false;
  let runs = 0;
  const ctx = { waitUntil() {}, passThroughOnException() {} };

  const run = async () => {
    runs++;
    try {
      await worker.scheduled({ cron: 'stündlich', scheduledTime: now(), noRetry() {} }, env, ctx);
      db.checkpoint();
    } catch (err) {
      log(`Aufräumen gescheitert: ${err?.name || 'Error'}${err?.code ? ` (${err.code})` : ''}`);
    }
  };
  const schedule = (ms) => {
    if (stopped) return;
    timer = timers.setTimeout(tick, ms);
    timer?.unref?.();
  };
  function tick() {
    timer = null;
    if (stopped) return;
    current = run().finally(() => {
      current = null;
      schedule(intervalMs);
    });
  }

  return {
    start() {
      if (!timer && !current && !stopped) schedule(firstDelayMs);
    },
    async stop(ms = 5000) {
      stopped = true;
      if (timer) timers.clearTimeout(timer);
      timer = null;
      if (current) {
        let t;
        await Promise.race([current, new Promise((r) => (t = setTimeout(r, ms)))]);
        clearTimeout(t);
      }
    },
    get runs() {
      return runs;
    },
    get running() {
      return Boolean(current);
    },
  };
}
