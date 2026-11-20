#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?source DATABASE_URL is required}"
: "${BACKUP_DATABASE_ID:?BACKUP_DATABASE_ID is required}"
: "${RESTORE_DATABASE_URL:?RESTORE_DATABASE_URL is required}"
: "${RESTORE_DATABASE_ID:?RESTORE_DATABASE_ID is required}"

if [[ "$RESTORE_DATABASE_ID" != *_restore_drill* ]]; then
  echo "RESTORE_DATABASE_ID must contain _restore_drill" >&2
  exit 1
fi

table_checksums() {
  local database_url="$1"
  local tables=(contacts conversations provider_links messages inbound_events jobs orders order_lines exceptions runtime_switches audit_log outbound_replies schema_migrations)
  local table
  for table in "${tables[@]}"; do
    psql "$database_url" -At -v ON_ERROR_STOP=1 -c "SELECT '$table|' || COUNT(*) || '|' || md5(COALESCE(string_agg(row_to_json(t)::text, '' ORDER BY row_to_json(t)::text), '')) FROM $table AS t"
  done
}

started_at="$(date +%s)"
artifact="$(scripts/backup-postgres.sh)"
manifest="$artifact.manifest.json"
scripts/restore-postgres.sh "$artifact" "$manifest" "$RESTORE_DATABASE_URL" "$RESTORE_DATABASE_ID"

source_checksums="$(table_checksums "$DATABASE_URL")"
restore_checksums="$(table_checksums "$RESTORE_DATABASE_URL")"
if [[ "$source_checksums" != "$restore_checksums" ]]; then
  echo "Restore checksum comparison failed" >&2
  diff <(printf '%s\n' "$source_checksums") <(printf '%s\n' "$restore_checksums") || true
  exit 1
fi

finished_at="$(date +%s)"
printf 'recovery_drill=passed duration_seconds=%s artifact=%s\n' "$((finished_at - started_at))" "$artifact"
