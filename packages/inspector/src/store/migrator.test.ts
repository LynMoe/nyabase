import { describe, expect, it } from 'vitest';
import { defaultMigrationsDir, discoverMigrations, pendingMigrations, type SqlMigration } from './migrator.js';

/*
 * Released migrations are frozen: the service refuses to start when an applied file changed. Nothing is
 * released yet, so 000001 may still change; when the first version ships, add `version: sha256` here
 * (and never edit that file again — schema changes are new NNNNNN_name.sql files).
 */
export const RELEASED_MIGRATION_CHECKSUMS: Record<string, string> = {};

const migration = (version: string, name: string, checksum: string): SqlMigration => ({ version, name, sql: 'select 1', checksum });

describe('migration freeze', () => {
  it('matches every released checksum and starts from the 000001_initial baseline', async () => {
    const migrations = await discoverMigrations(defaultMigrationsDir());
    expect(migrations[0]).toMatchObject({ version: '000001', name: 'initial' });
    migrations.forEach((m, i) => expect(m.version).toBe(String(i + 1).padStart(6, '0')));
    for (const [version, checksum] of Object.entries(RELEASED_MIGRATION_CHECKSUMS)) {
      expect(migrations.find((m) => m.version === version)?.checksum).toBe(checksum);
    }
  });
});

describe('pendingMigrations', () => {
  const files = [migration('000001', 'initial', 'a'.repeat(64)), migration('000002', 'more', 'b'.repeat(64))];
  it('returns what is not applied yet', () => {
    expect(pendingMigrations(files, [])).toHaveLength(2);
    expect(pendingMigrations(files, [{ version: '000001', name: 'initial', checksum: 'a'.repeat(64) }]).map((m) => m.version)).toEqual(['000002']);
  });
  it('refuses an edited, missing or out-of-order applied migration', () => {
    expect(() => pendingMigrations(files, [{ version: '000001', name: 'initial', checksum: 'c'.repeat(64) }])).toThrow(/no longer matches/);
    expect(() => pendingMigrations(files, [{ version: '000009', name: 'gone', checksum: 'a'.repeat(64) }])).toThrow(/missing from the application/);
    expect(() => pendingMigrations(files, [{ version: '000002', name: 'more', checksum: 'b'.repeat(64) }])).toThrow(/contiguous/);
  });
});
