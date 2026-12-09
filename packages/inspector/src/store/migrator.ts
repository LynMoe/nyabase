import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Pool, PoolClient } from 'pg';

/*
 * SQL migrations, applied in order at startup. Same rules as the Backend's migrator: the sha256 of
 * every applied file is recorded and verified on the next start (an edited released migration
 * refuses to start), applied versions must be a contiguous prefix, one advisory lock serialises
 * concurrent starters, each file runs in its own transaction. Schema changes are new files only.
 */

const MIGRATION_NAME = /^(\d{6})_([a-z0-9][a-z0-9-]*)\.sql$/;
const ADVISORY_LOCK_NAMESPACE = 1_856_214_886;
const ADVISORY_LOCK_KEY = 1;

export interface SqlMigration {
  version: string;
  name: string;
  sql: string;
  checksum: string;
}

/** `packages/inspector/migrations`, next to `src/` and `dist/`. */
export function defaultMigrationsDir(): string {
  return resolve(__dirname, '../../migrations');
}

export async function discoverMigrations(directory: string): Promise<SqlMigration[]> {
  const migrations: SqlMigration[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.sql')) continue;
    const match = MIGRATION_NAME.exec(entry.name);
    if (!match) throw new Error(`Invalid SQL migration name "${entry.name}"; expected NNNNNN_name.sql`);
    const sql = await readFile(join(directory, entry.name), 'utf8');
    if (!sql.trim()) throw new Error(`SQL migration ${entry.name} is empty`);
    migrations.push({ version: match[1] as string, name: match[2] as string, sql, checksum: createHash('sha256').update(sql).digest('hex') });
  }
  migrations.sort((a, b) => a.version.localeCompare(b.version));
  migrations.forEach((m, i) => {
    if (i > 0 && migrations[i - 1]?.version === m.version) throw new Error(`Duplicate SQL migration version ${m.version}`);
  });
  return migrations;
}

interface AppliedRow {
  version: string;
  name: string;
  checksum: string;
}

/** Throws when an applied migration is missing or edited, or the applied set is not a prefix; returns the pending ones. */
export function pendingMigrations(migrations: readonly SqlMigration[], applied: readonly AppliedRow[]): SqlMigration[] {
  applied.forEach((record, index) => {
    const migration = migrations[index];
    if (!migrations.some((m) => m.version === record.version)) {
      throw new Error(`Applied migration ${record.version}_${record.name} is missing from the application`);
    }
    if (migration?.version !== record.version) {
      throw new Error(`Applied migrations are not a contiguous prefix at ${record.version}_${record.name}`);
    }
    if (migration.name !== record.name || migration.checksum !== record.checksum.trim()) {
      throw new Error(`Applied migration ${record.version}_${record.name} no longer matches its SQL file`);
    }
  });
  return migrations.slice(applied.length);
}

async function withLock<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1, $2)', [ADVISORY_LOCK_NAMESPACE, ADVISORY_LOCK_KEY]);
    try {
      return await work(client);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1, $2)', [ADVISORY_LOCK_NAMESPACE, ADVISORY_LOCK_KEY]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

export async function runMigrations(pool: Pool, directory: string = defaultMigrationsDir()): Promise<SqlMigration[]> {
  return withLock(pool, async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        name text NOT NULL,
        checksum char(64) NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )`);
    const migrations = await discoverMigrations(directory);
    const applied = (await client.query<AppliedRow>('SELECT version, name, checksum FROM schema_migrations ORDER BY version')).rows;
    const pending = pendingMigrations(migrations, applied);
    for (const migration of pending) {
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [migration.version, migration.name, migration.checksum]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(`SQL migration ${migration.version}_${migration.name} failed`, { cause: error });
      }
    }
    return pending;
  });
}
