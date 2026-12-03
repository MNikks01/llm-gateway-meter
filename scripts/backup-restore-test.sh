#!/usr/bin/env bash
# Back up the live database, restore it into a scratch database, and compare row counts table by table.
set -euo pipefail
cd "$(dirname "$0")/.."
DUMP="$(mktemp)"
trap 'rm -f "$DUMP"; docker compose exec -T postgres sh -c "dropdb -U \"\$POSTGRES_USER\" --if-exists restore_check"' EXIT
scripts/backup.sh "$DUMP"
scripts/restore.sh "$DUMP" restore_check
counts() {
  docker compose exec -T -e TARGET_DB="$1" postgres sh -c '
    for t in $(psql -U "$POSTGRES_USER" -d "$TARGET_DB" -tAc "SELECT tablename FROM pg_tables WHERE schemaname = '"'"'public'"'"' ORDER BY 1"); do
      echo "$t $(psql -U "$POSTGRES_USER" -d "$TARGET_DB" -tAc "SELECT count(*) FROM \"$t\"")"
    done'
}
LIVE="$(docker compose exec -T postgres sh -c 'echo $POSTGRES_DB' | tr -d '\r')"
A="$(counts "$LIVE")"; B="$(counts restore_check)"
[ -n "$A" ] && [ "$A" = "$B" ] || { echo "row counts differ"; diff <(echo "$A") <(echo "$B"); exit 1; }
echo "backup/restore ok:"; echo "$A"
