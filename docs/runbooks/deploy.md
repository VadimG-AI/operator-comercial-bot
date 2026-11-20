# Deploy staging și producție

## Înainte de deploy

- Confirmă mediul țintă și aprobarea necesară; nu reutiliza ID-uri, baze, volume, foi, boți, webhookuri sau credențiale între staging și producție.
- Păstrează snapshotul și digestul imaginii curente.
- Validează fișierul de mediu; primul boot de producție nu poate avea `SEND_MODE=live`.
- Randarea Compose trebuie să arate DB internă și numai Caddy pe 80/443.

## Procedură

1. Încarcă imaginea după digest imuabil, nu după un tag mobil.
2. Pornește PostgreSQL și verifică healthcheckul.
3. Rulează migrațiile înainte de traficul aplicației; migrațiile trebuie să fie backward-compatible cu imaginea anterioară.
4. Pornește API, worker și Caddy; confirmă restart policy și limitele de resurse.
5. Rulează `smoke-test` pe URL HTTPS și mediul așteptat.
6. Confirmă explicit `AI_RASPUNDE=false`, `AI_INREGISTREAZA_COMENZI=false`, coada scriibilă și dashboardul protejat.
7. Rulează restart recovery și drillul backup/restore pe staging.
8. Activează monitorul extern aprobat și dovedește un singur incident plus o singură revenire.

## Monitor extern staging — 21.10.2026

- UptimeRobot verifică la 5 minute endpointul public `/health/ready`; contactul proprietarului este atașat pentru notificări.
- Testul controlat a oprit numai containerul API; Caddy a răspuns `502`, iar PostgreSQL, workerul și backupul au rămas active.
- UptimeRobot a înregistrat exact un incident `502 Bad Gateway`, apoi statusul a revenit la `Up` după 5 minute și 38 secunde.
- După repornire, endpointul a răspuns din nou `ready`, cu staging, coadă scriibilă, DB internă și ambele comutatoare false.
- La 22.10.2026 notificarea e-mail a fost resalvată și testul controlat a fost repetat. UptimeRobot a detectat incidentul real `502`, a trimis în Inbox `Monitor is DOWN` la 09:40, apoi a confirmat revenirea `Up` și a trimis `Monitor is UP` la 09:45; incidentul a durat 5 minute și 4 secunde.

## Acceptare

Deployul este acceptat numai dacă smoke, migrațiile, restart recovery și backup/restore sunt verzi. Orice eroare critică declanșează rollback. Activarea shadow/live este o poartă ulterioară, nu parte din deploy.
