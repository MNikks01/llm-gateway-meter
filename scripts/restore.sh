#!/usr/bin/env bash
# Restore a backup into a database (default: the app database). Stop the API first when restoring in place.
# Usage: scripts/restore.sh <dump-file> [database]
set -euo pipefail
IN="${1:?usage: restore.sh <dump-file> [database]}"
DB="${2:-}"
docker compose exec -T -e TARGET_DB="$DB" postgres sh -c '
  DB="${TARGET_DB:-$POSTGRES_DB}"
  psql -U "$POSTGRES_USER" -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '"'"'$DB'"'"'" | grep -q 1 || createdb -U "$POSTGRES_USER" "$DB"
  pg_restore -U "$POSTGRES_USER" -d "$DB" --clean --if-exists --no-owner' < "$IN"
echo "restored $IN"
