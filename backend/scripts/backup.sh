#!/usr/bin/env sh
# Velto-POS database backup (Linux/macOS). Usage: DATABASE_ADMIN_URL=postgres://... ./scripts/backup.sh [outdir] [keep]
set -eu
OUT="${1:-./backups}"; KEEP="${2:-14}"
: "${DATABASE_ADMIN_URL:?Set DATABASE_ADMIN_URL}"
mkdir -p "$OUT"; FILE="$OUT/velto-$(date +%Y%m%d-%H%M%S).dump"
pg_dump --format=custom --no-owner --file "$FILE" "$DATABASE_ADMIN_URL"
ls -1t "$OUT"/velto-*.dump | tail -n +$((KEEP + 1)) | xargs -r rm -f
echo "Backup written: $FILE. Copy it off this machine."
