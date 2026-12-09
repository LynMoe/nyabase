#!/usr/bin/env bash
# Local end-to-end smoke of `inspector serve`: throwaway PG database, the real service process, a mock
# Backend (control link) and a sensor. Needs the PG container (docker start nyabase-arch-pg) or
# NYABASE_TEST_DATABASE_URL pointing at any PostgreSQL superuser connection.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
pkg="$(cd "$here/.." && pwd)"
repo="$(cd "$pkg/../.." && pwd)"
pg_url="${NYABASE_TEST_DATABASE_URL:-postgres://postgres:postgres@127.0.0.1:55432/postgres}"
db="inspector_smoke_$$"
work="$(mktemp -d)"
backend_port="${SMOKE_BACKEND_PORT:-18481}"
inspector_port="${SMOKE_INSPECTOR_PORT:-18480}"
serve_pid=""

cleanup() {
  [ -n "$serve_pid" ] && kill "$serve_pid" 2>/dev/null && wait "$serve_pid" 2>/dev/null || true
  psql "$pg_url" -qc "DROP DATABASE IF EXISTS $db WITH (FORCE)" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

psql "$pg_url" -qc "CREATE DATABASE $db"
db_url="$(node -e 'const u=new URL(process.argv[1]);u.pathname="/"+process.argv[2];console.log(u.toString())' "$pg_url" "$db")"

# The real sensor's `run` mode (tools/sensor) is written separately: use it when this checkout has it.
if grep -q '"run"' "$repo/tools/sensor/src/main.rs" 2>/dev/null; then
  echo "smoke: sensor 'run' mode exists in this checkout, but this script drives a node fake sensor; wire the real binary in once its flags are final"
else
  echo "smoke: SKIP real sensor step ('run' mode is not in this checkout); using the node fake sensor"
fi

cat >"$work/config.yaml" <<YAML
listen: { address: 127.0.0.1, port: $inspector_port }
publicUrl: http://127.0.0.1:$inspector_port
databaseUrl: $db_url
backend: { url: "ws://127.0.0.1:$backend_port/ws/inspector" }
dataDir: $work/data
YAML

export INSPECTOR_TOKEN=smoke-token
(cd "$pkg" && exec pnpm -s cli serve --config "$work/config.yaml") >"$work/serve.log" 2>&1 &
serve_pid=$!

for _ in $(seq 1 100); do
  curl -sf "http://127.0.0.1:$inspector_port/healthz" >/dev/null 2>&1 && break
  sleep 0.2
done

if ! (cd "$pkg" && node scripts/smoke-driver.mjs "$backend_port" "http://127.0.0.1:$inspector_port" "$pkg/src/__fixtures__"); then
  echo "smoke: FAILED; service log:" >&2
  cat "$work/serve.log" >&2
  exit 1
fi
