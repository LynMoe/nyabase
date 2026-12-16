import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { discoverSqlMigrations } from './migrator.js';

/**
 * sha256 of every released migration, exactly as `system.schema_migrations`
 * records it. A deployed database refuses to boot when an applied migration
 * no longer matches its file, so a released migration is immutable: schema
 * changes go into a new `NNNNNN_name.sql`. Pin a new migration here when it
 * ships in a release (`sha256sum migrations/NNNNNN_name.sql`).
 */
const RELEASED_MIGRATION_CHECKSUMS: Readonly<Record<string, string>> = {
  // 000001-000007 squashed on 2026-10-26; production's schema_migrations was rewritten to match.
  '000001_initial': '8848618cee05d8e08dd708fa2aef656351732a24bd02af2393652139a99160ca',
  // Deployed to production on 2026-10-27 with 8356204.
  '000002_ssh-proxy-lines': '4ab7dfdba4cb8227286dcd5ac755550daff2feeee1e0196b07a9bb305a9a6d9f',
  // Deployed to production on 2026-10-28 with 0f4866c.
  '000003_grant-bundles': 'a44266926e6f31ee4f728df16dd72217c124019f4525694848d9b6190915dc56',
  // Deployed to production on 2026-10-28 with 4d819b8.
  '000004_notes-and-shared-volume-limit': '4921afb78f6ebcc08dba84592af229e59152d310a62cce1315cb3e487f6acd82',
  // Deployed to production on 2026-10-28 with bd78409.
  '000005_audit-impersonator': '0650632c377fb1947ba17d8211202b369078b626da6f0844882ddf25af1d49ab',
  // Deployed to production on 2026-10-29 with 54e9a32.
  '000006_must-change-password': 'baf48e9d04cbdad207b15bf6d11cb374360339aaeba3f26b3c1c2db603cf4f55',
  // Deployed to production on 2026-11-01 with 0d09162.
  '000007_lowercase-container-names': 'a2fa4e7367cc5d757d93ecbe2b3d07b63fe79d047c50871cc8676f9d02f32813',
  '000008_image-version': '490f7b16631f5d11018d116f3f8d241b8978a92f7b56ace3365f03ea4d594e24',
  '000009_shared-backend-default-mount': 'a0c4c6f941282ec1bcafec8a05e15ef52b05983648cbb412bef1829ac2183889',
  '000010_user-last-login': 'f99dac29eda0a074cdd1b335219a4f72c1a239089dcef3a7abbacb6d16dc43eb',
  // Deployed to production on 2026-11-17 with 33e51e8.
  '000011_container-scripts': 'd649f7b3578701fdf239a00103eeb7f6f8c0a197a5fd63ee796f6e3397fbd962',
  // Deployed to production on 2026-11-20 with 6b7b76d.
  '000012_singleton-volumes': '6204c0d4e39ab9632511b1e9c97a78d7422116d34d468b5591250a1a27f6b8a8',
  // Deployed to production on 2026-11-21 with 3e85010.
  '000013_storage-pool-roles': '9ce531d708a67fcdd0206ffa816577ea1dd6aaab1b04b2d830fedd4bc4bbf788',
  // Deployed to production on 2026-11-21 with 825e6d8.
  '000014_disk-quota': '5e0609b9cfff706933e1fb5652d7e302066e0fa9e92a7c4f594d122ec5665e80',
  // Deployed to production on 2026-11-26 with a732546.
  '000015_user-last-active': '935ab97856e0f6b38dae1d7817e11438e2ad0f4a7f6519d9d52e45430fdd9026',
  // Deployed to production on 2026-12-05 with 35c8454.
  '000016_container-shares': 'b23738203a488a5e6d8ebfc5eea35b63fe1b3c995cf7adfc0b4204419bb3fb80',
  // Deployed to production on 2026-12-16 with a8b84cf.
  '000017_oidc-idp': '9219ab1f82c2f0935656a13b508fb76d6d676308b45391946d08e2442461084c',
  // Deployed to production on 2026-12-16 with e8333f4.
  '000018_oidc-allow-all-users': '071a91d5e97d0a6ac428dd537f46886d2a78c70420bfefc4999377ac7d586e96',
};

describe('released SQL migrations', () => {
  it('are unchanged', async () => {
    const migrations = await discoverSqlMigrations(resolve(__dirname, 'migrations'));
    const onDisk = new Map(migrations.map((migration) => [
      `${migration.version}_${migration.name}`,
      migration.checksum,
    ]));
    const problems: string[] = [];
    for (const [migration, released] of Object.entries(RELEASED_MIGRATION_CHECKSUMS)) {
      const current = onDisk.get(migration);
      if (current === undefined) {
        problems.push(
          `${migration}.sql was released but is gone; deployed databases would fail with `
          + `"Applied migration ${migration} is missing from the application".`,
        );
      } else if (current !== released) {
        problems.push(
          `${migration}.sql was released with sha256 ${released} but is now ${current}. `
          + 'Deployed databases refuse to boot on an edited migration ("no longer matches its SQL file"): '
          + 'revert the edit and put the change in a new migration file instead.',
        );
      }
    }
    expect(problems, problems.join('\n')).toEqual([]);
  });
});
