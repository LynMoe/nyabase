#!/usr/bin/env bash
# Creates the container inspector's role and database when they are missing,
# and checks them when they exist (Compose service `postgres-inspector-role`,
# profile `inspection`). Same rules as postgres-app-role.sh: the role
# `nyabase_inspector` owns only the `nyabase_inspector` database and is not a
# superuser; an existing role keeps its password; one with more than LOGIN is
# refused, never altered. It has no access to the Backend's `nyabase` database.
set -euo pipefail

: "${POSTGRES_USER:?POSTGRES_USER is not set}"
: "${INSPECTOR_DB_PASSWORD:?set INSPECTOR_DB_PASSWORD in deploy/.env}"
export PGHOST="${PGHOST:-127.0.0.1}"

psql --no-psqlrc --quiet --set=ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" --dbname postgres <<'SQL'
\getenv app_password INSPECTOR_DB_PASSWORD
SELECT NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'nyabase_inspector') AS create_role \gset
\if :create_role
CREATE ROLE nyabase_inspector LOGIN
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'app_password';
\echo postgres-inspector-role: created role nyabase_inspector (not a superuser)
\endif
DO $check$
BEGIN
  IF EXISTS (
    SELECT FROM pg_roles
    WHERE rolname = 'nyabase_inspector'
      AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls
        OR NOT rolcanlogin)
  ) THEN
    RAISE EXCEPTION 'role nyabase_inspector exists with attributes other than LOGIN; it must not be a superuser';
  END IF;
END
$check$;
SELECT 'CREATE DATABASE nyabase_inspector OWNER nyabase_inspector TEMPLATE template0 ENCODING ''UTF8'''
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'nyabase_inspector') \gexec
DO $check$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_database
    WHERE datname = 'nyabase_inspector' AND pg_get_userbyid(datdba) = 'nyabase_inspector'
  ) THEN
    RAISE EXCEPTION 'database nyabase_inspector is not owned by role nyabase_inspector';
  END IF;
END
$check$;
-- PUBLIC may connect to a new database by default; only its owner should.
REVOKE CONNECT, TEMPORARY ON DATABASE nyabase_inspector FROM PUBLIC;
SQL
echo "postgres-inspector-role: role nyabase_inspector (not a superuser) owns database nyabase_inspector"
