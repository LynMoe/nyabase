import {
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AuditAction,
  FailureCode,
  zPatchServerGpuRequest,
  type GpuDevicesResponseDto,
  type GpuGrant,
  type GpuHealthDto,
  type ListScope,
  type GpuSupportDto,
  type NodeMetricSample,
  type ServerGpuDto,
  Role,
} from '@nyabase/common';
import { sql, type Kysely } from 'kysely';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { PG_DATABASE } from '../platform/persistence-pg/tokens.js';
import { SHARED_WITH } from '../platform/persistence-pg/container-shares.js';
import { PgTransactionManager } from '../platform/persistence-pg/transaction.js';
import { resolveServerAccess } from '../iam/effective-access.js';
import { AuditService } from '../iam/audit.service.js';
import { assertListScope, type Actor, requireUserId } from '../iam/actor.js';
import { INCUS_CLIENT_FACTORY, type IncusClientFactory } from '../incus/incus-client.factory.js';
import { AgentNodeMetricsPullAdapter } from '../metrics/node-metrics-pull.adapter.js';
import { assertGpuCanDisable, gpuOccupiedError, isGpuOccupiedSqlError } from './admit.js';
import { GpuClaimsRepository } from './gpu-claims.repository.js';
import { gpuInventoryFromResources, listGpuDevices, refreshGpuHealth, probeGpuSupport } from './inventory.js';
import { assertActorRole } from '../iam/administration.js';

const FAILED_HOST_PROBE: GpuSupportDto = {
  supported: null,
  checks: [{
    id: 'probe',
    label: '模块自检',
    status: 'unknown',
    detail: '自检失败',
  }],
};

@Injectable()
export class GpuService {
  constructor(
    @Inject(PG_DATABASE) private readonly database: Kysely<NyabaseDatabase>,
    private readonly transactions: PgTransactionManager,
    private readonly claims: GpuClaimsRepository,
    private readonly audit: AuditService,
    @Inject(INCUS_CLIENT_FACTORY) private readonly clients: IncusClientFactory,
    private readonly nodeMetrics: AgentNodeMetricsPullAdapter,
  ) {}

  /** Admin view: switch, operational health, claim count, and host prerequisites. */
  async getServerGpu(serverId: string): Promise<ServerGpuDto> {
    const server = await this.requireServer(serverId);
    const { resources, metricSamples } = await this.loadInventory(serverId);
    const occupiedDeviceCount = await this.claims.countForServer(serverId);
    return {
      enabled: server.gpu_enabled === true,
      health: server.gpu_health as GpuHealthDto,
      occupiedDeviceCount,
      support: this.probeSupportSafe(resources, metricSamples),
    };
  }

  async setEnabled(actorId: string, serverId: string, body: unknown): Promise<ServerGpuDto> {
    const input = zPatchServerGpuRequest.parse(body);
    await this.requireServer(serverId);
    if (input.enabled) {
      await this.transactions.run(async (transaction) => {
        await assertActorRole(transaction, actorId, Role.Admin);
        await transaction
          .updateTable('infra.servers')
          .set({ gpu_enabled: true, gpu_enabled_by: actorId })
          .where('id', '=', serverId)
          .execute();
        await this.audit.append(
          transaction,
          actorId,
          AuditAction.UpdateServerGpu,
          serverId,
          'server',
          { enabled: true },
        );
      });
      const { resources, metricSamples } = await this.loadInventory(serverId);
      await this.refreshHealth(serverId, resources, metricSamples);
    } else {
      try {
        await this.transactions.run(async (transaction) => {
          await assertActorRole(transaction, actorId, Role.Admin);
          await assertGpuCanDisable({
            count: async () => await this.claims.countForServer(serverId, transaction)
              + await this.claims.countOccupyingContainers(serverId, transaction),
          });
          await transaction
            .updateTable('infra.servers')
            .set({ gpu_enabled: false })
            .where('id', '=', serverId)
            .execute();
          await this.audit.append(
            transaction,
            actorId,
            AuditAction.UpdateServerGpu,
            serverId,
            'server',
            { enabled: false },
          );
        });
      } catch (error) {
        if (isGpuOccupiedSqlError(error)) throw gpuOccupiedError();
        throw error;
      }
    }
    return this.getServerGpu(serverId);
  }

  /**
   * `scope=mine`: devices the caller's grant allows, or with `containerId` the
   * cards that container holds, for its owner or a user it is shared with (it
   * runs on the owner's grant, so theirs is not asked); `scope=all`: the full
   * inventory (`ManageServers`/`ManageGrants`).
   */
  async listDevices(
    actor: Actor,
    serverId: string,
    scope: ListScope,
    containerId?: string,
  ): Promise<GpuDevicesResponseDto> {
    assertListScope(actor, scope, Role.UserAdmin);
    if (scope === 'all') return this.listAllDevices(serverId);
    return containerId === undefined
      ? this.listGrantedDevices(requireUserId(actor), serverId)
      : this.listContainerDevices(requireUserId(actor), serverId, containerId);
  }

  private async listContainerDevices(userId: string, serverId: string, containerId: string): Promise<GpuDevicesResponseDto> {
    const container = await this.database.selectFrom('control.containers')
      .select(['owner_id', 'server_id', 'lifecycle_phase', SHARED_WITH])
      .where('id', '=', containerId)
      .executeTakeFirst();
    const visible = container !== undefined
      && container.server_id === serverId
      && container.lifecycle_phase !== 'deleting'
      && (container.owner_id === userId || container.shared_with.includes(userId));
    if (!visible) throw new NotFoundException('Container not found');
    const [{ resources, metricSamples }, pciAddresses, enabled] = await Promise.all([
      this.loadInventory(serverId),
      this.claims.listForContainer(containerId),
      this.claims.isEnabled(serverId),
    ]);
    return {
      items: listGpuDevices({ resources, metricSamples, grant: { pciAddresses }, admin: false }),
      enabled,
    };
  }

  private async listAllDevices(serverId: string): Promise<GpuDevicesResponseDto> {
    const server = await this.requireServer(serverId);
    const { resources, metricSamples } = await this.loadInventory(serverId);
    return {
      items: listGpuDevices({ resources, metricSamples, grant: null, admin: true }),
      enabled: server.gpu_enabled === true,
    };
  }

  /** Devices the caller's server grant allows; unavailable while GPU is disabled. */
  private async listGrantedDevices(userId: string, serverId: string): Promise<GpuDevicesResponseDto> {
    const grant = await resolveServerAccess(this.database, userId, serverId);
    if (!grant) {
      throw new NotFoundException('Server not found');
    }
    if (!(await this.claims.isEnabled(serverId))) {
      throw new NotFoundException({
        code: FailureCode.GpuNotEnabled,
        message: 'GPU is not enabled on this server',
      });
    }
    const { resources, metricSamples } = await this.loadInventory(serverId);
    const allowed: GpuGrant = { pciAddresses: grant.gpuPciAddresses };
    return {
      items: listGpuDevices({ resources, metricSamples, grant: allowed, admin: false }),
      enabled: true,
    };
  }

  /**
   * Health, plus the server's observed NVIDIA cards when its Incus resources
   * were read: grants pick their GPUs from that list (`iam.effective_server_access`).
   */
  async refreshHealth(
    serverId: string,
    resources: unknown,
    metricSamples: readonly NodeMetricSample[],
  ): Promise<void> {
    if (resources !== null && resources !== undefined) {
      const observed = [...new Set(gpuInventoryFromResources(resources).map((card) => card.pciAddress))].sort();
      await this.database.updateTable('infra.servers')
        .set({ observed_gpu_pci_addresses: observed })
        .where('id', '=', serverId)
        .where(sql<boolean>`observed_gpu_pci_addresses IS DISTINCT FROM ${observed}::text[]`)
        .execute();
    }
    await refreshGpuHealth({
      health: this.claims.health(serverId),
      resources,
      metricSamples,
    });
  }

  private probeSupportSafe(
    resources: unknown,
    metricSamples: readonly NodeMetricSample[],
  ): GpuSupportDto {
    try {
      return probeGpuSupport({ resources, metricSamples });
    } catch {
      return FAILED_HOST_PROBE;
    }
  }

  private async requireServer(serverId: string) {
    const row = await this.database
      .selectFrom('infra.servers')
      .select(['id', 'gpu_enabled', 'gpu_health'])
      .where('id', '=', serverId)
      .executeTakeFirst();
    if (!row) throw new NotFoundException('Server not found');
    return row;
  }

  private async loadInventory(serverId: string): Promise<{
    resources: unknown;
    metricSamples: readonly NodeMetricSample[];
  }> {
    let resources: unknown = null;
    try {
      resources = (await this.clients.get(serverId).then((client) => client.getResources())).metadata;
    } catch {
      resources = null;
    }
    let metricSamples: NodeMetricSample[] = [];
    try {
      const pulled = await this.nodeMetrics.pull(serverId);
      metricSamples = [...(pulled.report?.samples ?? [])];
    } catch {
      metricSamples = [];
    }
    return { resources, metricSamples };
  }
}
