#!/bin/bash
set -euo pipefail

# DEV-ONLY database initialization for docker-compose.yml. Runs as the single
# /docker-entrypoint-initdb.d/0000_stage.sh script on a fresh volume: the
# migrations in filename order, each recorded in schema_migrations as the API's
# migrator (api/src/core/migrate.ts) would, then db/seed/seed.sql (fake data).

log() { echo "initdb: $*"; }
db="${POSTGRES_DB:-budgetnew_dev}"
psql_db() { psql -v ON_ERROR_STOP=1 -U postgres -d "$db" "$@" >/dev/null; }

psql_db -c "create table schema_migrations (filename text primary key, applied_at timestamptz not null default now())"
for f in /db-migrations/*.sql; do
  log "applying $f"
  { cat "$f"; echo "insert into schema_migrations (filename) values ('$(basename "$f")');"; } | psql_db -1 -f -
done

log "seeding"
psql_db -f /db-seed/seed.sql
log "done"
