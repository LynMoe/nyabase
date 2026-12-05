import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Transaction } from 'kysely';
import {
  AuditAction,
  ContainerPhase,
  FailureCode,
  MAX_CONTAINER_SHARES,
  Role,
  UserStatus,
  type ContainerShareDto,
  type ListScope,
} from '@nyabase/common';
import { requireUserId, type Actor } from '../iam/actor.js';
import { assertActorRole } from '../iam/administration.js';
import { AuditService } from '../iam/audit.service.js';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { PgTransactionManager } from '../platform/persistence-pg/transaction.js';
import { afterCommit } from '../platform/post-commit.js';
import { ProxySnapshotNotifierService } from '../proxy-snapshots/proxy-snapshot-notifier.service.js';
import { ConsoleBridgeGateway } from '../containers/console-bridge.gateway.js';
import { ContainerControlRepository, type ContainerAccessRow } from '../containers/container-control.repository.js';
import { assertCanAccess } from '../containers/container-rules.js';
import { ContainerSharesRepository, type ContainerShareRow } from './container-shares.repository.js';
import { ContainerSshConvergenceService } from '../containers/container-ssh.js';

function toDto(row: ContainerShareRow): ContainerShareDto {
  return {
    userId: row.user_id,
    username: row.username,
    displayName: row.display_name,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
  };
}

/**
 * Who else may enter a container. The owner (or a user admin with
 * `scope=all`) shares it with other active users and unshares it; a user it
 * is shared with sees the list and may leave. What a share allows is decided
 * by `assertCanAccess`; this service keeps the places that act on it in step:
 * the guest's authorized_keys (a key sync intent in the same transaction),
 * the SSH proxy routes (snapshot invalidated on commit) and open consoles
 * (closed on commit when a share is removed).
 */
@Injectable()
export class ContainerSharesService {
  constructor(
    private readonly transactions: PgTransactionManager,
    private readonly containers: ContainerControlRepository,
    private readonly shares: ContainerSharesRepository,
    private readonly audit: AuditService,
    private readonly sshConvergence: ContainerSshConvergenceService,
    private readonly proxySnapshots: ProxySnapshotNotifierService,
    private readonly consoles: ConsoleBridgeGateway,
  ) {}

  async list(actor: Actor, containerId: string, scope: ListScope = 'mine'): Promise<ContainerShareDto[]> {
    const container = await this.containers.find(containerId);
    if (!container) throw new NotFoundException('Container not found');
    assertCanAccess(actor, container, scope, 'view');
    return (await this.shares.list(containerId)).map(toDto);
  }

  /** Idempotent: sharing again with the same user returns the existing share. */
  async share(
    actor: Actor,
    containerId: string,
    userId: string,
    scope: ListScope = 'mine',
  ): Promise<ContainerShareDto> {
    // Read committed: the administrator re-check must see a demotion committed
    // while it waited for the IAM lock, and the shares are read after the
    // container lock, so concurrent shares of one container queue up.
    return this.transactions.run(async (transaction) => {
      const container = await this.lockManaged(transaction, actor, containerId, scope);
      // Only an active container takes the key sync below; one being created
      // writes the keys it read before this commits.
      if (container.lifecycle_phase !== ContainerPhase.Active) {
        throw new ConflictException({
          code: FailureCode.InstanceBusy,
          message: 'Only an active container can be shared',
        });
      }
      if (userId === container.owner_id) {
        throw new BadRequestException({
          code: FailureCode.InvalidInput,
          message: 'The owner already has the container',
        });
      }
      const user = await this.shares.lockUser(userId, transaction);
      if (!user || user.status !== UserStatus.Active) throw new NotFoundException('User not found');
      const current = await this.shares.list(containerId, transaction);
      const existing = current.find((share) => share.user_id === userId);
      if (existing) return toDto(existing);
      if (current.length >= MAX_CONTAINER_SHARES) {
        throw new ConflictException({
          code: FailureCode.ContainerShareLimit,
          message: `A container can be shared with at most ${MAX_CONTAINER_SHARES} users`,
          details: { containerId, limit: MAX_CONTAINER_SHARES },
        });
      }
      const inserted = await this.shares.insert({ containerId, userId, createdBy: actor.userId }, transaction);
      await this.audit.append(transaction, actor.userId, AuditAction.ShareContainer, containerId, 'container', {
        userId,
        username: user.username,
      });
      await this.sharesChanged(transaction, actor, containerId, false);
      return toDto({ user_id: userId, username: user.username, display_name: user.display_name, ...inserted });
    }, { isolationLevel: 'read committed', maxAttempts: 5 });
  }

  /**
   * The owner (or a user admin with `scope=all`) removes anyone; a user the
   * container is shared with removes only themselves (leaves). Idempotent.
   */
  async unshare(
    actor: Actor,
    containerId: string,
    userId: string,
    scope: ListScope = 'mine',
  ): Promise<void> {
    await this.transactions.run(async (transaction) => {
      // Leaving takes no right but the share itself, so leaving twice (or a
      // container deleted since) is a no-op too.
      const leaving = scope === 'mine' && actor.userId === userId;
      const container = leaving
        ? await this.containers.lock(containerId, transaction)
        : await this.lockManaged(transaction, actor, containerId, scope);
      if (!container) return;
      const shared = (await this.shares.list(containerId, transaction)).find((share) => share.user_id === userId);
      if (!shared || !await this.shares.delete(containerId, userId, transaction)) return;
      await this.audit.append(transaction, actor.userId, AuditAction.UnshareContainer, container.id, 'container', {
        userId,
        username: shared.username,
      });
      await this.sharesChanged(transaction, actor, containerId, true);
      afterCommit(transaction, () => this.consoles.closeForContainer(userId, containerId));
    }, { isolationLevel: 'read committed', maxAttempts: 5 });
  }

  private async lock(transaction: Transaction<NyabaseDatabase>, containerId: string): Promise<ContainerAccessRow> {
    const container = await this.containers.lock(containerId, transaction);
    if (!container) throw new NotFoundException('Container not found');
    return container;
  }

  /** The container, locked, if the actor may change who it is shared with. */
  private async lockManaged(
    transaction: Transaction<NyabaseDatabase>,
    actor: Actor,
    containerId: string,
    scope: ListScope,
  ): Promise<ContainerAccessRow> {
    const container = await this.lock(transaction, containerId);
    const access = assertCanAccess(actor, container, scope, 'manage');
    if (access === 'admin') await assertActorRole(transaction, requireUserId(actor), Role.UserAdmin);
    return container;
  }

  /**
   * Rewrite the guest's keys in this transaction; re-route the SSH proxy once
   * it commits. A removal is a revocation: its key sync runs on a parked
   * container too.
   */
  private async sharesChanged(
    transaction: Transaction<NyabaseDatabase>,
    actor: Actor,
    containerId: string,
    removal: boolean,
  ): Promise<void> {
    await this.sshConvergence.enqueueInTransaction(
      transaction,
      containerId,
      'sync_user_ssh_keys',
      actor.userId,
      { despiteAttention: removal },
    );
    afterCommit(transaction, () => this.proxySnapshots.invalidate('container_shares_changed'));
  }
}
