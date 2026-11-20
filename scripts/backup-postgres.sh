#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${BACKUP_DATABASE_ID:?BACKUP_DATABASE_ID is required}"
: "${BACKUP_PASSPHRASE_FILE:?BACKUP_PASSPHRASE_FILE is required}"
: "${BACKUP_OUTPUT_DIR:?BACKUP_OUTPUT_DIR is required}"

if [[ ! "$BACKUP_DATABASE_ID" =~ ^[a-zA-Z0-9_-]+$ ]]; then
  echo "Invalid BACKUP_DATABASE_ID" >&2
  exit 1
fi
if [[ ! -r "$BACKUP_PASSPHRASE_FILE" ]]; then
  echo "Backup passphrase file is not readable" >&2
  exit 1
fi

archive_tool="${BACKUP_ARCHIVE_TOOL:-dist/scripts/backup-archive.js}"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p -- "$BACKUP_OUTPUT_DIR"
plain_dump="$(mktemp "${TMPDIR:-/tmp}/skin-look-backup.XXXXXX.dump")"
trap 'rm -f -- "$plain_dump"' EXIT
artifact="$BACKUP_OUTPUT_DIR/${BACKUP_DATABASE_ID}-${timestamp}.dump.enc"
manifest="$artifact.manifest.json"

pg_dump --format=custom --no-owner --no-privileges --dbname="$DATABASE_URL" --file="$plain_dump"
schema_version="$(psql "$DATABASE_URL" -At -v ON_ERROR_STOP=1 -c "SELECT COALESCE(MAX(name), 'none') FROM schema_migrations")"
node "$archive_tool" encrypt "$plain_dump" "$artifact"
checksum="$(node "$archive_tool" sha256 "$artifact")"

BACKUP_MANIFEST_SOURCE="$BACKUP_DATABASE_ID" \
BACKUP_MANIFEST_TIMESTAMP="$timestamp" \
BACKUP_MANIFEST_SCHEMA="$schema_version" \
BACKUP_MANIFEST_CHECKSUM="$checksum" \
BACKUP_MANIFEST_PATH="$manifest" \
node -e 'const fs=require("node:fs"); fs.writeFileSync(process.env.BACKUP_MANIFEST_PATH, JSON.stringify({sourceDatabaseId:process.env.BACKUP_MANIFEST_SOURCE,createdAt:process.env.BACKUP_MANIFEST_TIMESTAMP,schemaVersion:process.env.BACKUP_MANIFEST_SCHEMA,sha256:process.env.BACKUP_MANIFEST_CHECKSUM},null,2)+"\n",{mode:0o600})'

printf '%s\n' "$artifact"
