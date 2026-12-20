# ParentsDay

Portal, mit dem Lehrkräfte die Termine für den Elternsprechtag mit den Eltern abstimmen. Web-App ohne Framework und ohne
Build-Schritt für den Browser (`index.html`, ES-Module in `js/`, `css/`). Dazu der Dienst für digitalen Briefkasten und
Cloud-Sicherung, `worker/briefkasten.js`: **heute** ein Cloudflare Worker, **künftig** auf dem eigenen IONOS-Server der Lehrkraft
(Node-Laufzeit in `server/`, Umzug nach der Unterricks-Umstellung). Die Adresse bleibt https://parentsday.janrickmer.de.

## Wo steht was

- `README.md` – Überblick, Ablauf, Veröffentlichen · `docs/ANFORDERUNGEN.md` – Entscheidungen der Lehrkraft ·
  `docs/ARCHITEKTUR.md` – Aufbau, Datenmodell, Datenfluss (groß, gezielt lesen) · `docs/BRIEFKASTEN.md` – Betrieb bei
  Cloudflare bis zum Umzug · `docs/SERVER.md` – eigener Server: Laufzeit, Verschlüsselung, Ausrollen, Umzug, Zurück
- `PRODUCT.md` und `DESIGN.md` gelten für alles Sichtbare.

## Regeln

1. **Jeder Push auf `claude/parentsday-portal-qwf6m6` ist sofort live** (GitHub Pages veröffentlicht diesen Standard-Branch –
   das ganze Repository). Nach grünen Tests rückt `.github/workflows/ausrollen.yml` den Branch `server` auf denselben Commit
   vor; den holt der eigene Server, sobald ParentsDay dort eingetragen ist. Nur pushen, was getestet ist.
2. **Nie force-pushen** – weder auf den Pages-Branch noch auf `server`. `server` bewegt nur der Workflow, nie eine Sitzung;
   der Server verwirft jeden Stand, der kein Nachfahre des laufenden ist.
3. **Server-Code braucht die Freigabe der Lehrkraft:** Sobald der Server läuft, warten Änderungen unter `server/`, `worker/`,
   `package.json` und `package-lock.json` auf ihre Freigabe auf `https://system.unterricks.de/freigabe/` (Freigabe-Passwort).
   Nenne ihr die Stand-Kennung (die ersten 12 Zeichen des Commits) und beende deinen Zug – das ist keine Rückfrage.
   Änderungen nur an der Seite gehen von selbst online. Solange Cloudflare läuft, muss sie eine geänderte
   `worker/briefkasten.js` außerdem dort einfügen: Nenne ihr den Link auf genau diesen Commit
   (`https://github.com/janrickmer/Parents-day/blob/<40 Zeichen>/worker/briefkasten.js`), nie den Branch.
4. **Datenbank-Schema nur additiv:** neue Tabellen und Spalten ja; nie umbenennen, löschen oder umdeuten. Gespeicherte
   Formate (versiegelte Werte `s1.…`, HMAC-Kennungen) ändern sich nur mit einem Umwandlungsbefehl in `server/tool.mjs`.
5. **Kompatibel mit dem vorigen Stand:** Eine neue Fassung muss die Datenbank öffnen, die die vorige (Branch `server`)
   geschrieben hat – `tests/unit/server-compat.test.mjs`. Der Dienst prüft beim Start jeden versiegelten Wert und startet
   sonst nicht; der Server rollt dann zurück.
6. **`worker/briefkasten.js` bleibt eine einzige Datei ohne `import`** (die Lehrkraft fügt sie bei Cloudflare ein). Ohne
   `env.PROTECTION` muss sie sich genau wie bisher verhalten. Die Konstanten `UMZUG_*` bleiben leer, bis das Umzugspaket sie setzt.
7. **`server/` nutzt nur `node:*`-Module** (und `../worker/briefkasten.js`). Keine npm-Abhängigkeiten – der Server baut ohne npm
   und ohne Netz; `dependencies` gibt es nicht.
8. **Datenschutztexte im Gleichschritt mit den Datenflüssen:** Wer ändert, was gespeichert, gezählt oder übertragen wird oder
   wie lange, passt im selben Commit `impressum.html` (Abschnitte `dienst:github` und `dienst:eigen`), `js/views/privacy.js`
   und `docs/BRIEFKASTEN.md` bzw. `docs/SERVER.md` an.
9. **Keine echten Daten in Tests und kein Netz:** Tests laufen nur gegen 127.0.0.1 (`tests/e2e/helpers.mjs`,
   `tests/e2e/mailbox-server.mjs`), nie gegen `*.workers.dev` oder den Server. Schlüssel in Tests sind Wegwerf-Schlüssel,
   Namen sind erfunden.
10. **Keine Geheimnisse** im Chat, im Repository oder in Actions-Protokollen (alles öffentlich). Die Schlüssel des Servers erzeugt
    die Systemebene selbst; Passwörter tippt die Lehrkraft nur auf system.unterricks.de bzw. in ParentsDay.
11. Oberfläche deutsch, Sie-Form, „ParentsDay“ mit großem D; Kommentare deutsch. Die Content-Security-Policy bleibt streng
    (keine Inline-Skripte oder -Stile, keine fremden Quellen).
12. Nie einen Test abschalten oder überspringen, um grün zu werden.

## Befehle

- `npm test` – Unit-Tests (einige Sekunden) · `LANG=C.UTF-8 npm run test:e2e` – Browser-Tests (rund 8 Minuten); einzeln:
  `LANG=C.UTF-8 node --test tests/e2e/<datei>.test.mjs`
- `npm run build` – Seite für den eigenen Server nach `public/` · `npm start` – danach lokal mit Dienst auf
  http://localhost:8080 (Daten und Wegwerf-Schlüssel in `.daten/`)
