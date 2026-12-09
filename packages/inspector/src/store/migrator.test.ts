import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultMigrationsDir, discoverMigrations, pendingMigrations, type SqlMigration } from './migrator.js';

/*
 * Released migrations are frozen: the service refuses to start when an applied file changed. 000001 and 000002
 * are in production. When a new migration is deployed, add `version: sha256` here (and never edit that file
 * again — schema changes are new NNNNNN_name.sql files).
 */
export const RELEASED_MIGRATION_CHECKSUMS: Record<string, string> = {
  '000001': 'b906e9a9fbeccb3a7a95069c512993d3f92084ce81b2898e177ed38bab17551f',
  '000002': '858e58451fafe3fcc11dbc26e8ef9979aff82fbd88584f1453580ed3cf31f8ad',
  '000003': '3f036f3615b1ec3baf9eecd9e0c8075bc1ac9f9bca7425714a09642642aba1ea',
  '000004': '08d36e4f36cd80977f0bcb1279e96cc0ef4d8119d55c34201d59c5e37555cbfa',
  '000005': '489b9e8c03b9148f097781acc5c899496c4db47c4f5067a0a14efec53a622b17',
};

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

  it('pins the raw bytes of the files that are in production', () => {
    const dir = defaultMigrationsDir();
    for (const [version, checksum] of Object.entries(RELEASED_MIGRATION_CHECKSUMS)) {
      const file = readdirSync(dir).find((name) => name.startsWith(`${version}_`));
      expect(file, `migration ${version} exists`).toBeDefined();
      expect(createHash('sha256').update(readFileSync(join(dir, file as string))).digest('hex')).toBe(checksum);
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
