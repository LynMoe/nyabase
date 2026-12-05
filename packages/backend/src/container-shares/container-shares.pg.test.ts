import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import { describe, expect, it, vi } from 'vitest';
import { MAX_CONTAINER_SHARES, Role, UserStatus } from '@nyabase/common';
import { testActor } from '../iam/actor.test-helper.js';
import {
  seedContainer,
  seedImage,
  seedPool,
  seedServer,
  seedUser,
} from '../iam/access.pg-test-helper.js';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { withPostgresTestDatabase } from '../platform/persistence-pg/postgres-test-harness.js';
import { PgTransactionManager } from '../platform/persistence-pg/transaction.js';
import { IntentRepository } from '../reconcile/intent.repository.js';
import { noopWake } from '../reconcile/reconcile-wake.test-helper.js';
import { ContainerControlRepository } from '../containers/container-control.repository.js';
import { ContainerReconcileStore } from '../containers/container-reconcile.store.js';
import { ContainerSharesRepository } from './container-shares.repository.js';
import { ContainerSharesService } from './container-shares.service.js';
import { ContainerSshConvergenceService } from '../containers/container-ssh.js';
import { GpuClaimsRepository } from '../gpu/gpu-claims.repository.js';
import { GpuService } from '../gpu/gpu.service.js';

const describePg = process.env.NYABASE_TEST_DATABASE_URL ? describe : describe.skip;

async function setup(database: Kysely<NyabaseDatabase>) {
  const owner = await seedUser(database, 'owner');
  const bob = await seedUser(database, 'bob');
  const serverId = await seedServer(database);
  const containerId = await seedContainer(database, {
    ownerId: owner,
    serverId,
    poolId: await seedPool(database, serverId),
    imageId: await seedImage(database),
  });
  const intents = new IntentRepository(database, noopWake());
  const audit = { append: vi.fn().mockResolvedValue(undefined) };
  const proxySnapshots = { invalidate: vi.fn() };
  const consoles = { closeForContainer: vi.fn() };
  const sshConvergence = new ContainerSshConvergenceService(database, intents);
  const service = new ContainerSharesService(
    new PgTransactionManager(database),
    new ContainerControlRepository(database),
    new ContainerSharesRepository(database),
    audit as never,
    sshConvergence,
    proxySnapshots as never,
    consoles as never,
  );
  const keySyncs = async () => (await database.selectFrom('control.intents')
    .select(['resource_id', 'requested_by', 'request_json'])
    .where('resource_id', '=', containerId)
    .orderBy('target_revision')
    .execute())
    .filter((intent) => (intent.request_json as { operation?: string } | null)?.operation === 'sync_user_ssh_keys');
  const shares = () => database.selectFrom('control.container_shares')
    .select(['user_id', 'created_by'])
    .where('container_id', '=', containerId)
    .orderBy('user_id')
    .execute();
  return {
    owner, bob, serverId, containerId, service, sshConvergence, audit, proxySnapshots, consoles, keySyncs, shares,
  };
}

describePg('container sharing', () => {
  it('shares once, re-syncs the guest keys and re-routes the SSH proxy on commit', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const ctx = await setup(database);
      const shared = await ctx.service.share(testActor(ctx.owner), ctx.containerId, ctx.bob);
      expect(shared).toMatchObject({ userId: ctx.bob, username: 'bob', createdBy: ctx.owner });
      expect(await ctx.shares()).toEqual([{ user_id: ctx.bob, created_by: ctx.owner }]);
      expect(await ctx.keySyncs()).toEqual([expect.objectContaining({ requested_by: ctx.owner })]);
      expect(ctx.proxySnapshots.invalidate).toHaveBeenCalledOnce();
      expect(ctx.audit.append).toHaveBeenCalledOnce();
      const revision = (await database.selectFrom('control.containers').select('revision')
        .where('id', '=', ctx.containerId).executeTakeFirstOrThrow()).revision;

      // Again: the same share, no second sync.
      await expect(ctx.service.share(testActor(ctx.owner), ctx.containerId, ctx.bob))
        .resolves.toMatchObject({ userId: ctx.bob });
      expect(await ctx.keySyncs()).toHaveLength(1);
      expect((await database.selectFrom('control.containers').select('revision')
        .where('id', '=', ctx.containerId).executeTakeFirstOrThrow()).revision).toBe(revision);

      // The user it is shared with sees the list; the container is listed as shared with them.
      await expect(ctx.service.list(testActor(ctx.bob), ctx.containerId))
        .resolves.toEqual([expect.objectContaining({ userId: ctx.bob })]);
      const listed = await new ContainerControlRepository(database).list({ sharedWith: ctx.bob });
      expect(listed.map((row) => row.id)).toEqual([ctx.containerId]);
    });
  });

  it('refuses the owner, inactive users, unknown users and a full list', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const ctx = await setup(database);
      const owner = testActor(ctx.owner);
      await expect(ctx.service.share(owner, ctx.containerId, ctx.owner)).rejects.toMatchObject({ status: 400 });
      const disabled = await seedUser(database, 'gone', UserStatus.Disabled);
      await expect(ctx.service.share(owner, ctx.containerId, disabled)).rejects.toMatchObject({ status: 404 });
      await expect(ctx.service.share(owner, ctx.containerId, randomUUID())).rejects.toMatchObject({ status: 404 });
      // Only an active container: one being created writes the keys it read already.
      await database.updateTable('control.containers').set({ lifecycle_phase: 'provisioning' })
        .where('id', '=', ctx.containerId).execute();
      await expect(ctx.service.share(owner, ctx.containerId, ctx.bob))
        .rejects.toMatchObject({ status: 409, response: { code: 'INSTANCE_BUSY' } });
      await database.updateTable('control.containers').set({ lifecycle_phase: 'active' })
        .where('id', '=', ctx.containerId).execute();
      for (let index = 0; index < MAX_CONTAINER_SHARES; index += 1) {
        await ctx.service.share(owner, ctx.containerId, await seedUser(database, `friend-${index}`));
      }
      await expect(ctx.service.share(owner, ctx.containerId, ctx.bob))
        .rejects.toMatchObject({ status: 409, response: { code: 'CONTAINER_SHARE_LIMIT' } });
      expect(await ctx.shares()).toHaveLength(MAX_CONTAINER_SHARES);
    });
  });

  it('lets only the owner or a user admin with scope=all change the list', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const ctx = await setup(database);
      const carol = await seedUser(database, 'carol');
      const stranger = await seedUser(database, 'stranger');
      await ctx.service.share(testActor(ctx.owner), ctx.containerId, ctx.bob);

      // Someone it is shared with may not pass it on, nor remove others.
      await expect(ctx.service.share(testActor(ctx.bob), ctx.containerId, carol)).rejects.toMatchObject({ status: 403 });
      await ctx.service.share(testActor(ctx.owner), ctx.containerId, carol);
      await expect(ctx.service.unshare(testActor(ctx.bob), ctx.containerId, carol)).rejects.toMatchObject({ status: 403 });
      // A stranger does not learn it exists, a user admin without scope=all neither.
      const userAdmin = await seedUser(database, 'staff', UserStatus.Active, Role.UserAdmin);
      for (const actor of [testActor(stranger), testActor(userAdmin, Role.UserAdmin)]) {
        await expect(ctx.service.list(actor, ctx.containerId)).rejects.toMatchObject({ status: 404 });
        await expect(ctx.service.share(actor, ctx.containerId, stranger)).rejects.toMatchObject({ status: 404 });
      }
      await expect(ctx.service.share(testActor(stranger), ctx.containerId, stranger, 'all'))
        .rejects.toMatchObject({ status: 403 });
      await expect(ctx.service.share(testActor(userAdmin, Role.UserAdmin), ctx.containerId, stranger, 'all'))
        .resolves.toMatchObject({ createdBy: userAdmin });
      // The role is re-read in the transaction: a demoted user admin is refused.
      await database.updateTable('iam.users').set({ role: Role.User }).where('id', '=', userAdmin).execute();
      await expect(ctx.service.unshare(testActor(userAdmin, Role.UserAdmin), ctx.containerId, stranger, 'all'))
        .rejects.toMatchObject({ response: { code: 'ROLE_REQUIRED' } });
      expect((await ctx.shares()).map((share) => share.user_id).sort())
        .toEqual([ctx.bob, carol, stranger].sort());
    });
  });

  it('lets someone leave, and closes their consoles once the removal commits', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const ctx = await setup(database);
      const carol = await seedUser(database, 'carol');
      await ctx.service.share(testActor(ctx.owner), ctx.containerId, ctx.bob);
      await ctx.service.share(testActor(ctx.owner), ctx.containerId, carol);

      await ctx.service.unshare(testActor(ctx.bob), ctx.containerId, ctx.bob);
      expect(ctx.consoles.closeForContainer).toHaveBeenLastCalledWith(ctx.bob, ctx.containerId);
      await ctx.service.unshare(testActor(ctx.owner), ctx.containerId, carol);
      expect(ctx.consoles.closeForContainer).toHaveBeenLastCalledWith(carol, ctx.containerId);
      expect(await ctx.shares()).toEqual([]);
      // A removal is a revocation: its key sync runs on a parked container too.
      expect((await ctx.keySyncs()).map((intent) => (intent.request_json as { despiteAttention?: boolean })
        .despiteAttention ?? false)).toEqual([false, false, true, true]);
      // Idempotent, leaving too: nothing left to remove, nothing synced; a former sharee no longer sees it.
      await ctx.service.unshare(testActor(ctx.owner), ctx.containerId, carol);
      await ctx.service.unshare(testActor(ctx.bob), ctx.containerId, ctx.bob);
      expect(await ctx.keySyncs()).toHaveLength(4);
      await expect(ctx.service.list(testActor(ctx.bob), ctx.containerId))
        .rejects.toMatchObject({ status: 404 });
    });
  });

  it('puts the keys of active users it is shared with into the guest, after the owner\'s', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const ctx = await setup(database);
      const keys = [
        { user_id: ctx.owner, key_text: 'ssh-ed25519 AAAAowner owner@laptop' },
        { user_id: ctx.bob, key_text: 'ssh-ed25519 AAAAbob bob@laptop' },
      ];
      await database.insertInto('iam.ssh_public_keys').values(keys.map((key, index) => ({
        id: randomUUID(), ...key, name: `k${index}`, fingerprint: `f${index}`,
      }))).execute();
      await ctx.service.share(testActor(ctx.owner), ctx.containerId, ctx.bob);
      const store = new ContainerReconcileStore(database, new IntentRepository(database, noopWake()));
      const read = async () => (await store.readContainer(ctx.containerId))!.ssh_public_key;
      expect(await read()).toBe('ssh-ed25519 AAAAowner owner@laptop\n# shared with bob\nssh-ed25519 AAAAbob bob@laptop');
      expect((await store.readContainer(ctx.containerId))!.owner_username).toBe('owner');

      // A disabled user's keys leave every container shared with them.
      await database.updateTable('iam.users').set({ status: UserStatus.Disabled }).where('id', '=', ctx.bob).execute();
      expect(await read()).toBe('ssh-ed25519 AAAAowner owner@laptop');
      await ctx.sshConvergence.reconcileSharedWith(ctx.bob);
      expect(await ctx.keySyncs()).toHaveLength(2);
    });
  });
  it('names the cards a container holds for its owner and those it is shared with, not others', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const ctx = await setup(database);
      const owner = testActor(ctx.owner);
      await database.updateTable('infra.servers').set({ gpu_enabled: true }).where('id', '=', ctx.serverId).execute();
      await database.insertInto('control.container_gpu_claims')
        .values({ container_id: ctx.containerId, server_id: ctx.serverId, pci_address: '00000000:41:00.0' })
        .execute();
      const resources = {
        gpu: { cards: [
          { pci_address: '0000:41:00.0', nvidia: { model: 'A100' } },
          { pci_address: '0000:a1:00.0', nvidia: { model: 'H100' } },
        ] },
      };
      const gpu = new GpuService(
        database,
        new PgTransactionManager(database),
        new GpuClaimsRepository(database),
        {} as never,
        { get: async () => ({ getResources: async () => ({ metadata: resources }) }) } as never,
        { pull: async () => ({ report: null }) } as never,
      );
      const names = async (userId: string, serverId = ctx.serverId) =>
        (await gpu.listDevices(testActor(userId), serverId, 'mine', ctx.containerId)).items
          .map((device) => [device.pciAddress, device.model]);
      // Neither has a grant on the server: the container's own cards only.
      expect(await names(ctx.owner)).toEqual([['00000000:41:00.0', 'A100']]);
      await expect(names(ctx.bob)).rejects.toMatchObject({ status: 404 });
      await ctx.service.share(owner, ctx.containerId, ctx.bob);
      expect(await names(ctx.bob)).toEqual([['00000000:41:00.0', 'A100']]);
      await expect(names(ctx.bob, randomUUID())).rejects.toMatchObject({ status: 404 });
    });
  });
});
