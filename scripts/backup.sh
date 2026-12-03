#!/usr/bin/env bash
# Write a compressed logical backup of the Compose database. Usage: scripts/backup.sh [out-file]
set -euo pipefail
OUT="${1:-backup-$(date +%Y%m%d-%H%M%S).dump}"
docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$OUT"
echo "backup written: $OUT ($(wc -c < "$OUT") bytes)"
