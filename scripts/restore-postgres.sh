#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 4 ]]; then
  echo "Usage: restore-postgres.sh <artifact> <manifest> <target-url> <target-id>" >&2
  exit 2
fi
: "${BACKUP_PASSPHRASE_FILE:?BACKUP_PASSPHRASE_FILE is required}"

artifact="$1"
manifest="$2"
target_url="$3"
target_id="$4"
archive_tool="${BACKUP_ARCHIVE_TOOL:-dist/scripts/backup-archive.js}"
source_id="$(node -e 'const m=require(process.argv[1]); process.stdout.write(m.sourceDatabaseId)' "$manifest")"
checksum="$(node -e 'const m=require(process.argv[1]); process.stdout.write(m.sha256)' "$manifest")"

node "$archive_tool" validate-target "$source_id" "$target_id"
plain_dump="$(mktemp "${TMPDIR:-/tmp}/skin-look-restore.XXXXXX.dump")"
trap 'rm -f -- "$plain_dump"' EXIT
node "$archive_tool" decrypt "$artifact" "$plain_dump" "$checksum"
pg_restore --exit-on-error --no-owner --no-privileges --dbname="$target_url" "$plain_dump"
