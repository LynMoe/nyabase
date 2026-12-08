import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import { randomUUID } from 'node:crypto';
import {
  AuditAction,
  FailureCode,
  MAX_PLATFORM_SERVERS,
  NodeMetricsStatus,
  PreflightStatus,
  RootPlacement,
  ServerStatus,
  type CreateServerRequest,
  type CreatedServerDto,
  type ListScope,
  type PatchServerRequest,
  type ServerAgentDto,
  type ServerDto,
  type UserServerDto,
  Role,
} from '@nyabase/common';
import { allocatableCpus } from '../cpu/cpu-allocation.js';
import { AgentRegistry } from '../incus/agent-registry.service.js';
import { FirewallSyncService } from '../firewall/firewall-sync.service.js';
import { afterCommit } from '../platform/post-commit.js';
import { ReconcileWakeService } from '../reconcile/reconcile-wake.service.js';
import { AgentEnrollmentService } from './agent-enrollment.service.js';
import type { InfrastructureServerTable } from '../platform/persistence-pg/infrastructure-database.types.js';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { PG_DATABASE } from '../platform/persistence-pg/tokens.js';
import { PgTransactionManager } from '../platform/persistence-pg/transaction.js';
import { AccessResolverService } from '../iam/access-resolver.service.js';
import { AuditService } from '../iam/audit.service.js';
import { assertListScope, hasRole, type Actor, requireUserId } from '../iam/actor.js';
import { numberValue, isoDate, poolLabel } from '../platform/domain-utils.js';
import { lockServerOnboarding } from '../platform/persistence-pg/advisory-locks.js';
import { releaseSettledShrinkReservations } from '../platform/persistence-pg/committed-bytes.js';
import { ProxySnapshotNotifierService } from '../proxy-snapshots/proxy-snapshot-notifier.service.js';
import { listEligibleDestroyExecutors } from '../volumes/volumes.repository.js';
import { assertActorRole } from '../iam/administration.js';

type ServerRow = Selectable<InfrastructureServerTable>;

@Injectable()
export class ServersService {
  constructor(
    @Inject(PG_DATABASE) private readonly database: Kysely<NyabaseDatabase>,
    private readonly transactions: PgTransactionManager,
    private readonly access: AccessResolverService,
    private readonly audit: AuditService,
    private readonly proxySnapshots: ProxySnapshotNotifierService,
    private readonly agents: AgentRegistry,
    private readonly enrollment: AgentEnrollmentService,
    private readonly wake: ReconcileWakeService,
    private readonly firewall: FirewallSyncService,
  ) {}

  async create(actorId: string, input: CreateServerRequest): Promise<CreatedServerDto> {
    const { row, enrollment } = await this.transactions.run(async (transaction) => {
      await assertActorRole(transaction, actorId, Role.Admin);
      await lockServerOnboarding(transaction);
      const count = await transaction
        .selectFrom('infra.servers')
        .select(({ fn }) => fn.countAll<number>().as('count'))
        .executeTakeFirstOrThrow();
      if (Number(count.count) >= MAX_PLATFORM_SERVERS) {
        throw new ConflictException({ code: 'SERVER_CAPACITY_REACHED' });
      }
      const server = await transaction
        .insertInto('infra.servers')
        .values({
          id: randomUUID(),
          name: input.name,
          slug: input.slug,
          incus_version: null,
          api_extensions: [],
          storage_overcommit_ratio: 1,
          parent_interface: input.parentInterface,
          dns_servers: input.dnsServers,
          status: ServerStatus.Unknown,
          last_seen_at: null,
          last_error: null,
          revision: 1,
          agent_credential_hash: null,
          agent_enrollment_token_hash: null,
          agent_enrollment_expires_at: null,
          agent_version: null,
          agent_hostname: null,
          agent_connected_at: null,
          reserved_cpus: input.reservedCpus,
          cpu_topology: null,
          node_metrics_status: NodeMetricsStatus.Unknown,
          node_metrics_last_success_at: null,
          node_metrics_outage_since: null,
          node_metrics_last_error: null,
          preflight_status: PreflightStatus.NotRun,
          preflight_checked_at: null,
          preflight_report: null,
          gpu_enabled: false,
          gpu_enabled_by: null,
          gpu_health: {},
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.append(transaction, actorId, AuditAction.CreateServer, server.id, 'server', {
        name: server.name,
        slug: server.slug,
        reservedCpus: input.reservedCpus,
      });
      afterCommit(transaction, () => this.proxySnapshots.invalidate('server_created', ['inspection']));
      return { row: server, enrollment: await this.enrollment.issueInTransaction(transaction, server.id) };
    });
    return { ...(await this.toDtos([row]))[0]!, enrollment };
  }

  /**
   * `scope=mine`: the servers the caller holds a grant for, as user DTOs.
   * `scope=all`: every server; full DTOs for admins, user DTOs for user admins
   * (enough to grant them, none of the server's settings).
   */
  async list(actor: Actor, scope: ListScope): Promise<ServerDto[] | UserServerDto[]> {
    assertListScope(actor, scope, Role.UserAdmin);
    if (scope === 'all') {
      return hasRole(actor, Role.Admin) ? this.findAllDtos() : this.toUserDtos(await this.findAll());
    }
    return this.findUserDtosByIds(await this.access.listAccessibleServers(requireUserId(actor)));
  }

  /**
   * `scope=mine` needs a grant (404 otherwise); `scope=all` is the full DTO for
   * admins and the user DTO for user admins, as in `list`.
   */
  async get(actor: Actor, id: string, scope: ListScope): Promise<ServerDto | UserServerDto> {
    assertListScope(actor, scope, Role.UserAdmin);
    if (scope === 'all') return hasRole(actor, Role.Admin) ? this.findDtoById(id) : this.findUserDtoById(id);
    if (!(await this.access.listAccessibleServers(requireUserId(actor))).includes(id)) {
      throw new NotFoundException('Server not found');
    }
    return this.findUserDtoById(id);
  }

  async findAll(): Promise<ServerRow[]> {
    return this.database.selectFrom('infra.servers').selectAll().orderBy('name').execute();
  }

  async findAllDtos(): Promise<ServerDto[]> {
    return this.toDtos(await this.findAll());
  }

  async findByIds(ids: string[]): Promise<ServerRow[]> {
    if (ids.length === 0) return [];
    return this.database
      .selectFrom('infra.servers')
      .selectAll()
      .where('id', 'in', ids)
      .orderBy('name')
      .execute();
  }

  async findUserDtosByIds(ids: string[]): Promise<UserServerDto[]> {
    return this.toUserDtos(await this.findByIds(ids));
  }

  async findById(
    id: string,
    executor: Kysely<NyabaseDatabase> | Transaction<NyabaseDatabase> = this.database,
  ) {
    const row = await executor
      .selectFrom('infra.servers')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw new NotFoundException('Server not found');
    return row;
  }

  async findDtoById(id: string): Promise<ServerDto> {
    return (await this.toDtos([await this.findById(id)]))[0]!;
  }

  async findUserDtoById(id: string): Promise<UserServerDto> {
    return (await this.toUserDtos([await this.findById(id)]))[0]!;
  }

  async update(actorId: string, id: string, input: PatchServerRequest): Promise<ServerDto> {
    const row = await this.transactions.run(async (transaction) => {
      await assertActorRole(transaction, actorId, Role.Admin);
      const current = await transaction
        .selectFrom('infra.servers')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!current) throw new NotFoundException('Server not found');
      if (input.reservedCpus !== undefined) assertReservedCpus(current, input.reservedCpus);
      const placement = await nextRootPlacement(transaction, current, input);
      const updated = await transaction
        .updateTable('infra.servers')
        .set({
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.slug === undefined ? {} : { slug: input.slug }),
          ...(input.parentInterface === undefined
            ? {}
            : { parent_interface: input.parentInterface }),
          ...(input.dnsServers === undefined ? {} : { dns_servers: input.dnsServers }),
          ...placement,
          ...(input.storageOvercommitRatio === undefined
            ? {}
            : { storage_overcommit_ratio: input.storageOvercommitRatio }),
          ...(input.reservedCpus === undefined ? {} : { reserved_cpus: input.reservedCpus }),
          revision: Number(input.expectedRevision) + 1,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .where('revision', '=', String(input.expectedRevision))
        .returningAll()
        .executeTakeFirst();
      if (!updated) throw new ConflictException({ code: 'REVISION_CONFLICT' });
      await this.audit.append(
        transaction,
        actorId,
        AuditAction.UpdateServer,
        id,
        'server',
        input,
      );
      // Containers on this server move off newly reserved CPUs (and onto freed ones),
      // and pick up a new name for their shell prompt.
      const renamed = input.name !== undefined && input.name !== current.name;
      if (renamed) afterCommit(transaction, () => this.proxySnapshots.invalidate('server_renamed', ['inspection']));
      if (input.reservedCpus !== undefined || renamed) afterCommit(transaction, () => this.wake.wake({ reason: 'scan' }));
      return updated;
    });
    return (await this.toDtos([row]))[0]!;
  }

  /**
   * Removes the server from the control plane only; nothing on its Incus is
   * deleted. While the server still holds containers or local volumes this is
   * refused: their instances would keep running with addresses the platform
   * hands out again, and no later scan would ever see them. It is refused as
   * well while the server is the last executor of a shared backend that still
   * holds volumes (the same rule as deregistering that executor pool): nothing
   * could reach or destroy their data any more. `force` is for a host that is
   * gone for good (or wiped); those shared volumes then stay tracked until
   * another executor is registered, and only their pending destroys finish.
   */
  async delete(actorId: string, id: string, expectedRevision?: number, force = false): Promise<void> {
    await this.transactions.run(async (transaction) => {
      await assertActorRole(transaction, actorId, Role.Admin);
      const server = await this.findById(id, transaction);
      if (expectedRevision !== undefined && Number(server.revision) !== expectedRevision) {
        throw new ConflictException({ code: 'REVISION_CONFLICT' });
      }
      const strandedBackendIds = await lockBackendsLosingLastExecutor(transaction, id);
      const held = await countServerResources(transaction, id, strandedBackendIds);
      if (!force && (held.containers > 0 || held.localVolumes > 0 || held.strandedSharedVolumes > 0)) {
        throw new ConflictException({
          code: 'SERVER_NOT_EMPTY',
          message: 'Delete the containers and local volumes on this server first '
            + '(and register another executor for the shared backends it alone can reach), '
            + 'or force the removal if the host is gone for good',
          details: held,
        });
      }
      await purgeServerControlPlane(transaction, this.audit, id, strandedBackendIds);
      await this.audit.append(transaction, actorId, AuditAction.DeleteServer, id, 'server', {
        name: server.name,
        ...(force ? { force: true, ...held } : {}),
      });
    });
    this.agents.disconnect(id, undefined, 'server deleted');
    this.proxySnapshots.invalidate('server_deleted');
  }

  private async toDtos(rows: ServerRow[]): Promise<ServerDto[]> {
    const systemPools = new Map<string, ServerDto['systemPools']>();
    if (rows.length > 0) {
      const pools = await this.database
        .selectFrom('infra.storage_pools')
        .select(['id', 'server_id', 'display_name', 'incus_name'])
        .where('server_id', 'in', rows.map((row) => row.id))
        .where('system_disk', '=', true)
        .orderBy('incus_name')
        .execute();
      for (const pool of pools) {
        const list = systemPools.get(pool.server_id) ?? [];
        list.push({ id: pool.id, name: poolLabel(pool.display_name, pool.incus_name) });
        systemPools.set(pool.server_id, list);
      }
    }
    const firewall = await this.firewall.agentStatuses(rows.map((row) => row.id));
    return rows.map((row) => this.toDto(
      row,
      systemPools.get(row.id) ?? [],
      firewall.get(row.id) ?? null,
    ));
  }

  private toDto(
    row: ServerRow,
    systemPools: ServerDto['systemPools'],
    firewall: ServerAgentDto['firewall'],
  ): ServerDto {
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      incusVersion: row.incus_version,
      apiExtensions: row.api_extensions,
      rootPlacement: row.root_placement as RootPlacement,
      rootPlacementSticky: row.root_placement_sticky,
      systemPools,
      storageOvercommitRatio: numberValue(row.storage_overcommit_ratio),
      parentInterface: row.parent_interface ?? '',
      dnsServers: row.dns_servers,
      gpuEnabled: row.gpu_enabled,
      gpuHealth: row.gpu_health as ServerDto['gpuHealth'],
      status: row.status as ServerStatus,
      lastSeenAt: isoDate(row.last_seen_at),
      lastError: row.last_error,
      revision: numberValue(row.revision),
      preflightStatus: row.preflight_status as PreflightStatus,
      preflightCheckedAt: isoDate(row.preflight_checked_at),
      preflightReport: row.preflight_report as ServerDto['preflightReport'],
      agent: {
        connected: this.agents.isConnected(row.id),
        enrolled: row.agent_credential_hash !== null,
        version: row.agent_version,
        hostname: row.agent_hostname,
        connectedAt: isoDate(row.agent_connected_at),
        enrollmentExpiresAt: isoDate(row.agent_enrollment_expires_at),
        ipv6Guard: this.agents.current(row.id)?.status.ipv6Guard ?? null,
        firewall,
      },
      metricsHealth: {
        status: row.node_metrics_status as NodeMetricsStatus,
        lastSuccessAt: isoDate(row.node_metrics_last_success_at),
        outageSince: isoDate(row.node_metrics_outage_since),
        lastError: row.node_metrics_last_error,
      },
      reservedCpus: [...row.reserved_cpus].sort((left, right) => left - right),
      cpuTopology: row.cpu_topology,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  private async toUserDtos(rows: ServerRow[]): Promise<UserServerDto[]> {
    return rows.map((row) => this.toUserDto(row));
  }

  private toUserDto(row: ServerRow): UserServerDto {
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      status: row.status as ServerStatus,
      lastSeenAt: isoDate(row.last_seen_at),
      preflightStatus: row.preflight_status as PreflightStatus,
      gpuEnabled: row.gpu_enabled,
    };
  }
}

/** Reserved CPUs must exist (once the topology is known) and leave at least one CPU for containers. */
function assertReservedCpus(server: ServerRow, reserved: readonly number[]): void {
  const topology = server.cpu_topology;
  if (!topology || topology.length === 0) return;
  const known = new Set(topology.map((entry) => entry.id));
  const unknown = reserved.filter((cpu) => !known.has(cpu));
  if (unknown.length > 0) {
    throw new ConflictException({
      code: 'RESERVED_CPU_UNKNOWN',
      message: 'Reserved CPUs must exist on the server',
      details: { unknown },
    });
  }
  if (allocatableCpus(topology, reserved).length === 0) {
    throw new ConflictException({
      code: 'RESERVED_CPUS_EXHAUST_SERVER',
      message: 'At least one CPU must stay available to containers',
    });
  }
}

type Tx = Transaction<NyabaseDatabase>;

/**
 * The root placement columns a server PATCH writes. Single placement stores no
 * sticky flag and needs at most one system pool (the caller holds the server
 * row lock, which pool role changes take too).
 */
async function nextRootPlacement(
  transaction: Tx,
  current: ServerRow,
  input: PatchServerRequest,
): Promise<{ root_placement?: RootPlacement; root_placement_sticky?: boolean }> {
  if (input.rootPlacement === undefined && input.rootPlacementSticky === undefined) return {};
  const placement = input.rootPlacement ?? (current.root_placement as RootPlacement);
  if (placement === RootPlacement.Single && input.rootPlacementSticky === true) {
    throw new BadRequestException('Sticky placement needs random placement');
  }
  if (placement === RootPlacement.Single && current.root_placement !== RootPlacement.Single) {
    const systemPools = await transaction.selectFrom('infra.storage_pools')
      .select('id')
      .where('server_id', '=', current.id)
      .where('system_disk', '=', true)
      .orderBy('id')
      .execute();
    if (systemPools.length > 1) {
      throw new ConflictException({
        code: FailureCode.SystemDiskNotSingle,
        message: 'Single root placement needs at most one system pool',
        details: { poolIds: systemPools.map((pool) => pool.id) },
      });
    }
  }
  return {
    root_placement: placement,
    root_placement_sticky: placement === RootPlacement.Single
      ? false
      : input.rootPlacementSticky ?? current.root_placement_sticky,
  };
}

/** Drop the server's claims, intents, containers and their volume attachments. */
async function purgeContainers(transaction: Tx, serverId: string): Promise<void> {
  await transaction
    .deleteFrom('control.reconcile_claims')
    .where((expression) => expression.or([
      expression('server_id', '=', serverId),
      expression('placement_server_id', '=', serverId),
    ]))
    .execute();
  await transaction.deleteFrom('control.intents').where('server_id', '=', serverId).execute();
  await transaction
    .deleteFrom('control.volume_attachments')
    .where('container_id', 'in', transaction
      .selectFrom('control.containers')
      .select('id')
      .where('server_id', '=', serverId))
    .execute();
  await transaction.deleteFrom('control.containers').where('server_id', '=', serverId).execute();
}

/** Local volumes live on one server and go with it. */
async function purgeLocalVolumes(transaction: Tx, serverId: string): Promise<void> {
  const localVolumes = await transaction
    .selectFrom('control.volumes')
    .select('id')
    .where('server_id', '=', serverId)
    .execute();
  for (const volume of localVolumes) {
    await transaction.deleteFrom('control.volume_placements').where('volume_id', '=', volume.id).execute();
    await transaction.deleteFrom('control.volumes').where('id', '=', volume.id).execute();
  }
}

/**
 * Shared backends this server is a registered executor of while no other
 * server (online or not) is, locked so no shared volume is created on them
 * meanwhile. Removing the server leaves nothing able to reach their data.
 */
async function lockBackendsLosingLastExecutor(transaction: Tx, serverId: string): Promise<string[]> {
  // Capacity mutations lock the server before its shared backends.
  await transaction.selectFrom('infra.servers').select('id').where('id', '=', serverId).forUpdate().execute();
  const pools = await transaction
    .selectFrom('infra.storage_pools')
    .select('shared_backend_id')
    .where('server_id', '=', serverId)
    .where('driver', '=', 'cephfs')
    .where('shareable', '=', true)
    .where('registered', '=', true)
    .execute();
  const backendIds = [...new Set(pools
    .map((pool) => pool.shared_backend_id)
    .filter((id): id is string => typeof id === 'string'))].sort();
  if (backendIds.length === 0) return [];
  await transaction
    .selectFrom('infra.shared_backends')
    .select('id')
    .where('id', 'in', backendIds)
    .orderBy('id')
    .forUpdate()
    .execute();
  const stranded: string[] = [];
  for (const backendId of backendIds) {
    const others = await listEligibleDestroyExecutors(transaction, backendId, {
      excludeServerId: serverId,
      includeOffline: true,
    });
    if (others.length === 0) stranded.push(backendId);
  }
  return stranded;
}

/**
 * A shared volume outlives the server's placements while any other executor
 * of its backend exists: attaching it there brings it back. Only on a backend
 * this server was the last executor of (a forced delete) can a pending destroy
 * never run, so it finishes here as `destroy_executor_gone`, as the reconciler
 * would; live volumes there keep their rows (and quota) until another
 * executor is registered, so their data is never left untracked.
 */
async function finishStrandedDestroys(
  transaction: Tx,
  audit: AuditService,
  strandedBackendIds: readonly string[],
): Promise<void> {
  if (strandedBackendIds.length === 0) return;
  const deleting = await transaction
    .selectFrom('control.volumes')
    .select(['id', 'dir_ensured'])
    .where('shared_backend_id', 'in', strandedBackendIds)
    .where('lifecycle_phase', '=', 'deleting')
    .execute();
  for (const volume of deleting) {
    const attachment = await transaction
      .selectFrom('control.volume_attachments')
      .select('id')
      .where('volume_id', '=', volume.id)
      .executeTakeFirst();
    if (attachment) continue;
    await transaction
      .deleteFrom('control.reconcile_claims')
      .where('resource_type', '=', 'volume')
      .where('resource_id', '=', volume.id)
      .execute();
    await transaction
      .deleteFrom('control.intents')
      .where('resource_type', '=', 'volume')
      .where('resource_id', '=', volume.id)
      .execute();
    await transaction.deleteFrom('control.volume_placements').where('volume_id', '=', volume.id).execute();
    await transaction.deleteFrom('control.volumes').where('id', '=', volume.id).execute();
    await audit.append(transaction, null, AuditAction.DeleteVolume, volume.id, 'volume', {
      reason: volume.dir_ensured ? 'destroy_executor_gone' : 'never_mounted',
    });
  }
}

/** Grants, bundles, lapses, assignments, addresses, pools and finally the server row. */
async function purgeGrantsAndInventory(transaction: Tx, serverId: string): Promise<void> {
  await transaction
    .deleteFrom('control.access_lapses')
    .where((expression) => expression.or([
      expression.and([
        expression('resource_kind', '=', 'server'),
        expression('resource_id', '=', serverId),
      ]),
      expression.and([
        expression('resource_kind', '=', 'storage_pool'),
        expression('resource_id', 'in', transaction
          .selectFrom('infra.storage_pools')
          .select('id')
          .where('server_id', '=', serverId)),
      ]),
    ]))
    .execute();
  // Data-disk grants go with their server grants (foreign key cascade), then the bundles.
  await transaction.deleteFrom('iam.server_grants').where('server_id', '=', serverId).execute();
  await transaction.deleteFrom('iam.grant_bundles').where('server_id', '=', serverId).execute();
  await transaction.deleteFrom('infra.image_server_assignments').where('server_id', '=', serverId).execute();
  await transaction.deleteFrom('control.container_network_claims').where('server_id', '=', serverId).execute();
  await transaction.deleteFrom('infra.ip_pool_servers').where('server_id', '=', serverId).execute();
  await transaction.deleteFrom('infra.storage_pools').where('server_id', '=', serverId).execute();
  await transaction.deleteFrom('infra.servers').where('id', '=', serverId).execute();
}

async function countServerResources(
  transaction: Tx,
  serverId: string,
  strandedBackendIds: readonly string[],
): Promise<{ containers: number; localVolumes: number; strandedSharedVolumes: number }> {
  const [containers, localVolumes, strandedSharedVolumes] = await Promise.all([
    transaction.selectFrom('control.containers')
      .select(sql<number>`count(*)::integer`.as('count'))
      .where('server_id', '=', serverId)
      .executeTakeFirstOrThrow(),
    transaction.selectFrom('control.volumes')
      .select(sql<number>`count(*)::integer`.as('count'))
      .where('server_id', '=', serverId)
      .executeTakeFirstOrThrow(),
    strandedBackendIds.length === 0
      ? { count: 0 }
      : transaction.selectFrom('control.volumes')
        .select(sql<number>`count(*)::integer`.as('count'))
        .where('shared_backend_id', 'in', strandedBackendIds)
        .executeTakeFirstOrThrow(),
  ]);
  return {
    containers: containers.count,
    localVolumes: localVolumes.count,
    strandedSharedVolumes: strandedSharedVolumes.count,
  };
}

/** Remove every control-plane row that depends on a server, in dependency order. */
async function purgeServerControlPlane(
  transaction: Tx,
  audit: AuditService,
  serverId: string,
  strandedBackendIds: readonly string[],
): Promise<void> {
  await purgeContainers(transaction, serverId);
  await purgeLocalVolumes(transaction, serverId);
  const dropped = await transaction.deleteFrom('control.volume_placements')
    .where('server_id', '=', serverId)
    .returning('volume_id')
    .execute();
  // A shrink no longer waits for a catalog that went with the server.
  await releaseSettledShrinkReservations(transaction, dropped.map((row) => row.volume_id));
  await finishStrandedDestroys(transaction, audit, strandedBackendIds);
  await purgeGrantsAndInventory(transaction, serverId);
}
