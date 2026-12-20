# ParentsDay auf dem eigenen Server

Diese Unterlage richtet sich an alle, die ParentsDay pflegen – auch an Claude-Sitzungen. Sie beschreibt, wie ParentsDay auf dem
eigenen IONOS-Server der Lehrkraft läuft, wie die Daten dort verschlüsselt sind und wie der Umzug von Cloudflare abläuft.

**Stand heute (Dezember 2026):** Seite und Dienst laufen noch auf GitHub Pages und bei Cloudflare, so wie es
[`BRIEFKASTEN.md`](BRIEFKASTEN.md) beschreibt. Der Code für den eigenen Server liegt schon im Repository (`server/`, die
Server-Betriebsart in `worker/briefkasten.js`, die Workflows `ausrollen.yml` und `server-pruefen.yml`). Auf GitHub Pages und bei
Cloudflare ändert er nichts: Ohne die Markierung des Servers spricht die Seite weiter den Cloudflare-Dienst an, und ohne
`env.PROTECTION` verhält sich der Worker genau wie bisher.

**Die Seite der Systemebene** (Benutzer, Dienste, Caddy, Ausrollen, Sicherung, Aufträge, die Seite
`system.unterricks.de/programme/`) baut Unterricks in Abschnitt 2a seines Umbauplans („Weitere Programme auf dem Server“, Pakete
2a.H1–2a.H6), erst nach der Unterricks-Umstellung (Tor 2). Namen, Pfade und Aufträge auf dieser Seite sind hier der
Planungsstand; maßgeblich ist, was Unterricks dazu festlegt.

**Entscheidungen der Lehrkraft:**

1. ParentsDay zieht **nach** der Unterricks-Umstellung auf den Server; die ParentsDay-Seite wird schon jetzt gebaut.
2. Im Betrieb nutzt ParentsDay **nur ihren IONOS-Server**. Die Adresse https://parentsday.janrickmer.de bleibt.
3. Die Daten bei Cloudflare werden **übernommen** und danach dort gelöscht.
4. Die Daten auf dem Server sind so verschlüsselt, dass sie bei einem Datenleck nicht lesbar sind. Der Speicher im Browser
   bleibt, wie er ist.
5. Unterricks, ParentsDay und das Praktikumsportal laufen als **drei getrennte Programme** auf dem Server.
6. Neue Stände kommen **automatisch** auf den Server – mit **Freigabe für Server-Code**: Änderungen unter `server/`, `worker/`,
   `package.json` und `package-lock.json` warten auf ihre Freigabe, Änderungen nur an der Seite gehen von selbst.
7. **Mehr Schutz im Browser** gegen die Übernahme des ganzen Servers ist geplant – als eigenes Paket nach dem Umzug (siehe
   [unten](#geplant-mehr-schutz-im-browser-eigenes-paket-nach-dem-umzug)).
8. Keine Passwörter und Schlüssel im Chat, im Repository oder in Protokollen.

## Inhalt

1. [Überblick](#überblick)
2. [Laufzeit](#laufzeit)
3. [Seite und `/v1`](#seite-und-v1)
4. [Verschlüsselung](#verschlüsselung)
5. [Schlüssel und Schlüsselwechsel](#schlüssel-und-schlüsselwechsel)
6. [Sicherungen und Wiederherstellungsschlüssel](#sicherungen-und-wiederherstellungsschlüssel)
7. [Grenzen](#grenzen)
8. [Ausrollen](#ausrollen)
9. [Umzug und Umschalten](#umzug-und-umschalten)
10. [Zurück](#zurück)
11. [Was außerhalb von „nur dem IONOS-Server“ bleibt](#was-außerhalb-von-nur-dem-ionos-server-bleibt)
12. [Geplant: mehr Schutz im Browser](#geplant-mehr-schutz-im-browser-eigenes-paket-nach-dem-umzug)
13. [Entwicklung, Werkzeuge und Tests](#entwicklung-werkzeuge-und-tests)

## Überblick

```
Browser ──HTTPS──► Caddy (gemeinsam mit Unterricks), Name parentsday.janrickmer.de
                     │
                     ├─ /v1, /v1/*  ──► Unix-Socket /run/parentsday/api.sock (von systemd)
                     │                    └─► ParentsDay-Dienst: Benutzer pd-app, ohne Netz (PrivateNetwork)
                     │                        worker/briefkasten.js auf node:sqlite, Schutz als env.PROTECTION
                     │                        Daten: /var/lib/parentsday/db.sqlite (Kennungen als HMAC, Inhalte versiegelt)
                     │
                     └─ alles andere ──► Dateien aus /srv/parentsday/aktuell/public (gehört root, nur lesbar)
```

* **Getrennt von Unterricks und anderen Programmen:** eigene Benutzer (`pd-app` für den Dienst, `pd-bau` für den Bau, `pd-umzug`
  nur für den Umzug), eigene Ordner, eigene systemd-Units in `programme.slice`. Unterricks und ParentsDay sehen gegenseitig weder
  Daten noch Geheimnisse (`InaccessiblePaths` in beide Richtungen); dasselbe gilt später für das Praktikumsportal. Eigener
  Wiederherstellungsschlüssel für die Sicherungen.
* **Unverändert für Lehrkräfte und Eltern:** Adresse, gedruckte QR-Codes und Termin-Schlüssel, Passwort der Cloud-Sicherung,
  Daten im Browser und eingetragene Geräte. Schnittstelle und Antworten des Dienstes bleiben gleich. Geräte der Lehrkräfte
  verbinden sich nach dem Umzug ohne Passwort wieder, weil jede Kennung aus ihrem alten Wert neu berechnet wird.

## Laufzeit

**Start** (systemd-Unit `parentsday.service`, Benutzer `pd-app`; der Socket kommt von `parentsday.socket`):

```
node server/start.mjs --serverbetrieb --systemd-socket --daten /var/lib/parentsday --umgebung /etc/parentsday/parentsday.env
```

Im Server-Betrieb (`--serverbetrieb`) verlangt `server/settings.mjs`: den Socket von systemd (`LISTEN_FDS=1`, `LISTEN_PID` =
eigener Prozess), nie root, eine Umgebungsdatei ohne Rechte für andere, ein Datenverzeichnis mit Rechten `0700`, das dem Benutzer
gehört, und gültige Schlüssel. `--port`, `--socket` und `--statisch` sind dort verboten – die Dateien liefert Caddy aus.

**Umgebungsdatei** (`NAME=Wert` je Zeile, `#` Kommentar). Andere Namen werden nicht weitergegeben (mit Warnung). Meldungen nennen
nur Namen, nie Werte.

| Name | Vorgabe | Bedeutung |
|---|---|---|
| `PD_SEAL_KEYS`, `PD_INDEX_KEYS` | – (Pflicht) | Schlüssel, siehe [Schlüssel](#schlüssel-und-schlüsselwechsel) |
| `ALLOWED_ORIGINS` | `https://parentsday.janrickmer.de` | Adressen für CORS (Anfragen derselben Adresse brauchen das nicht) |
| `POSTS_PER_MINUTE`, `SYNC_WRITES_PER_MINUTE` | 30, 120 | je IP-Adresse und Minute, wie bei Cloudflare |
| `SYNC_MAX_TOTAL_CHARS` | 100 000 000 | alle Cloud-Sicherungen zusammen |
| `MAX_BOX_BYTES` | 8 000 000 | gespeicherter Umfang je Briefkasten |
| `POST_BYTES_PER_DAY` | 5 000 000 | Rückmeldungen und Verzeichniseinträge je Netz und Tag |
| `PD_MAX_DB_BYTES` | 400 000 000 | ab dieser Datenbankgröße keine neuen Daten |
| `PD_MIN_FREE_PERCENT` | 15 | mindestens so viel Prozent des Dateisystems bleiben frei |

**Ablauf beim Start** (`server/runtime.mjs`; scheitert ein Schritt, wird nichts ausgeliefert):

1. Datenverzeichnis prüfen, Sperrdatei `laeuft.pid` nehmen (ein zweiter Prozess startet nicht).
2. `db.sqlite` öffnen (WAL, `synchronous=FULL`, `secure_delete=ON`), dann die Kennung des Schutzes prüfen und **jeden
   versiegelten Wert jeder Zeile öffnen** (siehe [fail closed](#beim-start-fail-closed)).
3. Selbsttest: Tabellen über den Worker anlegen, ein Schreibversuch, der zurückgenommen wird.
4. Am Socket von systemd lauschen und „läuft“ melden.
5. Aufräumen: erster Lauf **15 Minuten nach dem Start**, danach stündlich – `worker.scheduled()` (Fristen wie bei Cloudflare,
   Zähler nach einem Tag), dann WAL zurückschreiben. So löscht ein neuer Stand nichts, bevor seine Gesundheit geprüft ist.

**Exit-Codes** von `server/start.mjs`: 0 normal beendet (SIGTERM/SIGINT), 1 Fehler, 2 ungültige Einstellungen, 3 Schutzprüfung
gescheitert (Schlüssel fehlen oder passen nicht, ein gespeicherter Wert öffnet sich nicht).

**Anfragen** (`server/bridge.mjs`): Die IP-Adresse kommt aus dem letzten Eintrag von `X-Forwarded-For`, den Caddy setzt (fehlt er:
400). Eingehende `cf-*`-Kopfzeilen werden verworfen, dann setzt die Brücke `CF-Connecting-IP` für den Worker. Anfragen über 1 MiB:
413. Ein Fehler im Worker: 500 ohne Einzelheiten; ins Protokoll kommen nur Fehlername und -code, nie Adresse, Pfad oder Inhalt.
Zeitgrenzen: Kopfzeilen 15 s, ganze Anfrage 60 s, Keep-Alive 5 s. Beim Beenden wartet der Dienst höchstens 10 s auf laufende
Anfragen und auf ein laufendes Aufräumen, schreibt das WAL zurück und schließt die Datenbank.

**Platzwächter:** Neue Rückmeldungen, Verzeichniseinträge und das Speichern von Cloud-Sicherungen (`POST /v1/boxes/*/messages`,
`PUT /v1/directory/*`, `PUT /v1/sync/*`) bekommen `507 {"error":"storage-full"}`, sobald die Datenbank `PD_MAX_DB_BYTES` erreicht
oder das Dateisystem zu mehr als (100 − `PD_MIN_FREE_PERCENT`) % voll ist, mit der Vorgabe also 85 % (beides höchstens alle 30 s
gemessen; scheitert die Messung, gilt das Dateisystem als voll). Lesen und Löschen gehen weiter.

**`/v1/health`** auf dem Server: `{"ok":true,"service":"ParentsDay-Briefkasten","version":5,"sync":3,"protection":1,"stand":"<Commit>"}`.
Die Browser lesen davon nur `ok` und `sync`.

## Seite und `/v1`

**Bau** (`server/build.mjs --ziel public --stand <Commit>`, auf dem Server als `pd-bau` ohne Netz):

* kopiert **nur** `index.html`, `404.html`, `impressum.html`, `favicon.svg` und die Ordner `css/`, `js/`, `fonts/`, `img/` (ohne
  `*.json`) und `vendor/`. `server/`, `worker/`, `docs/`, `tests/`, `package.json` usw. gehören nicht zur ausgelieferten Seite;
* verweigert Verknüpfungen (Symlinks), andere Sonderdateien und Namen mit „..“. Caddy folgt Verknüpfungen und darf seinen
  eigenen Speicher mit allen TLS-Schlüsseln lesen – ein eingecheckter Link könnte sie sonst veröffentlichen. root prüft den
  gebauten Baum danach noch einmal: nur reguläre Dateien und Verzeichnisse;
* fügt in `index.html` direkt nach `<meta charset="utf-8" />` die Markierung `<meta name="parentsday-dienst" content="eigen" />`
  ein und setzt `connect-src` auf `'self'`;
* behält in `impressum.html` nur die Abschnitte für den eigenen Server (`<!-- dienst:eigen … -->`) und entfernt die für GitHub
  Pages und Cloudflare (`<!-- dienst:github -->…<!-- /dienst:github -->`);
* schreibt `version.json` mit `{"stand":"<Commit>"}` (die Gesundheitsprüfung vergleicht ihn).

**Im Browser:** `js/config.js` liest die Markierung (`OWN_SERVICE`). Mit ihr ist `MAILBOX_URL` die eigene Adresse
(`location.origin`), ohne sie (GitHub Pages) weiter die `workers.dev`-Adresse. Ein schon geöffneter Tab behält seine Adresse, bis
er neu geladen wird. Die Datenschutz-Hinweise der App (`js/views/privacy.js`) richten sich ebenfalls nach `OWN_SERVICE`.

**Caddy** (Block der Systemebene): liefert `/srv/parentsday/aktuell/public` mit `file_server` aus, unbekannte Pfade mit
`404.html`, und reicht nur `/v1` und `/v1/*` an den Socket weiter. Dazu kommen Kopfzeilen, die die Systemebene festlegt –
darunter eine Obergrenze `Content-Security-Policy: connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'`,
die auch ein automatisch ausgerollter Stand der Seite nicht aufweichen kann. Ein Zugriffsprotokoll gibt es nicht; das
Fehlerprotokoll enthält weder IP-Adressen noch Pfade. Der Block entsteht erst, wenn die maßgeblichen DNS-Server für
`parentsday.janrickmer.de` die Adresse des Servers und keinen AAAA-Eintrag melden.

## Verschlüsselung

**Was der Browser schon verschlüsselt** (unverändert, Ende-zu-Ende): Rückmeldungen der Eltern (für den Schlüssel der Lehrkraft),
Verzeichniseinträge (Schlüssel aus Lehrkräftecode, Klasse und Termin-Schlüssel) und Cloud-Sicherungen (Schlüssel aus dem Passwort
der Lehrkraft). Der Server legt eine **zweite Schicht** darüber (`server/protection.mjs`, vom Worker über `env.PROTECTION`
genutzt):

* **Kennungen nur als HMAC:** `idx(label, v)` – `x = label|v`, dann `x = base64url(HMAC-SHA256(k, x))` für jeden Schlüssel `k`
  aus `PD_INDEX_KEYS` (verkettet). Ohne die Schlüssel lässt sich aus der Datenbank keine Briefkasten-ID, keine Adresse einer
  Sicherung und kein Prüfwert eines Tokens zurückrechnen. Verschiedene Labels verhindern, dass sich Tabellen verknüpfen lassen.
* **Inhalte versiegelt:** AES-256-GCM mit dem letzten Schlüssel aus `PD_SEAL_KEYS`, Format `s1.<Schlüsselkennung>.<iv>.<Geheimtext‖Tag>`
  (base64url), zusätzlich authentifiziert mit `ParentsDay-Seal-v1|<Kontext>`. Der Kontext nennt Tabelle und Zeile – ein Wert lässt
  sich nicht in eine andere Zeile kopieren. Rückmeldungen werden vor dem Versiegeln auf ein Vielfaches von 1024 Byte aufgefüllt,
  Verzeichniseinträge auf 512 Byte.
* Die Daten werden schon **beim Einspielen** umgewandelt: Auf dem Server liegt nie eine unverschlüsselte Datenbank.

### Gespeicherte Felder

| Tabelle.Spalte | gespeichert als | Kontext beim Versiegeln |
|---|---|---|
| `messages.box_id` | `idx('msgbox', Briefkasten-ID)` | – |
| `messages.body` | versiegelt, aufgefüllt auf 1024 Byte | `msg\|<box_id>\|<id>` |
| `directory.dir_id` | `idx('dir', Verzeichnis-ID)` | – |
| `directory.box_id` | `idx('dirbox', Briefkasten-ID)` – anderes Label: Rückmeldungen und Verzeichnis lassen sich nicht verknüpfen | – |
| `directory.body` | versiegelt, aufgefüllt auf 512 Byte | `dir\|<dir_id>` |
| `backups.id`, `backup_chunks.backup_id` | `idx('cloud', SHA-256(cloud\|who\|syncId))` | – |
| `backups.auth_hash`, `backups.admin_hash` | `idx('auth' bzw. 'admin', SHA-256 des Tokens)` | – |
| `backups.devices` | versiegelt (Liste der Geräte-Hashwerte) | `dev\|<id>` |
| `backup_chunks.data` | versiegelt (je Stück) | `chunk\|<id>\|<idx>\|<writer>` |
| `cloud_limits.key` | `o\|idx('who', who)\|<IP-Pseudonym>`, `o\|idx('who', who)`, `c\|…`, `cb\|…`, `p\|…` | – (nach höchstens 26 Stunden gelöscht) |
| `meta` | nur `protection` (Kennung des Schutzes) | – |

Im Klartext bleiben nur Zeitstempel, Versionsnummer, `z`, `iv`, Zahl und Größe der Stücke, `idx`, `writer`, `win` und `n`.

### Beim Start: fail closed

Die Zeile `protection` in `meta` (`{v:1, depth, probe, seal}`) hält fest, mit welchen Schlüsseln die Datenbank geschrieben wurde.
Eine leere Datenbank bekommt sie. Der Dienst endet mit Exit-Code 3, wenn Schlüssel fehlen oder ungültig sind, die Zeile fehlt,
obwohl Daten da sind, die Zahl der Index-Schlüssel nicht passt, die Probe nicht stimmt oder **irgendein gespeicherter Wert sich
nicht öffnen lässt** (vollständiger Durchlauf). Grund: Mit falschen Index-Schlüsseln liefen Abfragen sonst still ins Leere. Folge:
Eine einzige beschädigte Zeile hält den Dienst an. Abhilfe ist „zurück mit Daten“ oder eine Sicherung ([Zurück](#zurück)) –
nie, die Zeile still zu übergehen.

### IP-Pseudonyme, Löschen, Protokolle

* Zum Zählen dient statt der IP-Adresse ein HMAC mit einem Tagesschlüssel, der **nur im Arbeitsspeicher** liegt – neu je Prozess
  und UTC-Tag. `IP_HASH_KEY` und die Zeile `ip-salt` gibt es auf dem Server nicht. Ein Neustart setzt die Zähler je Anschluss
  zurück; die Tagesgrenze je Lehrkraft bleibt.
* Zähler werden nach einem Tag gelöscht – mit stündlichem Aufräumen und dem ersten Lauf nach 15 Minuten spätestens **26 Stunden**
  nach dem letzten Versuch.
* `secure_delete=ON` und das Zurückschreiben des WAL nach jedem Aufräumen: Gelöschtes bleibt nicht in der Datei liegen.
* Kein Zugriffsprotokoll; der Dienst protokolliert nie Adressen oder Pfade.

### Ehrliche Grenzen

**Wovor die zweite Schicht schützt:** vor einem Leck der Datenbank allein – einer kopierten `db.sqlite` oder `-wal`-Datei, einer
fehlgeleiteten Kopie, einem Fehler, der Zeilen herausgibt. Wer nur die Datenbank hat, kann keine Kennung zurückrechnen, nichts
verknüpfen und die Verzeichniseinträge nicht durchprobieren. Die Inhalte waren und bleiben Ende-zu-Ende-verschlüsselt.

**Wovor sie nicht schützt:** Die Schlüssel liegen auf derselben Festplatte wie die Daten. Schlüssel **und** Datenbank bekommen:

* root auf dem laufenden Server (auch die Zeitgeber der Unterricks-Systemebene, die als root laufen),
* die IONOS-Konsole bzw. der Anbieter selbst, ein Abbild der Festplatte,
* wer Code als `pd-app` ausführen kann,
* **wer auf den Ausroll-Branch pushen kann** (GitHub-Konto, Claude-Sitzungen mit Schreibrecht, der CI-Workflow): Sein Code läuft
  als `pd-app` mit den Schlüsseln. Die Freigabe für Server-Code engt das auf die Dateien der Seite ein – und die können, wie heute
  auf GitHub Pages, die Browser der Besucher angreifen,
* root während einer „Probe“ der Sicherung (der private Wiederherstellungsschlüssel ist dann im Arbeitsspeicher des Servers).

Wer das erreicht, steht da, wo jemand mit Zugriff auf Cloudflare heute steht: Verzeichniseinträge lassen sich offline
durchprobieren (Lehrkräftecode, Klasse und Termin-Schlüssel sind zu erraten), schwache Passwörter der Cloud-Sicherung offline
erraten – je Versuch und Lehrkraft 600 000 PBKDF2-Durchläufe. Metadaten (wer wann wie viel schickt, IP-Adressen im
Arbeitsspeicher) sind sichtbar. Und weil Caddy TLS beendet, kann root das ausgelieferte JavaScript ändern; wer die manipulierte
Seite lädt, verliert auch den Ende-zu-Ende-Schutz. Dagegen hilft nur mehr Schutz im Browser – geplant, siehe
[unten](#geplant-mehr-schutz-im-browser-eigenes-paket-nach-dem-umzug).

## Schlüssel und Schlüsselwechsel

* **Format:** `PD_SEAL_KEYS` und `PD_INDEX_KEYS` je `[Kennung:]Schlüssel{,[Kennung:]Schlüssel}`; Schlüssel = 32 zufällige Byte in
  base64url (43 Zeichen), Kennung 1–9999. Bei `PD_SEAL_KEYS` versiegelt der letzte, alle öffnen. Bei `PD_INDEX_KEYS` zählt nur die
  Reihenfolge.
* **Ablage:** `/etc/parentsday/parentsday.env`, `root:pd-app 0640`, im Ordner `/etc/parentsday` (`root 0751`). Erzeugt einmal von
  der Systemebene bei der Einrichtung, **nie überschrieben, nie angezeigt** – auch nicht der Lehrkraft. Die Unit verhindert
  Auslagern und Speicherabzüge (`MemorySwapMax=0`, `LimitCORE=0`).
* **In jeder Sicherung** stecken die Schlüssel mit (verschlüsselt): Geht die Umgebungsdatei verloren, startet der Dienst nicht
  (fail closed); die Wiederherstellung aus einer Sicherung bringt sie zurück.

**Schlüsselwechsel** (Auftrag `parentsday-schluessel-erneuern` der Systemebene): Sicherung → Dienst stoppen → an jede Schlüsselliste
einen neuen Schlüssel hinten anhängen → als `pd-app` ohne Netz:

* `node server/tool.mjs versiegeln --daten … --umgebung …` – versiegelt alles mit dem neuen Schlüssel neu (wiederholbar), danach
  VACUUM; der alte Schlüssel in `PD_SEAL_KEYS` wird entfernt;
* `node server/tool.mjs neu-indizieren --daten … --umgebung …` – rechnet jede Kennung mit dem neuen Index-Schlüssel weiter,
  versiegelt alles neu, dessen Kontext eine Kennung enthält, löscht die Zähler – in einer Transaktion. Der alte Schlüssel in
  `PD_INDEX_KEYS` **bleibt** (die Kette braucht ihn);

→ Dienst starten, Gesundheitsprüfung. Alle Werkzeuge außer `last` verweigern die Arbeit, solange der Dienst läuft.

**Nach einem vermuteten Einbruch** (root, Konsole):

1. Server neu aufsetzen.
2. Mit „Ernstfall“ (Systemcode) aus der Sicherung wiederherstellen.
3. **Sofort** `parentsday-schluessel-erneuern` ausführen – der Ernstfall stellt die alten Schlüssel wieder her.
4. Einen **neuen Wiederherstellungsschlüssel** anlegen (Systemcode).
5. Die Lehrkräfte ändern ihre Passwörter der Cloud-Sicherung.
6. Wo der private Schlüssel eines Briefkastens abgeflossen sein kann: neuer Briefkasten (neue Elternbriefe).

## Sicherungen und Wiederherstellungsschlüssel

* **Abzug:** jede Nacht um 01:50 (Europe/Berlin), nach der Sicherung von Unterricks. Code der **Systemebene** (nie der Code eines
  ParentsDay-Stands) kopiert als `pd-app` ohne Netz die Datenbank in einen Ordner, den der laufende Dienst nicht sieht, leert dabei
  `cloud_limits`, prüft sie (`integrity_check`) und zählt die Zeilen. Ein manipulierter Stand kann die Sicherungen so nicht
  vergiften.
* **Archiv:** root liest die Kopie nur ohne Verknüpfungen zu folgen (O_NOFOLLOW, reguläre Datei, Besitzer `pd-app`,
  Größengrenze), packt sie mit `manifest.json` und den Schlüsseln (`PD_SEAL_KEYS`, `PD_INDEX_KEYS`) und verschlüsselt alles für den
  **öffentlichen ParentsDay-Wiederherstellungsschlüssel** (Format wie Unterricks, Dateinamen `PDS1-…`). Der Server kann gespeicherte
  Sicherungen nicht öffnen. Die Klartext-Kopie wird sofort gelöscht.
* **Aufbewahrung:** 7 tägliche, 4 wöchentliche und 3 vor dem Ausrollen – Gelöschtes kann so bis zu etwa vier Wochen in Sicherungen
  liegen (so steht es auch in den Datenschutz-Hinweisen). Vor jedem Ausrollen bleibt außerdem die versiegelte Kopie
  `/var/backups/parentsday/vor-ausrollen.sqlite` für „zurück mit Daten“ (höchstens 7 Tage; gleiche Gefährdung wie die laufende
  Datenbank).
* **Seite `https://system.unterricks.de/programme/`:** ersten Wiederherstellungsschlüssel anlegen (Freigabe-Passwort; wird einmal
  angezeigt, nie gespeichert – offline aufbewahren); Schlüssel prüfen, Sicherung herunterladen, „Probe“ (Freigabe-Passwort);
  Schlüssel **ersetzen** und „Ernstfall“ nur mit dem **Systemcode** – ein abgefangenes Passwort allein kann so keinen eigenen
  Schlüssel unterschieben. Ernstfall nur in ein leeres Programm. Ohne Schlüssel gibt es keine Sicherung (Status „Schlüssel fehlt“).
* **Grenze:** Bei Probe und Ernstfall wird der private Schlüssel eingegeben und im Arbeitsspeicher des Servers benutzt; root könnte
  ihn in diesem Moment mitlesen. Eine monatliche Probe-Wiederherstellung auf dem Server ist mit verschlüsselten Sicherungen nicht
  möglich – stattdessen wird jede Nacht vor dem Verschlüsseln geprüft; empfohlen ist ein monatlicher Download.

## Grenzen

| Grenze | Wert | Antwort |
|---|---|---|
| Rückmeldung, Verzeichniseintrag | höchstens 16 KB bzw. 4 KB | 400 |
| Briefkasten | höchstens 3000 Rückmeldungen **und** 8 MB gespeichert (`MAX_BOX_BYTES`) | 507 `mailbox-full` |
| je Netz (IPv4-Adresse, IPv6 /48) und Tag | 5 MB Rückmeldungen und Verzeichniseinträge (`POST_BYTES_PER_DAY`) | 429 mit `retryAfter` |
| je IP-Adresse und Minute | 30 Rückmeldungen und Verzeichniseinträge, 120 Öffnen/Anlegen/Speichern von Cloud-Sicherungen | 429 |
| Cloud-Sicherungen zusammen | 100 Millionen Zeichen (`SYNC_MAX_TOTAL_CHARS`) | 507 |
| Datenbank | 400 MB (`PD_MAX_DB_BYTES`; Versiegeln kostet etwa ein Drittel mehr Platz) | 507 `storage-full` |
| Dateisystem | ab 85 % belegt keine neuen Daten – über der Warnschwelle von Unterricks (80 %), aber bevor Unterricks der Platz ausgeht | 507 `storage-full` |
| Anfrage | höchstens 1 MiB | 413 |
| Arbeitsspeicher (geplant, Unit) | `MemoryHigh` 100 MB, `MemoryMax` 150 MB; alle weiteren Programme zusammen 400 MB | – |

Fristen wie bei Cloudflare: Rückmeldungen und Verzeichniseinträge 200 Tage, Cloud-Sicherungen 400 Tage ohne Nutzung (nie genutzte
30 Tage); Zähler auf dem Server höchstens 26 Stunden. Die Browser kommen mit 507 und 429 schon zurecht (Notlösung per E-Mail bzw.
späteres Hochladen). Den Speicherbedarf eines vollen Briefkastens misst `node server/tool.mjs last` (Auftrag `parentsday-lasttest`).

## Ausrollen

```
Push auf claude/parentsday-portal-qwf6m6 ──► Tests (GitHub Actions) ──grün──► ausrollen.yml: server = dieser Commit (nur vorwärts)
                                                                                      │
Server, alle 2 Minuten: Branch server holen (anonym) ◄────────────────────────────────┘
  → Nachfahre des laufenden Stands?             nein: „verworfen: kein_nachfahre“
  → Server-Code geändert (server/, worker/, package.json, package-lock.json)?
                                                ja: „wartet auf Freigabe“ – Lehrkraft auf system.unterricks.de/freigabe/
  → bauen als pd-bau ohne Netz (server/build.mjs) → nur Dateien und Verzeichnisse?   sonst „gescheitert: verweis“
  → Probestart mit Wegwerf-Daten (health, index.html, version.json)
  → Sicherung vor dem Ausrollen → umschalten, Neustart, Gesundheitsprüfung samt vollständigem Durchlauf
  → scheitert sie: zurück zum vorigen Stand („zurückgerollt“)
```

* **Branch `server`:** Nur `.github/workflows/ausrollen.yml` bewegt ihn – nach grünen Tests eines Pushs auf den Pages-Branch oder
  `main`, mit `git push origin <Commit>:refs/heads/server`, also nur vorwärts. Ist der Commit kein Nachfahre, scheitert der Lauf,
  und `server` bleibt, wie er ist. Bis ParentsDay auf dem Server eingetragen ist, holt niemand den Branch.
* **Freigabe für Server-Code:** Ein Stand, der Server-Code ändert, erscheint auf `https://system.unterricks.de/freigabe/` als
  „ParentsDay: Stand <12 Zeichen> ändert den Server-Code“ mit Link auf den Vergleich bei GitHub; die Lehrkraft gibt ihn mit ihrem
  Freigabe-Passwort frei. Stände, die nur die Seite ändern, gehen ohne Freigabe online.
* **Probestart und Zurückrollen:** Ein neuer Stand muss die vorhandenen Daten lesen können – der Start öffnet jeden versiegelten
  Wert. Kann er das nicht, scheitert die Gesundheitsprüfung, und der Server rollt zurück. Drei Stände bleiben liegen; ein
  gescheiterter Stand wird höchstens dreimal neu versucht, im Abstand von einer Stunde.
* **Kompatibilitätstest:** CI holt den zuletzt ausgerollten Stand (`origin/server`); `tests/unit/server-compat.test.mjs` lässt ihn
  eine Datenbank schreiben, die der neue Stand prüfen (`tool.mjs pruefen`), öffnen und benutzen muss. Solange `server` noch keinen
  Server-Code hat, wird der Test übersprungen.
* **Regeln** (auch in `CLAUDE.md`): nie force-pushen; Schema nur additiv; kompatibel mit dem vorigen Stand; `server/` nur mit
  `node:*`-Modulen.
* **Von außen prüfen:** Der Workflow „Server prüfen“ (`.github/workflows/server-pruefen.yml`, nur von Hand) fragt ParentsDay
  direkt unter der Adresse des Servers ab, nachdem die Statusseite die eingegebene Installationskennung bestätigt hat, und meldet
  nur Statuscodes, Fassung und Stand.

## Umzug und Umschalten

Wer was tut: **[automatisch]** der Server bzw. GitHub Actions · **[Claude-Sitzung]** eine Sitzung mit der nötigen Freigabe im
Prompt · **[Lehrkraft im Browser]** die Lehrkraft in Chrome bzw. in den Seiten von GitHub, Cloudflare, Strato und Unterricks.
Passwörter und Schlüssel tippt sie nie in den Chat.

**So kommen die Daten herüber:** Der Worker bei Cloudflare bekommt kurz vor dem Umzug zwei öffentliche Schlüssel des Servers
(`UMZUG_SIGNATUR_KEY`, `UMZUG_VERSCHLUESSELUNG_KEY`, P-256, base64url) und `UMZUG_BIS` (Umzugstermin + 28 Tage, `JJJJ-MM-TT`). Erst
dann gibt es die Wege unter `/v1/umzug/`, und `/v1/health` meldet `"version":5` (sonst 4); ab `UMZUG_BIS` verschwinden die Wege von
selbst. Jede Anfrage trägt eine Signatur des Servers (ECDSA P-256, ±5 Minuten), geprüft vor jedem Datenbankzugriff; ohne gültige Signatur kommt
dieselbe 404 wie bei einem unbekannten Weg. Die Seiten der Tabellen kommen **für den Server verschlüsselt** (ECDH P-256 mit
Einmal-Schlüssel, HKDF-SHA256, AES-256-GCM) – `cloud_limits` und `meta` nie. Zwei Schritte unter zwei Benutzern
(`server/migrate.mjs`): `abholen` als `pd-umzug` (Netz, nur der Signatur-Schlüssel, kann die Seiten nicht öffnen) und `einspielen`
als `pd-app` (ohne Netz, mit dem Entschlüsselungs-Schlüssel): prüft jede Zeile, rechnet die Kennungen neu, versiegelt, schreibt
`neu.sqlite` und vergleicht mit dem Stand bei Cloudflare. Ehrliche Grenze: Die Trennung schützt vor einem kompromittierten
Abholschritt, nicht vor dem, der den Code des Stands schreibt.

**Eingefroren** heißt: Alle POST, PUT und DELETE unter `boxes`, `directory` und `sync` bekommen `503 {"error":"umzug","retryAfter":600}`;
Lesen geht weiter. Die Browser behandeln das wie „nicht erreichbar“: Eltern bekommen „Erneut versuchen“ und den Weg per E-Mail,
die Cloud-Sicherung lädt später hoch. Beim Einfrieren werden `cloud_limits` und `ip-salt` gelöscht; der Cron-Trigger räumt weiter
auf. Ein Einfrieren mit Frist (`bis`) endet von selbst – stirbt der Auftrag, öffnet sich Cloudflare wieder.

**Phase 0 – jetzt (dieses Repository)**

1. [Claude-Sitzung] Code für den eigenen Server bauen (ohne die Umzugsschlüssel), CI grün, auf den Pages-Branch pushen.
   Kontrolle: Die Seite verhält sich wie bisher, `https://parentsday-briefkasten.feindt.workers.dev/v1/health` zeigt weiter
   `"version":4`, ein Elternbrief-Ablauf klappt.
2. [automatisch] `ausrollen.yml` rückt `server` vor. Noch holt ihn niemand.

**Phase 1 und 2 – Planung und Bau bei Unterricks**

1. [Claude-Sitzung] Klärungsrunde 2a.H1 stellt die offenen Fragen (mit Empfehlung) und plant die Pakete. Fragen darf sie nach der
   Unterricks-Klärungsrunde zu 1.H6 stellen; gemergt wird erst nach Tor 2.
2. [Claude-Sitzung] 2a.H2 und 2a.H3 bauen die Systemebene für weitere Programme. [Lehrkraft im Browser] bestätigt jeden Stand
   auf `system.unterricks.de/freigabe/`.

**Phase 3 – ParentsDay eintragen (2a.H4)**

1. Voraussetzung: Der Prompt bestätigt, dass der Vertrag zur Auftragsverarbeitung mit IONOS die Daten von ParentsDay deckt –
   sonst ist das Paket blockiert.
2. [Claude-Sitzung] trägt ParentsDay in die Programmliste ein. [Lehrkraft im Browser] gibt den Stand frei.
3. [automatisch] Die Systemebene legt Benutzer, Ordner und Schlüssel an, rollt `server` aus und startet den Dienst – noch ohne
   Caddy-Block. Die Statusseite zeigt „läuft“ und die Fingerabdrücke der Umzugsschlüssel.
4. [Lehrkraft im Browser] (optional) GitHub: Regel für den Branch `server`, die den Check „Tests“ verlangt.
5. [Lehrkraft im Browser] `system.unterricks.de/programme/`: ersten Wiederherstellungsschlüssel anlegen und offline aufbewahren.
   [automatisch] Die erste nächtliche Sicherung folgt.

**Phase 4 – Umzugsschlüssel bei Cloudflare**

1. [Claude-Sitzung] trägt beide öffentlichen Schlüssel und `UMZUG_BIS` in `worker/briefkasten.js` ein, vergleicht die
   Fingerabdrücke mit der Statusseite, pusht und nennt der Lehrkraft den **Link auf genau diesen Commit**
   (`https://github.com/janrickmer/Parents-day/blob/<40 Zeichen>/worker/briefkasten.js`). Auf dem Server wartet dieser Stand auf die
   Freigabe (er ändert `worker/`; dort sind die Umzugswege aus).
2. [Lehrkraft im Browser] fügt die Datei aus diesem Link bei Cloudflare ein ([Worker aktualisieren](BRIEFKASTEN.md#worker-aktualisieren)).
3. [Claude-Sitzung] prüft: `/v1/health` bei Cloudflare zeigt `"version":5`; `/v1/umzug/stand` ohne Signatur antwortet 404.

**Phase 5 – Probelauf**

1. [Claude-Sitzung] legt den Auftrag `parentsday-umzug-probe` an. [Lehrkraft im Browser] gibt ihn frei.
2. [automatisch] abholen (ohne Einfrieren) → `einspielen --probe` → Bericht (ohne Abweichung? Dauer) → Seiten und `neu.sqlite`
   gelöscht. Wiederholen, bis er sauber ist.

**Phase 6 – DNS vorbereiten (mindestens einen Tag vorher)**

1. [Lehrkraft im Browser] Strato: die TTL von `parentsday` ablesen und möglichst senken; prüfen, ob sich der Typ in einem Schritt
   ändern lässt (CNAME → A) und ob Strato von selbst AAAA-Einträge anlegt.
2. [Lehrkraft im Browser] wählt einen Abend: keine offene Runde eines Elternsprechtags, Briefkästen abgerufen.
   [Claude-Sitzung] bestätigt: Sicherung in Ordnung, Ausrollen grün.

**Phase 7 – Umschalten**

1. [Claude-Sitzung] legt den Auftrag `parentsday-umzug-endgueltig` an. [Lehrkraft im Browser] gibt ihn frei.
2. [automatisch] wartet, falls nötig, bis außerhalb von 00:45–03:45 UTC, dann: Sicherung, falls schon Daten da sind → Socket und
   Dienst stoppen → Cloudflare für 2 Stunden einfrieren, 60 s warten, Stand muss „eingefroren“ zeigen → alle Seiten abholen →
   `einspielen --stand` → alte Datenbank beiseitelegen, `neu.sqlite` wird `db.sqlite` → `tool.mjs pruefen --stand` → Dienst
   starten, Gesundheit mit `protection:1` und vollständigem Durchlauf → Cloudflare **dauerhaft** einfrieren → Seiten und
   Entschlüsselungs-Schlüssel löschen → Bericht. Scheitert etwas vor dem dauerhaften Einfrieren: alte Datenbank zurück,
   auftauen, Bericht „abgebrochen – Cloudflare wieder offen“.
3. [Claude-Sitzung] bestätigt den Bericht (ohne Abweichung).
4. [Lehrkraft im Browser] Strato, möglichst in **einem** Speichern: `parentsday` von CNAME auf A `87.106.167.184`. Geht das nicht,
   löschen und neu anlegen in derselben Minute. Gleich danach prüfen: kein AAAA-Eintrag (sonst löschen).
5. [automatisch] Melden die maßgeblichen DNS-Server die Adresse des Servers und kein AAAA, entsteht der Caddy-Block, und Caddy holt
   das Zertifikat.
6. [Claude-Sitzung] prüft auf der Statusseite `antwort` und `zertifikat`, danach – sobald der eigene Resolver die Änderung sieht –
   `https://parentsday.janrickmer.de/version.json` und `/v1/health` (`protection:1`, Stand). Kein `curl --resolve` aus der Sitzung
   (ihr Proxy löst Namen selbst auf); für eine Prüfung direkt unter der Adresse: Workflow „Server prüfen“.
7. [Lehrkraft im Browser] öffnet die Seite und **lädt jeden offenen ParentsDay-Tab neu** – ein offener Tab spricht sonst weiter
   Cloudflare an.
8. Übergangszeit, bis TTL und Browser-Cache abgelaufen sind: Wer noch die alte Adresse auflöst, bekommt GitHub Pages und den
   eingefrorenen Worker – nur lesend. Doppelt geschrieben wird nichts. Wer zu früh umschaltet, sieht kurz einen
   Zertifikatsfehler.
9. [Lehrkraft im Browser] am nächsten Tag: Jedes Gerät gleicht ohne Passwort ab; je eine Test-Rückmeldung per QR-Code und per
   Termin-Schlüssel kommt an.

**Phase 8 – Nachkontrolle und Stilllegung**

1. [Claude-Sitzung] legt frühestens einen Tag später `parentsday-umzug-nachkontrolle` an. [Lehrkraft im Browser] gibt ihn frei.
   [automatisch] Cloudflare ist dauerhaft eingefroren, und seit dem eingespielten Stand gibt es dort nichts Neues. Damit ist
   Tor 2a erreicht (mit der Abnahme durch die Lehrkraft).
2. Stilllegung (Paket 2a.H6), frühestens 7 Tage nach dem Umschalten, wenn kaum noch Anfragen bei Cloudflare ankommen und die erste
   ParentsDay-Sicherung heruntergeladen ist:
   * [Lehrkraft im Browser] GitHub Pages: eigene Domain entfernen, dann abschalten.
   * [Lehrkraft im Browser] Cloudflare: erst den Worker, dann die D1-Datenbank löschen. Cloudflare kann eine Kopie (Time Travel)
     noch bis zu 30 Tage aufheben.
   * [Claude-Sitzung] Aufräum-Commit: Cloudflare-Betriebsart, Umzugswege, `IP_HASH_KEY`/`ip-salt`, `server/migrate.mjs`, `CNAME`
     und `.nojekyll` entfernen; `MAILBOX_URL = location.origin`; `connect-src 'self'` in `index.html`; `PROTECTION` wird Pflicht.
   * [Claude-Sitzung] Unterricks: Umzug aus der Programmliste nehmen (Signatur-Schlüssel und `pd-umzug` werden gelöscht).
     [Lehrkraft im Browser] gibt frei.

## Zurück

| Lage | Weg |
|---|---|
| Neuer Stand besteht die Gesundheitsprüfung nicht | [automatisch] zurück zum vorigen Stand („zurückgerollt“) |
| Neuer Stand hat Daten beschädigt, Gesundheit sah es nicht | Auftrag `parentsday-zurueck-mit-daten` (mit `ersetzen: true`): spielt `vor-ausrollen.sqlite` ein (höchstens 7 Tage alt) – oder eine verschlüsselte Sicherung per „Ernstfall“ (Systemcode, nur in ein leeres Programm), danach `parentsday-schluessel-erneuern` |
| Umzug, **vor** der DNS-Umstellung | Auftrag `parentsday-umzug-auftauen`; oder das Einfrieren auf 2 Stunden endet von selbst; im Notfall in der Console der D1-Datenbank `DELETE FROM meta WHERE key='umzug-eingefroren';` |
| Umzug, **nach** der DNS-Umstellung | nur vorwärts reparieren. Über Ja oder Nein wird vor dem Auftrag „endgültig“ entschieden; `auftauen` verweigert, sobald der A-Eintrag auf den Server zeigt (sonst würde an zwei Stellen geschrieben) |
| Gegen das Umschalten entschieden, nachdem „endgültig“ gelungen ist | `parentsday-umzug-auftauen`; ein neuer Versuch braucht neue Umzugsschlüssel und ein neues Einfügen bei Cloudflare |

## Was außerhalb von „nur dem IONOS-Server“ bleibt

Im Betrieb erreicht ParentsDay nur den eigenen Server; keiner der folgenden Dienste bekommt Nutzerdaten von ParentsDay. Sie sind
Einrichtungs- und Infrastruktur-Abhängigkeiten:

| Wer | Wofür | Was er sieht |
|---|---|---|
| Strato (DNS) | maßgebliche Namensauflösung, solange die Adresse bleibt | Anfragen nach dem Namen, keine Nutzerdaten |
| Let's Encrypt (ZeroSSL als Ersatz) | Zertifikate | nur den Namen |
| GitHub | Quelle des Codes (der Server holt `server` anonym alle 2 Minuten), Actions für Tests, Vorrücken von `server`, „Server prüfen“; Pages nur bis zum Umschalten | Code, keine Nutzerdaten |
| nodejs.org | Node-Download, wenn sich die Version ändert (mit SHA-256 geprüft) | den Download |
| Ubuntu-Spiegel | Sicherheitsupdates des Servers (npm braucht ParentsDay nicht) | den Download |
| Cloudflare | nur während des Umzugs | wie heute, bis zur Löschung |
| IONOS | Infrastruktur (Auftragsverarbeitung) | den Server |

## Geplant: mehr Schutz im Browser (eigenes Paket nach dem Umzug)

Die Lehrkraft hat „Mehr Schutz planen“ gewählt: Gegen jemanden, der den ganzen Server übernimmt, hilft keine Verschlüsselung auf
dem Server – nur Schutz, der im Browser beginnt. Das ist **ein eigenes Paket nach dem Umzug** (nach Tor 2a, in diesem Repository,
mit ihrer Freigabe). **Heute ist davon nichts gebaut.** Die Maßnahmen, mit Aufwand und Nutzen:

**1. Gestreckte Schlüsselableitung für Verzeichniseinträge.** Heute entstehen ID und Schlüssel eines Verzeichniseintrags mit je
einem SHA-256 aus Lehrkräftecode, Klasse und Termin-Schlüssel (`directoryIdAndKey()` in `js/core/mailbox.js`). Künftig: PBKDF2
für einen neuen Eintragstyp, mit so vielen Durchläufen, dass auch ältere Smartphones nur etwa eine Sekunde brauchen (vorher
messen); die Lehrkraft legt eine Zeit lang beide Typen ab, ältere Briefe finden weiter den alten.
*Aufwand:* mittel (Verzeichnis in `mailbox.js` und `teacher-mailbox.js`, Übergangszeit, Tests). *Nutzen:* Jeder Rateversuch nach
einer Übernahme kostet so viel wie alle Durchläufe zusammen statt eines einzigen Hashwerts. *Grenze:* Das Material ist leicht zu erraten (der Lehrkräftecode steckt in jedem
Code der Kinder, der Termin-Schlüssel enthält nur Termine und eine Prüfsumme, Klassen gibt es wenige) – Strecken verlangsamt,
verhindert aber nicht. Wirklich sicher wäre erst ein Zufallsteil im Brief, also ein längerer Termin-Schlüssel zum Abtippen.
Betroffen sind die Angaben aus dem Elternbrief (Name, E-Mail-Adresse und Schule der Lehrkraft, Klasse, Termine), keine Daten der
Kinder.

**2. Stärke des Passworts der Cloud-Sicherung.** Heute: mindestens 10 Zeichen und der Hinweis auf mehrere Wörter
(`MIN_PASSWORD_LENGTH`, `NEW_PASSWORD_HINT`). Künftig: eine Stärkeanzeige ohne fremden Dienst, eine lokale Liste häufiger
Passwörter, die abgelehnt werden, eine höhere Mindestlänge oder mindestens vier Wörter für **neue** Passwörter, und nach der
Anmeldung ein einmaliger Hinweis, ein schwaches Passwort zu ändern (vorhandene Passwörter bleiben gültig).
*Aufwand:* klein bis mittel (`cloud.js`, `cloud-ui.js`, Texte, Tests; die Liste macht die Seite etwas größer). *Nutzen:* Die
Cloud-Sicherung enthält den ganzen Stand – Namen der Kinder, Rückmeldungen und den privaten Schlüssel des Briefkastens; nach einer
Übernahme schützt sie allein das Passwort. *Grenze:* PBKDF2 bleibt auf Grafikkarten schnell. Ein speicherharter Ableitungsweg
(Argon2id) fehlt in WebCrypto und bräuchte eine eingebundene Bibliothek; er ändert die Adresse jeder Sicherung und damit einen
Umzug wie beim Passwortwechsel – großer Aufwand, als eigene Stufe.

**3. Auffüllen der Anfragen, weniger Metadaten.** Der Server füllt Rückmeldungen erst beim Speichern auf. Künftig füllt der
Browser vor dem Verschlüsseln auf feste Größenstufen auf (Rückmeldung z. B. auf 4 KB, Verzeichniseintrag auf 1 KB, Cloud-Sicherung
auf Stufen), und Anfragen schicken nur, was der Dienst wirklich braucht.
*Aufwand:* klein (Format mit Längenangabe vor dem Verschlüsseln, Lesen alter und neuer Form, Tests). *Nutzen:* Auch wer den
laufenden Dienst mitliest, erfährt aus der Größe nichts mehr über Länge der Namen oder Zahl der gewählten Zeiten. *Grenze:* Wer wann
von welcher IP-Adresse an welchen Briefkasten schickt und wie oft eine Lehrkraft abgleicht, bleibt für den Server sichtbar; das
ließe sich nur mit einem Anonymisierungsnetz verbergen.

**4. Gegen einen Server, der manipuliertes JavaScript ausliefert.** Wer den Server übernimmt, kann jedem Besucher veränderten Code
schicken, der Passwörter oder Schlüssel abgreift. Ideen:

* **Veröffentlichte Prüfsummen und Prüfung von außen:** Der Bau hängt nur vom Commit ab. Ein Workflow baut jeden Stand von `server`
  nach, veröffentlicht die SHA-256-Werte aller Dateien (Release bei GitHub) und vergleicht regelmäßig, was der Server ausliefert.
  *Aufwand:* klein bis mittel. *Nutzen:* Eine dauerhafte, für alle sichtbare Manipulation fällt binnen Stunden auf. *Grenze:* Ein
  Angreifer kann dem Prüfer die echten Dateien und einzelnen Opfern andere schicken.
* **Freigabe für jeden Stand:** die Freigabe-Pfade auf alles ausweiten. *Aufwand:* klein (Eintrag der Systemebene). *Nutzen:* Wer
  nur auf GitHub pushen kann (Konto, Sitzung, Workflow), bringt keinen Code mehr unbemerkt auf den Server. *Grenze:* Jeder Stand
  der Seite braucht dann eine Freigabe; gegen root hilft es nicht.
* **Selbst geprüfte Seite:** Die Lehrkraft prüft die Prüfsumme des laufenden Stands mit einem Werkzeug auf ihrem Rechner
  (z. B. `node tools/stand-pruefen.mjs`) gegen den veröffentlichten Wert. *Aufwand:* klein. *Nutzen:* gezielte Kontrolle vor
  heiklen Schritten (z. B. Passwortwechsel). *Grenze:* prüft nur, was ihr Rechner in diesem Moment bekommt.
* **Fest eingebauter, signierter Stand im Browser** (Service Worker mit signierter Dateiliste oder Browser-Erweiterung). *Aufwand:*
  groß. *Grenze:* Browser ersetzen einen Service Worker, sobald der Server einen anderen ausliefert – gegen den eigenen Server hilft
  das nicht verlässlich. Nur eine signierte Erweiterung oder App wäre davon unabhängig, verlangt aber eine Installation auf jedem
  Gerät; für Eltern kommt das nicht in Frage.

Ehrlich zusammengefasst: Gegen root auf dem Server gibt es für eine Web-App keinen vollständigen Schutz. Die Maßnahmen machen
Angriffe teurer und sichtbarer.

| Maßnahme | Aufwand | Nutzen |
|---|---|---|
| 1. Verzeichnis: gestreckte Ableitung | mittel | mittel (verlangsamt Raten, Material bleibt erratbar) |
| 2. Passwortstärke | klein–mittel | hoch für die Cloud-Sicherungen |
| 3. Auffüllen, weniger Metadaten | klein | gering–mittel |
| 4a. Prüfsummen, Prüfung von außen | klein–mittel | mittel (macht dauerhafte Manipulation sichtbar) |
| 4b. Freigabe für jeden Stand | klein | hoch gegen den Weg über GitHub, keiner gegen root |
| 4c. Prüfwerkzeug für die Lehrkraft | klein | gering–mittel |
| 4d. Signierter Stand im Browser | groß | gering (Browser ersetzen ihn) bzw. nur mit Erweiterung/App |

## Entwicklung, Werkzeuge und Tests

```bash
npm run build   # Seite für den eigenen Server nach public/ (Stand 0000…)
npm start       # Dienst samt Seite auf http://localhost:8080, Daten in .daten/
```

In der Entwicklung legt die Laufzeit ohne Angabe Wegwerf-Schlüssel in `.daten/entwicklung.env` an – nie auf dem Server. `npm start`
liefert die gebaute Seite mit denselben Regeln und Kopfzeilen wie Caddy aus (`server/dev-static.mjs`, im Server-Betrieb verboten).

**Werkzeuge** (`server/tool.mjs`; Ausgabe eine JSON-Zeile nur mit Zahlen, Meldungen nennen nie Schlüssel oder Inhalte; Exit-Codes
0 in Ordnung, 1 Abweichung oder Fehler, 2 ungültige Angaben, 3 Schutzprüfung gescheitert):

| Befehl | Zweck |
|---|---|
| `pruefen --daten <Verz.> --umgebung <Datei> [--stand <stand.json>]` | Kennung des Schutzes, `integrity_check`, jeder versiegelte Wert öffnet sich; mit `--stand` die Zahlen gegen Cloudflare |
| `versiegeln --daten … --umgebung …` | Wechsel von `PD_SEAL_KEYS` |
| `neu-indizieren --daten … --umgebung …` | Wechsel von `PD_INDEX_KEYS` |
| `last [--umgebung <Datei>] [--ordner <Verz.>]` | Lasttest mit Wegwerf-Schlüsseln in einem eigenen Ordner: ein voller Briefkasten, Speicher und Dauer |

Alle außer `last` brauchen den gestoppten Dienst. Einen Befehl für Sicherungen gibt es absichtlich nicht – die macht die
Systemebene.

**Umzug** (`server/migrate.mjs`, startet die Systemebene als Aufträge; wird mit dem Aufräum-Commit gelöscht):

```
node server/migrate.mjs abholen stand|seiten        --quelle <URL> --signatur <signatur.pem> --ordner <Verz.>
node server/migrate.mjs abholen einfrieren          --quelle <URL> --signatur <signatur.pem> --bis <ms|dauerhaft>
node server/migrate.mjs abholen auftauen            --quelle <URL> --signatur <signatur.pem>
node server/migrate.mjs abholen nachkontrolle       --quelle <URL> --signatur <signatur.pem> --stand <stand.json>
node server/migrate.mjs einspielen [--probe] --stand <stand.json> --seiten <Verz.> --schluessel <verschluesselung.pem>
                                   --daten <Verz.> --umgebung <Datei> [--bericht <Datei>]
```

`einspielen` bricht bei jeder Abweichung ab (Klasse `platz`, wenn die Sicherungen mehr als 80 % von `SYNC_MAX_TOTAL_CHARS` belegen
würden), hinterlässt keine `-wal`/`-shm`-Datei und ist wiederholbar. Der Bericht (höchstens 64 KB) enthält nur Zahlen, Feldnamen
und Prüfsummen.

**Tests** (alle lokal, ohne Netz, mit Wegwerf-Schlüsseln): `tests/unit/server-*.test.mjs` (Schutz, Datenbank, Brücke, Worker im
Server-Betrieb, Laufzeit, Start, Bau, Werkzeuge, Umzug, Kompatibilität), `tests/e2e/server.test.mjs` (die gebaute Seite mit Dienst
im Browser; prüft, dass keine Kennung und kein Inhalt im Klartext in der Datenbank steht) und `tests/e2e/umzug.test.mjs` (der Umzug,
wie Eltern und Lehrkraft ihn erleben, samt offenem Tab). `tests/e2e/mailbox-server.mjs` startet den Worker in beiden Betriebsarten
(`startMailboxServer({ mode: 'cloudflare' | 'server' })`).
