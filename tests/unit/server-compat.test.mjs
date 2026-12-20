// Kompatibilität (docs/SERVER.md): Eine neue Fassung muss die Datenbank öffnen, die die vorige geschrieben hat – der Server rollt
// sonst zurück, und ein Zurückrollen nach einer Formatänderung ginge nicht. Der vorige Stand ist der Branch „server“ (origin/server:
// das, was der Server zuletzt ausgerollt hat). Er schreibt im eigenen Prozess eine Datenbank (Wegwerf-Schlüssel, Daten über die
// Schnittstelle); danach prüft die neue Fassung sie (tool.mjs pruefen), startet darauf, und Briefkasten, Verzeichnis und
// Cloud-Sicherung gehen weiter. Solange es origin/server nicht gibt (vor dem ersten Ausrollen) oder der vorige Stand noch keinen
// Server-Code hat, wird der Test übersprungen. Zum Ausprobieren: PD_COMPAT_DIR=<Verzeichnis mit server/, worker/, package.json>.
// Alles lokal – git liest nur, was schon im Repository liegt (CI holt den Branch vorher, .github/workflows/tests.yml).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, TOOL, assertServiceWorks, cleanupDirs, freshKeys, populate, runNode, startService, tmpDir, writeEnv } from './umzug-helpers.mjs';

after(cleanupDirs);

const NEEDED = ['server/start.mjs', 'worker/briefkasten.js', 'package.json'];

/** git im Repository (nur lesend) → { ok, out } */
function git(args, opts = {}) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: opts.encoding ?? 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  return { ok: r.status === 0, out: r.stdout };
}

/**
 * Den vorigen Stand bereitstellen → { dir, label } oder { skip: Grund }. Aus PD_COMPAT_DIR oder aus origin/server (git archive in ein
 * temporäres Verzeichnis – ohne Checkout, ohne den Arbeitsbaum oder den Index anzufassen).
 */
function previousRelease() {
  if (process.env.PD_COMPAT_DIR) {
    const dir = path.resolve(process.env.PD_COMPAT_DIR);
    const missing = NEEDED.filter((f) => !fs.existsSync(path.join(dir, f)));
    assert.deepEqual(missing, [], 'PD_COMPAT_DIR: es fehlen Dateien');
    return { dir, label: 'PD_COMPAT_DIR' };
  }
  const head = git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/server^{commit}']);
  if (!head.ok) return { skip: 'origin/server gibt es noch nicht (vor dem ersten Ausrollen)' };
  const sha = head.out.trim();
  const listed = git(['ls-tree', '--name-only', sha, ...NEEDED]);
  const present = listed.ok ? listed.out.split('\n').filter(Boolean) : [];
  if (NEEDED.some((f) => !present.includes(f))) return { skip: 'der vorige Stand (origin/server) hat noch keinen Server-Code' };
  const archive = git(['archive', '--format=tar', sha, 'server', 'worker', 'package.json'], { encoding: 'buffer' });
  assert.ok(archive.ok, 'git archive origin/server');
  const dir = path.join(tmpDir('pd-compat-alt-'), 'stand');
  fs.mkdirSync(dir);
  const tar = spawnSync('tar', ['-x', '-C', dir], { input: archive.out });
  assert.equal(tar.status, 0, 'tar -x');
  return { dir, label: `origin/server ${sha.slice(0, 12)}` };
}

test('Kompatibilität: die neue Fassung öffnet die Datenbank der vorigen (origin/server), prüft sie und arbeitet darauf weiter', { timeout: 180000 }, async (t) => {
  const prev = previousRelease();
  if (prev.skip) {
    t.skip(prev.skip);
    return;
  }
  const dir = tmpDir('pd-compat-');
  const dataDir = path.join(dir, 'daten');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  const keys = freshKeys();
  const envFile = writeEnv(path.join(dir, 'parentsday.env'), keys);

  // ---------- vorige Fassung: schreibt die Datenbank ----------
  const old = await startService(dataDir, envFile, { start: path.join(prev.dir, 'server/start.mjs') });
  let data;
  try {
    data = await populate(old.url, { messages: 3, cloudBytes: 250000 });
  } finally {
    assert.equal(await old.stop(), 0, `${prev.label}: ${old.output()}`);
  }

  // ---------- neue Fassung: prüft, startet, liest alles und schreibt weiter ----------
  let r = await runNode([TOOL, 'pruefen', '--daten', dataDir, '--umgebung', envFile]);
  assert.equal(r.code, 0, `pruefen auf der Datenbank von ${prev.label}: ${r.err}`);
  const check = JSON.parse(r.out.trim().split('\n').pop());
  assert.equal(check.ok, true);
  assert.deepEqual({ messages: check.werte.messages, directory: check.werte.directory, backups: check.werte.backups }, { messages: 3, directory: 1, backups: 1 });
  const service = await startService(dataDir, envFile);
  try {
    await assertServiceWorks(service.url, data);
  } finally {
    assert.equal(await service.stop(), 0, service.output());
  }
  r = await runNode([TOOL, 'pruefen', '--daten', dataDir, '--umgebung', envFile]);
  assert.equal(r.code, 0, r.err);
});
