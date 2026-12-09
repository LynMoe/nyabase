import { describe, expect, it } from 'vitest';
import { ContainerStatus, Role, UserStatus, zInspectionInventory } from '@nyabase/common';
import {
  seedContainer,
  seedImage,
  seedPool,
  seedServer,
  seedUser,
} from '../iam/access.pg-test-helper.js';
import { deriveInstanceName } from '../incus/instance-spec.js';
import { withPostgresTestDatabase } from '../platform/persistence-pg/postgres-test-harness.js';
import { InspectionInventoryService } from './inspection-inventory.service.js';

const describePg = process.env.NYABASE_TEST_DATABASE_URL ? describe : describe.skip;

describePg('InspectionInventoryService (PostgreSQL)', () => {
  it('lists every live container with active sharees, deduplicated users and a contract-valid shape', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const owner = await seedUser(database, 'owner', UserStatus.Active, Role.User);
      const bob = await seedUser(database, 'bob');
      const carol = await seedUser(database, 'carol');
      const disabled = await seedUser(database, 'dave', UserStatus.Disabled);
      const serverId = await seedServer(database, 'srv');
      const poolId = await seedPool(database, serverId);
      const imageId = await seedImage(database);
      const first = await seedContainer(database, { ownerId: owner, serverId, poolId, imageId, running: true });
      const second = await seedContainer(database, { ownerId: owner, serverId, poolId, imageId });
      const gone = await seedContainer(database, { ownerId: carol, serverId, poolId, imageId });
      await database.updateTable('control.containers').set({ lifecycle_phase: 'deleting' })
        .where('id', '=', second).execute();
      await database.deleteFrom('control.containers').where('id', '=', gone).execute();
      for (const [containerId, userId] of [
        [first, bob], [first, disabled], [second, bob], [second, carol],
      ] as const) {
        await database.insertInto('control.container_shares')
          .values({ container_id: containerId, user_id: userId, created_by: owner }).execute();
      }
      await database.insertInto('control.container_ssh_routes').values({
        container_id: first,
        server_id: serverId,
        instance_name: deriveInstanceName(first),
        routed_ip: '10.0.0.5',
        instance_status: 'Running',
        instance_started_at: null,
        ssh_status: 'running',
        last_error: null,
        observed_at: new Date(),
      }).execute();

      const snapshot = await new InspectionInventoryService(database).read();
      const inventory = zInspectionInventory.parse(snapshot.stamp(7));

      expect(inventory.revision).toBe(7);
      expect(inventory.servers).toEqual([{ id: serverId, name: 'srv' }]);
      expect(inventory.workloads.map((workload) => workload.containerId).sort()).toEqual([first, second].sort());
      const byId = new Map(inventory.workloads.map((workload) => [workload.containerId, workload]));
      expect(byId.get(first)).toMatchObject({
        ownerId: owner,
        serverId,
        sharedWith: [bob],
        status: ContainerStatus.Running,
        powerIntent: 'running',
        imageId,
        instanceName: deriveInstanceName(first),
      });
      expect(byId.get(second)?.sharedWith.sort()).toEqual([bob, carol].sort());
      expect(byId.get(second)).toMatchObject({ status: ContainerStatus.Stopped, powerIntent: 'stopped' });
      // Owner appears once although it owns two containers; the disabled sharee does not appear.
      expect(inventory.users.map((user) => user.username).sort()).toEqual(['bob', 'carol', 'owner']);
      expect(inventory.users.find((user) => user.username === 'owner'))
        .toMatchObject({ id: owner, role: Role.User, status: UserStatus.Active });
      // The same content has the same key; a change does not.
      expect((await new InspectionInventoryService(database).read()).key).toBe(snapshot.key);
      await database.deleteFrom('control.container_shares').where('user_id', '=', bob).execute();
      expect((await new InspectionInventoryService(database).read()).key).not.toBe(snapshot.key);
    });
  });

  it('is empty without containers', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const inventory = (await new InspectionInventoryService(database).read()).stamp(1);
      expect(zInspectionInventory.parse(inventory)).toMatchObject({ users: [], workloads: [] });
    });
  });
});
