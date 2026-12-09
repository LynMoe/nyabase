import { sql, type Kysely } from 'kysely';
import {
  ContainerPhase,
  ContainerPowerIntent,
  ContainerStatus,
  Role,
  UserStatus,
  zInspectionInventory,
  type InspectionInventory,
} from '@nyabase/common';
import { containerStatus } from '../containers/container-rules.js';
import { deriveInstanceName } from '../incus/instance-spec.js';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';

/** The inventory without the two fields the sender stamps on (`generatedAt`, `revision`). */
export type InspectionInventoryContent = Omit<InspectionInventory, 'generatedAt' | 'revision'>;

/**
 * Read-only queries behind the inspector's inventory. One repeatable-read
 * snapshot, so a container never appears with an owner or share the same
 * snapshot does not list.
 */
export async function loadInspectionInventoryContent(
  database: Kysely<NyabaseDatabase>,
): Promise<InspectionInventoryContent> {
  return database.transaction()
    .setAccessMode('read only')
    .setIsolationLevel('repeatable read')
    .execute(async (transaction) => {
      const servers = await transaction.selectFrom('infra.servers')
        .select(['id', 'name'])
        .orderBy('id')
        .execute();
      const containers = await transaction.selectFrom('control.containers as container')
        .leftJoin('control.container_ssh_routes as route', 'route.container_id', 'container.id')
        .select([
          'container.id',
          'container.name',
          'container.instance_name',
          'container.server_id',
          'container.owner_id',
          'container.image_id',
          'container.image_fingerprint',
          'container.power_intent',
          'container.lifecycle_phase',
          'route.instance_status',
          // Known from creation on; the SSH route only after the first observation.
          sql<string | null>`(
            SELECT claim.address FROM control.container_network_claims AS claim
            WHERE claim.container_id = container.id AND claim.state = 'active'
            ORDER BY claim.address LIMIT 1
          )`.as('routed_ip'),
        ])
        .orderBy('container.id')
        .execute();
      // Only active users count as share targets (they are the ones who can log in).
      const shares = await transaction.selectFrom('control.container_shares as share')
        .innerJoin('iam.users as sharee', 'sharee.id', 'share.user_id')
        .select(['share.container_id', 'share.user_id'])
        .where('sharee.status', '=', UserStatus.Active)
        .orderBy('share.user_id')
        .execute();
      const sharedWith = new Map<string, string[]>();
      for (const share of shares) {
        const list = sharedWith.get(share.container_id) ?? [];
        list.push(share.user_id);
        sharedWith.set(share.container_id, list);
      }
      const workloads = containers.map((container) => ({
        containerId: container.id,
        name: container.name,
        instanceName: container.instance_name ?? deriveInstanceName(container.id),
        serverId: container.server_id,
        ownerId: container.owner_id,
        sharedWith: sharedWith.get(container.id) ?? [],
        routedIp: container.routed_ip,
        status: container.lifecycle_phase === ContainerPhase.Provisioning
          && container.instance_status === null
          ? ContainerStatus.Creating
          : containerStatus(container.instance_status, container.power_intent as ContainerPowerIntent),
        powerIntent: container.power_intent,
        imageId: container.image_id,
        imageFingerprint: container.image_fingerprint || null,
      }));
      const userIds = [...new Set(workloads.flatMap((workload) => [
        workload.ownerId,
        ...workload.sharedWith,
      ]))];
      const users = userIds.length === 0
        ? []
        : await transaction.selectFrom('iam.users')
          .select(['id', 'username', 'display_name', 'role', 'status'])
          .where('id', 'in', userIds)
          .orderBy('id')
          .execute();
      return {
        servers: servers.map((server) => ({ id: server.id, name: server.name })),
        users: users.map((user) => ({
          id: user.id,
          username: user.username,
          displayName: user.display_name || null,
          role: user.role as Role,
          status: user.status as UserStatus,
        })),
        workloads,
      };
    });
}

/** Stamps the sender's fields on and checks the result against the shared contract. */
export function stampInspectionInventory(
  content: InspectionInventoryContent,
  revision: number,
  now: Date = new Date(),
): InspectionInventory {
  return zInspectionInventory.parse({
    generatedAt: now.toISOString(),
    revision,
    ...content,
  });
}
