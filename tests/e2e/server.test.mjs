// Browser-Test: die Seite so, wie sie auf dem eigenen Server läuft – gebaut mit server/build.mjs (Markierung
// „parentsday-dienst“, connect-src 'self', Impressum mit den Abschnitten für den eigenen Server) und ausgeliefert von
// server/start.mjs (--statisch), der /v1 unter derselben Adresse beantwortet (startServer({ mode: 'eigen' })).
// Geprüft: Gesundheit und Kopfzeilen, Briefkasten über dieselbe Adresse (Eltern über den QR-Link, Abruf durch die Lehrkraft),
// Cloud-Sicherung einrichten und abgleichen, Datenbank nur versiegelt bzw. als HMAC, Datenschutz-Hinweise und Impressum mit
// den Texten für den eigenen Server – und dass GitHub Pages (Vorgabe von startServer) unverändert die bisherigen Texte und
// den Dienst bei Cloudflare zeigt. Alles lokal; keine Anfrage verlässt 127.0.0.1.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer, launch, seedTeacher, sampleState, SAMPLE_TEACHER, ROOT } from './helpers.mjs';
import { startMailboxServer } from './mailbox-server.mjs';
import { deviceWithCloud, deviceUnlocked, addClass, tiles, refocus, waitIndicator, waitUntil, keysOf, rowId, assertClean, flat, SLOW, TEST_TIMEOUT } from './cloud-helpers.mjs';
import { createTeacherMailbox, decryptForTeacher } from '../../js/core/mailbox.js';
import { eventLink } from '../../js/core/transport.js';
import { studentCode } from '../../js/core/codes.js';
import { createProtection } from '../../server/protection.mjs';
import { MARKER } from '../../server/build.mjs';
import * as pagesConfig from '../../js/config.js';

// Ohne UTF-8-Locale ersetzt Chromium unter Linux Dateinamen mit Umlauten durch „download“.
if (!process.env.LC_ALL && !/utf-?8/i.test(process.env.LANG || '')) process.env.LANG = 'C.UTF-8';

const tid = (id) => `[data-testid="${id}"]`;
const T_CODE = SAMPLE_TEACHER.teacherCode;
const WORKERS_DEV = 'https://parentsday-briefkasten.feindt.workers.dev';
const slot = (date, time) => tid(`slot-${date}-${time}`);

function kid(grade, letter, firstName, lastName) {
  return { id: `${grade}${letter}-${firstName}`, firstName, lastName, code: studentCode(grade, letter, T_CODE, firstName, lastName), response: null, appointment: null };
}

/** Browser, der jede Anfrage mitschreibt */
async function device(opts) {
  const d = await launch(opts);
  d.requests = [];
  d.context.on('request', (req) => d.requests.push(`${req.method()} ${req.url()}`));
  return d;
}

/** Alle Anfragen eines Geräts gingen an `origin` (keine fremden Server, kein workers.dev) */
function assertOnlyOrigin(d, origin, label) {
  const foreign = d.requests.filter((r) => !r.split(' ')[1].startsWith(`${origin}/`));
  assert.deepEqual(foreign, [], `${label}: Anfragen an andere Adressen`);
}

/** Datenbank des Servers lesen (nur lesend, während er läuft) */
function readDb(web, sql, ...params) {
  const db = new DatabaseSync(path.join(web.dataDir, 'db.sqlite'), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return db.prepare(sql).all(...params).map((r) => ({ ...r }));
  } catch (err) {
    if (/no such table/.test(String(err?.message))) return []; // Tabelle gibt es noch nicht
    throw err;
  } finally {
    db.close();
  }
}

/** Sichtbarer Text einer HTML-Datei ohne Kommentare und Tags (so, wie ihn ein Browser zeigt – grob) */
function visibleText(html) {
  return flat(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&'),
  );
}

test('Eigener Server: Gesundheit, Stand, Kopfzeilen und nur die gebaute Seite', async () => {
  const web = await startServer({ mode: 'eigen' });
  try {
    const health = await fetch(`${web.origin}/v1/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, service: 'ParentsDay-Briefkasten', version: 5, sync: 3, protection: 1, stand: web.stand });

    const version = await fetch(`${web.origin}/version.json`);
    assert.equal(version.status, 200);
    assert.deepEqual(await version.json(), { stand: web.stand });

    const index = await fetch(web.url);
    assert.equal(index.status, 200);
    assert.equal(index.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(index.headers.get('content-security-policy'), "connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
    assert.equal(index.headers.get('x-frame-options'), 'DENY');
    assert.equal(index.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(index.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
    assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
    const html = await index.text();
    assert.equal(html.split(MARKER).length, 2, 'genau eine Markierung');
    assert.match(html, /<meta charset="utf-8" \/>\n\s*<meta name="parentsday-dienst" content="eigen" \/>/);
    assert.match(html, /connect-src 'self';/);
    assert.ok(!html.includes('workers.dev;'), 'connect-src ohne workers.dev');

    const js = await fetch(`${web.origin}/js/config.js`);
    assert.equal(js.status, 200);
    assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8');

    // Nur die gebaute Seite: kein Server-Code, keine Werkzeugdateien, keine Bilddaten-JSON
    for (const p of ['/server/start.mjs', '/worker/briefkasten.js', '/package.json', '/docs/BRIEFKASTEN.md', '/tests/e2e/helpers.mjs', '/img/start/flur.webp.json', '/CNAME', '/.git/config']) {
      const res = await fetch(`${web.origin}${p}`);
      assert.equal(res.status, 404, `${p} wird nicht ausgeliefert`);
      assert.match(await res.text(), /Seite nicht gefunden/, `${p}: Fehlerseite 404.html`);
    }
    assert.equal((await fetch(`${web.origin}/img/start/flur.webp`)).status, 200);
    // unbekannter Weg unter /v1 geht an den Dienst (JSON), nicht an die Seite
    const api = await fetch(`${web.origin}/v1/gibt-es-nicht`);
    assert.equal(api.status, 404);
    assert.match(api.headers.get('content-type'), /application\/json/);
  } finally {
    await web.close();
  }
});

test('Eigener Server: Eltern senden über den QR-Link, die Lehrkraft ruft ab – alles über dieselbe Adresse, gespeichert nur versiegelt', { timeout: TEST_TIMEOUT }, async () => {
  const web = await startServer({ mode: 'eigen' });
  const parent = await device();
  const teacher = await device();
  try {
    const protection = await createProtection(web.keys);
    const mailbox = await createTeacherMailbox();
    const state = sampleState({ mailbox, classes: [{ id: '5a', grade: 5, letter: 'a', codesGenerated: true, students: [kid(5, 'a', 'Anna', 'Beck')] }] });

    // ---------- Eltern: QR-Link (auf den Testserver umgeschrieben) → Zeiten → Absenden ----------
    const link = eventLink(state, '5a');
    const { page } = parent;
    await page.goto(web.url + link.slice(link.indexOf('#')));
    await page.waitForSelector(tid('parent-firstname'));
    const config = await page.evaluate(() => import('/js/config.js').then((m) => ({ own: m.OWN_SERVICE, url: m.MAILBOX_URL })));
    assert.deepEqual(config, { own: true, url: web.origin }, 'Markierung erkannt: der Dienst unter derselben Adresse');
    await page.fill(tid('parent-firstname'), 'Anna');
    await page.fill(tid('parent-lastname'), 'Beck');
    await page.fill(tid('parent-code'), studentCode(5, 'a', T_CODE, 'Anna', 'Beck'));
    await page.click(tid('parent-login'));
    await page.waitForSelector(slot('2026-11-12', '14:00'));
    for (const t of ['14:00', '14:10']) await page.click(slot('2026-11-12', t));
    await page.click(tid('parent-submit'));
    await page.locator(tid('parent-sent-ok'), { hasText: 'Ihre Rückmeldung ist bei Anna Meier angekommen.' }).waitFor();
    assert.ok(parent.requests.some((r) => r === `POST ${web.origin}/v1/boxes/${mailbox.id}/messages`), 'eingeworfen unter derselben Adresse');

    // ---------- Datenbank: Kennung nur als HMAC, Inhalt versiegelt (und darin nur der Geheimtext der Eltern) ----------
    const messages = readDb(web, 'SELECT id, box_id, body FROM messages');
    assert.equal(messages.length, 1);
    const box = await protection.idx('msgbox', mailbox.id);
    assert.equal(messages[0].box_id, box);
    assert.notEqual(messages[0].box_id, mailbox.id);
    assert.match(messages[0].body, /^s1\./);
    const stored = JSON.parse(await protection.unseal(messages[0].body, `msg|${box}|${messages[0].id}`));
    const payload = await decryptForTeacher(mailbox.privateKey, stored);
    assert.equal(payload.lastName, 'Beck');
    assert.deepEqual(payload.availability, { '2026-11-12': [['14:00', '14:20']], '2026-11-13': [] });

    // ---------- Lehrkraft: Klassenübersicht ruft den Briefkasten automatisch ab ----------
    await seedTeacher(teacher.page, web.url, state);
    await teacher.page.goto(`${web.url}#/lehrkraft/klassen`);
    await teacher.page.locator(tid('class-tile-5a'), { hasText: '1 von 1 Rückmeldung' }).waitFor(SLOW);
    const saved = await teacher.page.evaluate((c) => JSON.parse(localStorage.getItem(`parentsday.teacher.${c}`)), T_CODE);
    assert.deepEqual(saved.classes[0].students[0].response.availability, payload.availability);
    assert.ok(teacher.requests.some((r) => r === `GET ${web.origin}/v1/boxes/${mailbox.id}/messages`), 'abgerufen unter derselben Adresse');

    // Verzeichniseintrag für den Termin-Schlüssel: Kennungen als HMAC (andere Kennung als bei den Rückmeldungen), Inhalt versiegelt
    const directory = await waitUntil(() => {
      const rows = readDb(web, 'SELECT dir_id, box_id, body FROM directory');
      return rows.length ? rows : null;
    }, 'Verzeichniseintrag fehlt');
    assert.equal(directory.length, 1);
    assert.equal(directory[0].box_id, await protection.idx('dirbox', mailbox.id));
    assert.notEqual(directory[0].box_id, box, 'Briefkasten und Verzeichnis lassen sich nicht verknüpfen');
    assert.match(directory[0].body, /^s1\./);
    const entry = JSON.parse(await protection.unseal(directory[0].body, `dir|${directory[0].dir_id}`));
    assert.ok(entry.iv && entry.ct, 'darin nur der im Browser verschlüsselte Eintrag');

    // Keine Klartext-Kennung, kein Name in der Datenbankdatei
    await waitUntil(async () => {
      const files = await Promise.all(['db.sqlite', 'db.sqlite-wal'].map((f) => fs.readFile(path.join(web.dataDir, f)).catch(() => Buffer.alloc(0))));
      const bytes = Buffer.concat(files).toString('latin1');
      return !bytes.includes(mailbox.id) && !bytes.includes('Beck') && !bytes.includes(T_CODE);
    }, 'Klartext in der Datenbank');

    for (const [d, label] of [
      [parent, 'Eltern'],
      [teacher, 'Lehrkraft'],
    ]) {
      assertOnlyOrigin(d, web.origin, label);
      assert.deepEqual(d.errors, [], `${label}: Konsolenfehler`);
    }
  } finally {
    await parent.browser.close();
    await teacher.browser.close();
    await web.close();
  }
});

test('Eigener Server: Cloud-Sicherung einrichten und auf einem zweiten Gerät abgleichen – gespeichert nur versiegelt', { timeout: TEST_TIMEOUT }, async () => {
  const web = await startServer({ mode: 'eigen' });
  const devices = [];
  const s = {
    web,
    async open(opts) {
      const d = await device(opts);
      devices.push(d);
      return d;
    },
  };
  try {
    const protection = await createProtection(web.keys);
    const a = await deviceWithCloud(s, { classes: ['5a'] });
    const b = await deviceUnlocked(s);
    assert.deepEqual(await tiles(b.page), ['5a'], 'Stand aus der Cloud-Sicherung');

    // Änderung auf Gerät B erreicht Gerät A
    await addClass(b.page, '6b');
    await waitIndicator(b.page, 'ok');
    await waitUntil(async () => {
      await refocus(a.page);
      const list = await tiles(a.page);
      return list.includes('6b') ? list : null;
    }, 'Gerät A erhält den neuen Stand nicht', 60000);

    // Datenbank: Sicherung unter HMAC der bisherigen Kennung, Geräte und Daten versiegelt
    const k = await keysOf(a.page);
    const rows = readDb(web, 'SELECT id, auth_hash, admin_hash, devices, version, writer FROM backups');
    assert.equal(rows.length, 1);
    const id = await protection.idx('cloud', rowId(k));
    assert.equal(rows[0].id, id);
    assert.notEqual(rows[0].id, rowId(k));
    assert.ok(rows[0].version >= 2);
    assert.match(rows[0].devices, /^s1\./);
    assert.equal(JSON.parse(await protection.unseal(rows[0].devices, `dev|${id}`)).length, 2, 'zwei Geräte eingetragen');
    const chunks = readDb(web, 'SELECT idx, data FROM backup_chunks WHERE backup_id = ?', id);
    assert.ok(chunks.length >= 1);
    for (const c of chunks) {
      assert.match(c.data, /^s1\./);
      await protection.unseal(c.data, `chunk|${id}|${c.idx}|${rows[0].writer}`);
    }
    // Zähler ohne Klartext-who
    for (const r of readDb(web, 'SELECT key FROM cloud_limits')) assert.ok(!r.key.includes(k.who), 'who nur als HMAC');

    for (const [d, label] of [
      [a, 'Gerät A'],
      [b, 'Gerät B'],
    ]) {
      assertOnlyOrigin(d, web.origin, label);
      assertClean(d, label);
    }
  } finally {
    for (const d of devices) await d.browser.close().catch(() => {});
    await web.close();
  }
});

test('Eigener Server: Datenschutz-Hinweise und Impressum nennen den eigenen Server bei IONOS', async () => {
  const web = await startServer({ mode: 'eigen' });
  const d = await device();
  try {
    const { page } = d;
    await page.goto(`${web.url}#/datenschutz`);
    await page.getByRole('heading', { level: 1, name: 'Datenschutz-Hinweise' }).waitFor();
    const privacy = flat(await page.locator('main').innerText());
    assert.doesNotMatch(privacy, /Cloudflare|GitHub|USA/);
    assert.match(privacy, /beim Dienst auf dem Server dieser Seite abgelegt/);
    assert.match(privacy, /diese Zähler werden spätestens 26 Stunden nach dem letzten Versuch gelöscht/);
    assert.match(privacy, /über den Dienst auf dem Server dieser Seite zur Lehrkraft übertragen/);
    assert.match(privacy, /ein Zugriffsprotokoll wird nicht geführt/);
    const server = flat(await page.locator(tid('privacy-server')).innerText());
    assert.match(server, /eigenen Server des Betreibers, den er bei der IONOS SE in Deutschland gemietet hat/);
    assert.match(server, /verschlüsselt der Dienst alles, was er speichert, noch einmal/);
    assert.match(server, /nicht aber gegen jemanden, der den ganzen Server übernimmt/);
    assert.match(server, /spätestens 26 Stunden/);
    assert.match(server, /Gelöschte Rückmeldungen, Einträge und Cloud-Sicherungen können darin noch bis zu vier Wochen enthalten sein/);
    assert.match(privacy, /Verbindungen zu anderen Servern gibt es nicht/);

    await page.goto(`${web.url}impressum.html`);
    await page.getByRole('heading', { level: 1, name: 'Impressum & Datenschutz' }).waitFor();
    const impressum = flat(await page.locator('main').innerText());
    assert.doesNotMatch(impressum, /Cloudflare|GitHub|workers\.dev|USA|Data Privacy Framework/);
    assert.match(impressum, /2\. Aufruf der Website \(eigener Server bei IONOS\)/);
    assert.match(impressum, /IONOS SE, Elgendorfer Str\. 57, 56410 Montabaur, Deutschland/);
    assert.match(impressum, /Auftragsverarbeitung nach Art\. 28 DSGVO/);
    assert.match(impressum, /Ein Zugriffsprotokoll wird nicht geführt/);
    assert.match(impressum, /4\. Digitaler Briefkasten und Cloud-Sicherung \(eigener Server\)/);
    assert.match(impressum, /Verschlüsselte Speicherung: Zusätzlich zur Verschlüsselung im Browser/);
    assert.match(impressum, /Diese Zähler werden spätestens 26 Stunden nach dem letzten Versuch gelöscht/);
    assert.match(impressum, /können darin noch bis zu vier Wochen enthalten sein/);
    assert.match(impressum, /beim Dienst auf dem Server dieser Seite ab \(Abschnitt 4\)/);
    assert.match(impressum, /Stand: Dezember 2026/);
    // Abschnitte zählen wie bisher 1–7, jede Überschrift genau einmal
    const headings = await page.locator('main h3').allInnerTexts();
    assert.deepEqual(headings.map((h) => h.split('.')[0]), ['1', '2', '3', '4', '5', '6', '7']);
    assertOnlyOrigin(d, web.origin, 'Seite');
    assert.deepEqual(d.errors, []);
  } finally {
    await d.browser.close();
    await web.close();
  }
});

test('GitHub Pages (Vorgabe von startServer): unverändert die bisherigen Texte und der Dienst bei Cloudflare', async () => {
  // Ohne Browser: der Stand im Repository – ohne Markierung, mit workers.dev
  assert.equal(pagesConfig.OWN_SERVICE, false);
  assert.equal(pagesConfig.MAILBOX_URL, WORKERS_DEV);
  const rawIndex = await fs.readFile(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(!/name="parentsday-dienst"/.test(rawIndex), 'index.html im Repository ohne Markierung');
  assert.match(rawIndex, new RegExp(`connect-src 'self' ${WORKERS_DEV.replace(/\./g, '\\.')};`));
  const rawImpressum = visibleText(await fs.readFile(path.join(ROOT, 'impressum.html'), 'utf8'));
  assert.match(rawImpressum, /parentsday-briefkasten\.feindt\.workers\.dev/);
  assert.doesNotMatch(rawImpressum, /IONOS|26 Stunden|vier Wochen/);

  const mb = await startMailboxServer();
  const web = await startServer({ mailboxUrl: mb.url });
  mb.env.ALLOWED_ORIGINS = new URL(web.url).origin;
  const d = await device();
  try {
    const { page } = d;
    await page.goto(`${web.url}#/datenschutz`);
    await page.getByRole('heading', { level: 1, name: 'Datenschutz-Hinweise' }).waitFor();
    const config = await page.evaluate(() => import('/js/config.js').then((m) => ({ own: m.OWN_SERVICE, url: m.MAILBOX_URL })));
    assert.deepEqual(config, { own: false, url: mb.url }, 'ohne Markierung gilt CLOUDFLARE_URL (im Test auf den lokalen Dienst umgeschrieben)');
    const privacy = flat(await page.locator('main').innerText());
    assert.match(privacy, /und so beim Dienst bei Cloudflare abgelegt/);
    assert.match(privacy, /diese Zähler werden spätestens drei Tage nach dem letzten Versuch gelöscht/);
    assert.match(privacy, /über einen Dienst bei Cloudflare zur Lehrkraft übertragen/);
    assert.match(privacy, /Cloudflare kann den Inhalt nicht lesen/);
    assert.match(privacy, /Verbindungen zu einem anderen Dienst gibt es nur zum Dienst für den digitalen Briefkasten und die Cloud-Sicherung/);
    assert.doesNotMatch(privacy, /IONOS|26 Stunden|vier Wochen|Zugriffsprotokoll/);
    assert.equal(await page.locator(tid('privacy-server')).count(), 0);

    await page.goto(`${web.url}impressum.html`);
    await page.getByRole('heading', { level: 1, name: 'Impressum & Datenschutz' }).waitFor();
    const impressum = flat(await page.locator('main').innerText());
    assert.match(impressum, /2\. Aufruf der Website \(GitHub Pages\)/);
    assert.match(impressum, /4\. Digitaler Briefkasten und Cloud-Sicherung \(Cloudflare\)/);
    assert.match(impressum, /Cloudflare Workers und D1-Datenbank; parentsday-briefkasten\.feindt\.workers\.dev/);
    assert.match(impressum, /diese Zähler werden spätestens drei Tage nach dem letzten Versuch gelöscht/);
    assert.match(impressum, /für Daten bei GitHub oder anderen Anbietern wenden Sie sich bitte an diese/);
    assert.match(impressum, /Stand: Oktober 2026/);
    assert.doesNotMatch(impressum, /IONOS|26 Stunden|vier Wochen|Dezember 2026|dienst:/);
    const headings = await page.locator('main h3').allInnerTexts();
    assert.deepEqual(headings.map((h) => h.split('.')[0]), ['1', '2', '3', '4', '5', '6', '7']);
    assert.deepEqual(
      d.requests.filter((r) => /workers\.dev/.test(r)),
      [],
    );
    assert.deepEqual(d.errors, []);
  } finally {
    await d.browser.close();
    await web.close();
    await mb.close();
  }
});
