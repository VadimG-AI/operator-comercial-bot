# Backup, restaurare și retenție

## Reguli obligatorii

- Parola de criptare se citește numai din fișierul indicat de `BACKUP_PASSPHRASE_FILE`; nu se pune în comandă, manifest, imagine sau documentație.
- Restaurarea este permisă numai într-o bază separată al cărei identificator conține `restore`, `drill` sau `test`.
- Scriptul refuză baza-sursă și orice identificator care conține `prod` sau `production`.
- Artefactul este AES-256-GCM, iar manifestul conține SHA-256, sursa, timestampul UTC și versiunea schemei.

## Program

- Backup local criptat la fiecare 6 ore.
- O copie criptată pe zi în stocarea externă aprobată de proprietar. Furnizorul și cumpărarea spațiului nu sunt încă aprobate.
- Retenția mesajelor rulează separat: după 90 zile se elimină corpul și payloadul brut, păstrând identificatorii, timpul și jurnalul imuabil cu SHA-256.

## Backup

Setează `DATABASE_URL`, `BACKUP_DATABASE_ID`, `BACKUP_OUTPUT_DIR` și `BACKUP_PASSPHRASE_FILE`, apoi rulează:

```bash
scripts/backup-postgres.sh
```

Păstrează împreună fișierul `.dump.enc` și manifestul `.manifest.json`.

## Restaurare

Ținta trebuie creată goală și separată. Rulează:

```bash
scripts/restore-postgres.sh <artifact> <manifest> <target-url> <target-id>
```

După restaurare verifică numărul și checksumul rândurilor, migrația maximă și `/health/ready` al aplicației conectate la baza restaurată.

## Drill local 20.10.2026

- Sursă: baza Docker locală de dezvoltare, numai citire prin `pg_dump`.
- Țintă: `ai_seller_restore_drill`, container și volum separate.
- Schema restaurată: `008_message_retention.sql`.
- Checksum artefact: `ba09b7eae404c517ddd3a290a5f601d64b117c05306d7faf4b40faeabee911b8`.
- Restaurare și comparație: trecute în 3 secunde; aplicația conectată la copia restaurată a răspuns `ready`.
- Aceste valori sunt dovezi locale, nu o promisiune RPO/RTO pentru VPS. RPO 6h/RTO 4h se confirmă numai după drillul de staging pe VPS.

## Drill staging VPS 21.10.2026

- Backupul criptat rulează automat la fiecare 6 ore în volumul local de staging.
- Restaurarea a fost făcută numai în baza separată `skinlook_staging_restore_drill`.
- Count/checksum pentru toate tabelele au coincis; schema maximă `008_message_retention.sql`; durata măsurată 2 secunde.
- Copia zilnică off-VPS este activată în Google Drive, în `SkinLook-AI-Backups/staging`, prin remote-ul `skinlook-backup` cu scope minim `drive.file`.
- Configurația OAuth este numai în `/root/.config/rclone/rclone.conf`, cu mod `600`; jurnalele temporare de autorizare au fost distruse după configurare.
- `skinlook-offsite-backup.timer` rulează zilnic la 05:00 UTC, cu întârziere aleatoare de maximum 10 minute, și copiază numai arhivele criptate plus manifestele din ultimele 7 ore. Copierea este `--immutable`.
- Prima rulare manuală a încărcat și listat în Drive trei perechi criptate create în timpul drillului. Serviciul a ieșit `success`, timerul este `active`, iar următoarea rulare era programată la 22.10.2026 05:05 UTC.
