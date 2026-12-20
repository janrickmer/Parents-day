// Browser-Test: der Umzug von Cloudflare auf den eigenen Server, so wie ihn Eltern und Lehrkraft erleben (docs/SERVER.md,
// Abschnitt „Umzug“). Vorne steht eine feste Adresse (wie parentsday.janrickmer.de); dahinter zuerst GitHub Pages mit dem Dienst
// bei Cloudflare (lokal, eine Kopie des Worker mit Wegwerf-Umzugsschlüsseln), nach dem Umschalten der eigene Server (gebaut mit
// server/build.mjs, server/start.mjs mit den umgezogenen Daten) – wie beim Wechsel im DNS. Geprüft:
//   • eingefroren: Schreiben bei Cloudflare antwortet 503 – die Cloud-Sicherung gilt als „nicht erreichbar, wird nachgeholt“,
//     Eltern bekommen „Erneut versuchen“ und den Weg per E-Mail;
//   • ein schon offener Tab bleibt bis zum Neuladen bei der alten Adresse (MAILBOX_URL ist eine Konstante des Moduls);
//   • nach dem Neuladen: dieselbe Adresse, also derselbe Speicher im Browser – das Gerät der Lehrkraft gleicht ohne Passwort ab
//     und lädt die Änderung aus der Zeit des Einfrierens hoch, die umgezogene Rückmeldung kommt an, die Eltern senden ihre noch
//     markierten Zeiten, ein neues Gerät öffnet die Sicherung mit dem Passwort; alle Anfragen bleiben bei der einen Adresse.
// Alles lokal (127.0.0.1); keine Anfrage an workers.dev.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { startServer, launch, sampleState, SAMPLE_TEACHER } from './helpers.mjs';
import { startMailboxServer, loadUmzugWorker, umzugKeyPair } from './mailbox-server.mjs';
import { seedWithoutSession, fillLogin, fillNewPassword, unlockWith, waitHash, waitIndicator, addClass, tiles, waitUntil, assertClean, readState, readCloud, flat, PASSWORD, SLOW, STATUS } from './cloud-helpers.mjs';
import { createTeacherMailbox, decryptForTeacher } from '../../js/core/mailbox.js';
import { eventLink } from '../../js/core/transport.js';
import { studentCode } from '../../js/core/codes.js';
import { abholenEinfrieren, abholenSeiten, abholenStand, createClient, einspielen, NEW_DB } from '../../server/migrate.mjs';
import { pruefen } from '../../server/tool.mjs';
import { BUILD, cleanupDirs, freshKeys, runNode, startService, tmpDir, valuesOf, writeEnv } from '../unit/umzug-helpers.mjs';

// Ohne UTF-8-Locale ersetzt Chromium unter Linux Dateinamen mit Umlauten durch „download“.
if (!process.env.LC_ALL && !/utf-?8/i.test(process.env.LANG || '')) process.env.LANG = 'C.UTF-8';

const tid = (id) => `[data-testid="${id}"]`;
const T_CODE = SAMPLE_TEACHER.teacherCode;
const slot = (date, time) => tid(`slot-${date}-${time}`);
const kid = (grade, letter, firstName, lastName) => ({ id: `${grade}${letter}-${firstName}`, firstName, lastName, code: studentCode(grade, letter, T_CODE, firstName, lastName), response: null, appointment: null });

/**
 * Feste Adresse vorne, wechselnder Server dahinter (wie der Eintrag im DNS). Leitet jede Anfrage unverändert weiter – ohne
 * Verbindungen zum alten Server offen zu halten.
 */
async function startFront(target) {
  let current = new URL(target);
  const agent = new http.Agent({ keepAlive: false });
  const hop = ['connection', 'keep-alive', 'proxy-connection', 'upgrade'];
  const strip = (headers) => Object.fromEntries(Object.entries(headers).filter(([k]) => !hop.includes(k)));
  const server = http.createServer((req, res) => {
    const up = http.request({ host: current.hostname, port: current.port, method: req.method, path: req.url, headers: strip(req.headers), agent }, (r) => {
      res.writeHead(r.statusCode, strip(r.headers));
      r.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(up);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    url: `${origin}/`,
    switchTo(t) {
      current = new URL(t);
    },
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(r);
      }),
  };
}

/** Browser, der jede Anfrage und jede Antwort (Status) mitschreibt */
async function device() {
  const d = await launch();
  d.requests = [];
  d.responses = [];
  d.context.on('request', (req) => d.requests.push(`${req.method()} ${req.url()}`));
  d.context.on('response', (res) => d.responses.push(`${res.status()} ${res.request().method()} ${res.url()}`));
  return d;
}
const since = (list, mark) => list.slice(mark);
const apiCalls = (list) => list.filter((r) => /\/v1\//.test(r));

test('Umzug: eingefroren 503, offener Tab bleibt bis zum Neuladen bei Cloudflare, danach eigener Server mit denselben Daten – ohne Passwort', { timeout: 300000 }, async () => {
  const sig = umzugKeyPair();
  const enc = umzugKeyPair();
  const cf = await startMailboxServer({ worker: await loadUmzugWorker({ signatur: sig.raw, verschluesselung: enc.raw }) });
  const pages = await startServer({ mailboxUrl: cf.url });
  const front = await startFront(pages.url);
  cf.env.ALLOWED_ORIGINS = front.origin;
  const web = { url: front.url };
  const devices = [];
  const open = async () => {
    const d = await device();
    devices.push(d);
    return d;
  };
  let own = null;
  try {
    const mailbox = await createTeacherMailbox();
    const state = sampleState({ mailbox, classes: [{ id: '5a', grade: 5, letter: 'a', codesGenerated: true, students: [kid(5, 'a', 'Anna', 'Beck'), kid(5, 'a', 'Ben', 'Ott')] }] });
    const link = eventLink(state, '5a');
    const parentUrl = web.url + link.slice(link.indexOf('#'));

    // ---------- vorher (GitHub Pages + Cloudflare): Lehrkraft richtet die Cloud-Sicherung ein, Familie Beck sendet ----------
    const a = await open();
    await seedWithoutSession(a.page, web, state);
    await fillLogin(a.page, web);
    await a.page.locator(tid('cloud-setup-dialog')).waitFor(SLOW);
    await fillNewPassword(a.page, 'cloud-setup', PASSWORD);
    await a.page.click(tid('cloud-setup-submit'));
    await waitHash(a.page, '#/lehrkraft/klassen');
    await waitIndicator(a.page, 'ok');
    const pagesConfig = await a.page.evaluate(() => import('/js/config.js').then((m) => ({ own: m.OWN_SERVICE, url: m.MAILBOX_URL })));
    assert.deepEqual(pagesConfig, { own: false, url: cf.url }, 'vorher: der Dienst bei Cloudflare');

    const beck = await open();
    await beck.page.goto(parentUrl);
    await beck.page.fill(tid('parent-firstname'), 'Anna');
    await beck.page.fill(tid('parent-lastname'), 'Beck');
    await beck.page.fill(tid('parent-code'), studentCode(5, 'a', T_CODE, 'Anna', 'Beck'));
    await beck.page.click(tid('parent-login'));
    await beck.page.click(slot('2026-11-12', '14:00'));
    await beck.page.click(tid('parent-submit'));
    await beck.page.locator(tid('parent-sent-ok')).waitFor();

    // Familie Ott öffnet den Link schon jetzt und markiert Zeiten – gesendet wird erst während des Einfrierens
    const ott = await open();
    await ott.page.goto(parentUrl);
    await ott.page.fill(tid('parent-firstname'), 'Ben');
    await ott.page.fill(tid('parent-lastname'), 'Ott');
    await ott.page.fill(tid('parent-code'), studentCode(5, 'a', T_CODE, 'Ben', 'Ott'));
    await ott.page.click(tid('parent-login'));
    for (const t of ['15:00', '15:10']) await ott.page.click(slot('2026-11-12', t));

    // ---------- Einfrieren (2 Stunden, wie der Auftrag): Schreiben bei Cloudflare → 503 ----------
    const client = createClient({ source: cf.url, privateKey: sig.privateKey, waits: [10] });
    await abholenEinfrieren({ client, bis: String(Date.now() + 2 * 3600e3) });

    await addClass(a.page, '6b');
    await waitIndicator(a.page, 'offline');
    assert.equal(flat(await a.page.textContent('.cloud-indicator-text')), 'Cloud nicht erreichbar – wird nachgeholt');
    assert.ok(a.responses.some((r) => r.startsWith(`503 PUT ${cf.url}/v1/sync/`)), 'Cloudflare: eingefroren');

    await ott.page.click(tid('parent-submit'));
    const sendError = ott.page.locator('.parent-send-error-title');
    await sendError.waitFor();
    const alertText = flat(await sendError.locator('xpath=../..').innerText());
    assert.match(alertText, /Ihre Rückmeldung konnte gerade nicht übermittelt werden\./);
    assert.match(alertText, /Der digitale Briefkasten ist gerade gestört\./);
    assert.equal(await ott.page.locator(tid('parent-retry')).count(), 1, '„Erneut versuchen“');
    assert.equal(await ott.page.locator(tid('parent-fallback')).count(), 1, '„Stattdessen per E-Mail senden“');
    assert.ok(ott.responses.includes(`503 POST ${cf.url}/v1/boxes/${mailbox.id}/messages`));

    // ---------- Umzug: Stand und Seiten abholen (nur Signatur-Schlüssel), einspielen (Entschlüsselungs- und Server-Schlüssel) ----------
    const dir = tmpDir('pd-umzug-e2e-');
    const ordner = path.join(dir, 'umzug');
    fs.mkdirSync(ordner, { mode: 0o750 });
    assert.equal((await abholenStand({ client, ordner })).eingefroren, true);
    await abholenSeiten({ client, ordner });
    const keyFile = path.join(dir, 'verschluesselung.pem');
    fs.writeFileSync(keyFile, enc.pem, { mode: 0o600 });
    const dataDir = path.join(dir, 'daten');
    fs.mkdirSync(dataDir, { mode: 0o700 });
    const keys = freshKeys();
    const values = valuesOf(keys);
    const standFile = path.join(ordner, 'stand.json');
    const report = await einspielen({ standFile, seitenDir: path.join(ordner, 'seiten'), keyFile, dataDir, values });
    assert.equal(report.ergebnis, 'ok', report.meldung);
    assert.deepEqual(report.tabellen.messages, { stand: 1, abgeholt: 1, eingespielt: 1 });
    assert.equal(report.tabellen.backups.eingespielt, 1);
    fs.renameSync(path.join(dataDir, NEW_DB), path.join(dataDir, 'db.sqlite'));
    assert.equal((await pruefen({ dataDir, values, standFile })).ok, true);

    // eigener Server: gebaute Seite und Dienst unter einer Adresse; Cloudflare bleibt dauerhaft eingefroren; Umschalten
    const site = path.join(dir, 'public');
    const built = await runNode([BUILD, '--ziel', site, '--stand', randomBytes(20).toString('hex')]);
    assert.equal(built.code, 0, built.err);
    own = await startService(dataDir, writeEnv(path.join(dir, 'parentsday.env'), keys), { statisch: site });
    await abholenEinfrieren({ client, bis: 'dauerhaft' });
    front.switchTo(own.url);
    const health = await (await fetch(`${front.origin}/v1/health`)).json();
    assert.equal(health.protection, 1, 'vorne antwortet jetzt der eigene Server');

    // ---------- offene Tabs: bleiben bis zum Neuladen bei der alten Adresse ----------
    const markA = a.requests.length;
    const markOtt = ott.requests.length;
    await ott.page.click(tid('parent-retry'));
    await ott.page.locator('.parent-send-error-title', { hasText: 'Leider hat es wieder nicht geklappt.' }).waitFor();
    await a.page.click(tid('cloud-indicator-action')); // „Erneut versuchen“
    await waitUntil(() => a.responses.filter((r) => r.startsWith(`503 PUT ${cf.url}/v1/sync/`)).length >= 2, 'Gerät der Lehrkraft versucht es nicht erneut bei Cloudflare');
    await waitIndicator(a.page, 'offline');
    for (const [d, mark, label] of [
      [ott, markOtt, 'Eltern'],
      [a, markA, 'Lehrkraft'],
    ]) {
      const calls = apiCalls(since(d.requests, mark));
      assert.ok(calls.length > 0, `${label}: hat es erneut versucht`);
      assert.deepEqual(calls.filter((r) => !r.includes(`${cf.url}/v1/`)), [], `${label}: der offene Tab spricht weiter mit Cloudflare`);
    }

    // ---------- Neuladen: eigener Server, derselbe Speicher im Browser ----------
    const before = await readState(a.page);
    assert.deepEqual(before.classes.map((c) => c.id), ['5a', '6b']);
    const pending = (await readCloud(a.page)).config;
    assert.deepEqual({ version: pending.version, dirty: pending.dirty }, { version: 1, dirty: true }, 'die Klasse 6b wartet auf das Hochladen');
    const markA2 = a.requests.length;
    const fetched = a.page.waitForResponse((r) => r.url() === `${front.origin}/v1/boxes/${mailbox.id}/messages` && r.request().method() === 'GET', SLOW);
    await a.page.reload();
    const ownConfig = await a.page.evaluate(() => import('/js/config.js').then((m) => ({ own: m.OWN_SERVICE, url: m.MAILBOX_URL })));
    assert.deepEqual(ownConfig, { own: true, url: front.origin }, 'nach dem Neuladen: der Dienst unter derselben Adresse');
    // ohne Passwort: die gespeicherten Schlüssel passen zu den umgezogenen Kennungen – und die Klasse 6b wird hochgeladen
    await waitUntil(
      async () => {
        const c = (await readCloud(a.page)).config;
        return c && c.version >= 2 && !c.dirty;
      },
      'Die Änderung aus der Zeit des Einfrierens wurde nicht hochgeladen',
      60000,
    );
    await waitIndicator(a.page, 'ok');
    assert.equal(await a.page.locator(tid('cloud-unlock-dialog')).count(), 0, 'kein Passwort nötig');
    // die umgezogene Rückmeldung kommt vom eigenen Server und öffnet sich mit dem Schlüssel der Lehrkraft
    const migrated = await (await fetched).json();
    assert.equal(migrated.messages.length, 1);
    assert.equal((await decryptForTeacher(mailbox.privateKey, migrated.messages[0])).lastName, 'Beck');
    await a.page.locator(tid('class-tile-5a'), { hasText: '1 von 2 Rückmeldungen' }).waitFor(SLOW);
    assert.deepEqual(await tiles(a.page), ['5a', '6b']);

    // Familie Ott: Neuladen – die markierten Zeiten sind noch da und gehen jetzt an den eigenen Server
    const markOtt2 = ott.requests.length;
    await ott.page.reload();
    await ott.page.locator(tid('parent-submit')).waitFor();
    await ott.page.click(tid('parent-submit'));
    await ott.page.locator(tid('parent-sent-ok'), { hasText: 'Ihre Rückmeldung ist bei Anna Meier angekommen.' }).waitFor();
    assert.ok(ott.responses.includes(`201 POST ${front.origin}/v1/boxes/${mailbox.id}/messages`), 'angenommen vom eigenen Server');

    // Lehrkraft: Neuladen ruft wieder ab – beide Rückmeldungen
    await a.page.reload();
    await a.page.locator(tid('class-tile-5a'), { hasText: '2 von 2 Rückmeldungen' }).waitFor(SLOW);
    await waitIndicator(a.page, 'ok');
    const after = await readState(a.page);
    const ben = after.classes[0].students.find((s) => s.firstName === 'Ben');
    assert.deepEqual(ben.response.availability['2026-11-12'], [['15:00', '15:20']]);

    // Neues Gerät: mit dem Passwort – der umgezogene Stand samt der Klasse aus der Zeit des Einfrierens
    const b = await open();
    await fillLogin(b.page, web);
    await unlockWith(b.page, PASSWORD);
    await waitHash(b.page, '#/lehrkraft/klassen');
    await waitIndicator(b.page, 'ok');
    assert.deepEqual(await tiles(b.page), ['5a', '6b']);

    // nach dem Neuladen nur noch die eine Adresse
    for (const [d, mark, label] of [
      [a, markA2, 'Lehrkraft'],
      [ott, markOtt2, 'Eltern'],
      [b, 0, 'neues Gerät'],
    ]) {
      const foreign = since(d.requests, mark).filter((r) => !r.split(' ')[1].startsWith(`${front.origin}/`));
      assert.deepEqual(foreign, [], `${label}: nach dem Neuladen nur noch Anfragen an dieselbe Adresse`);
    }
    // Konsolenfehler: nur die 503 aus der Zeit des Einfrierens
    assertClean(a, 'Lehrkraft', STATUS(503));
    assertClean(ott, 'Eltern', STATUS(503));
    assertClean(beck, 'Eltern Beck');
    assertClean(b, 'neues Gerät');
  } finally {
    for (const d of devices) await d.browser.close().catch(() => {});
    if (own) assert.equal(await own.stop(), 0, own.output());
    await front.close();
    await pages.close();
    await cf.close();
    cleanupDirs();
  }
});
