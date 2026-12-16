import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Kysely, Transaction } from 'kysely';
import { sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import {
  AuditAction,
  type CreateUserTagRequest,
  FailureCode,
  MAX_USER_TAGS,
  Role,
  type UpdateUserTagRequest,
  type UserTagDto,
  type UserTagSummaryDto,
  UserStatus,
} from '@nyabase/common';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { PG_DATABASE } from '../platform/persistence-pg/tokens.js';
import { PgTransactionManager } from '../platform/persistence-pg/transaction.js';
import { AuditService } from '../iam/audit.service.js';
import { type Actor, requireUserId } from '../iam/actor.js';
import {
  assertActorRole,
  lockIamPolicy,
  pruneUnusedTagsInTransaction,
} from '../iam/administration.js';

type Executor = Kysely<NyabaseDatabase> | Transaction<NyabaseDatabase>;

@Injectable()
export class UserTagsService {
  constructor(
    @Inject(PG_DATABASE)
    private readonly database: Kysely<NyabaseDatabase>,
    private readonly transactions: PgTransactionManager,
    private readonly audit: AuditService,
  ) {}

  async list(): Promise<UserTagDto[]> {
    const tags = await this.database.selectFrom('iam.user_tags')
      .selectAll()
      .orderBy(sql`lower(name)`)
      .orderBy('id')
      .execute();
    if (tags.length === 0) return [];

    const [userCounts, clientCounts] = await Promise.all([
      this.database.selectFrom('iam.user_tag_assignments as uta')
        .innerJoin('iam.users as u', 'u.id', 'uta.user_id')
        .select(['uta.tag_id', sql<number>`count(*)::integer`.as('count')])
        .where('u.status', '!=', UserStatus.Deleted)
        .groupBy('uta.tag_id')
        .execute(),
      this.database.selectFrom('iam.oidc_client_tag_grants')
        .select(['tag_id', sql<number>`count(*)::integer`.as('count')])
        .groupBy('tag_id')
        .execute(),
    ]);
    const usersByTag = new Map(userCounts.map((row) => [row.tag_id, row.count]));
    const clientsByTag = new Map(clientCounts.map((row) => [row.tag_id, row.count]));

    return tags.map((tag) => this.toDto(tag, usersByTag.get(tag.id) ?? 0, clientsByTag.get(tag.id) ?? 0));
  }

  async create(actor: Actor, dto: CreateUserTagRequest): Promise<UserTagDto> {
    const actorId = requireUserId(actor);
    return this.transactions.run(async (transaction) => {
      await lockIamPolicy(transaction);
      await assertActorRole(transaction, actorId, Role.UserAdmin);

      const countRow = await transaction.selectFrom('iam.user_tags')
        .select(sql<number>`count(*)::integer`.as('count'))
        .executeTakeFirstOrThrow();
      if (countRow.count >= MAX_USER_TAGS) {
        throw new ConflictException({
          code: FailureCode.UserTagLimitReached,
          message: `At most ${MAX_USER_TAGS} user tags are supported`,
        });
      }
      await this.assertNameAvailable(transaction, dto.name);

      const now = new Date();
      const inserted = await transaction.insertInto('iam.user_tags').values({
        id: randomUUID(),
        name: dto.name,
        description: dto.description ?? null,
        revision: 1,
        created_at: now,
        updated_at: now,
      }).returningAll().executeTakeFirstOrThrow();

      await this.audit.append(
        transaction,
        actorId,
        AuditAction.CreateUserTag,
        inserted.id,
        'user_tag',
        { name: inserted.name },
      );
      return this.toDto(inserted, 0, 0);
    });
  }

  async update(actor: Actor, id: string, dto: UpdateUserTagRequest): Promise<UserTagDto> {
    const actorId = requireUserId(actor);
    return this.transactions.run(async (transaction) => {
      await lockIamPolicy(transaction);
      await assertActorRole(transaction, actorId, Role.UserAdmin);

      const existing = await transaction.selectFrom('iam.user_tags')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!existing) throw new NotFoundException('User tag not found');
      if (Number(existing.revision) !== dto.expectedRevision) {
        throw new ConflictException({
          code: FailureCode.RevisionConflict,
          message: 'User tag changed concurrently; reload and retry',
          details: { currentRevision: Number(existing.revision) },
        });
      }
      if (dto.name !== undefined && dto.name.toLowerCase() !== existing.name.toLowerCase()) {
        await this.assertNameAvailable(transaction, dto.name, id);
      }
      const nextRevision = Number(existing.revision) + 1;
      const updated = await transaction.updateTable('iam.user_tags').set({
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.description !== undefined ? { description: dto.description } : {}),
        revision: nextRevision,
        updated_at: new Date(),
      }).where('id', '=', id).returningAll().executeTakeFirstOrThrow();

      await this.audit.append(
        transaction,
        actorId,
        AuditAction.UpdateUserTag,
        id,
        'user_tag',
        {
          name: updated.name,
          nameChanged: dto.name !== undefined && dto.name !== existing.name,
          descriptionChanged: dto.description !== undefined,
          revision: nextRevision,
        },
      );
      const [userCount, clientCount] = await this.countsFor(transaction, id);
      return this.toDto(updated, userCount, clientCount);
    });
  }

  async delete(actor: Actor, id: string): Promise<{ deleted: boolean }> {
    const actorId = requireUserId(actor);
    return this.transactions.run(async (transaction) => {
      await lockIamPolicy(transaction);
      await assertActorRole(transaction, actorId, Role.UserAdmin);

      const existing = await transaction.selectFrom('iam.user_tags')
        .select(['id', 'name'])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!existing) throw new NotFoundException('User tag not found');

      const referencingClients = await transaction.selectFrom('iam.oidc_client_tag_grants as tg')
        .innerJoin('iam.oidc_clients as c', 'c.id', 'tg.client_id')
        .select(['c.id', 'c.name'])
        .where('tg.tag_id', '=', id)
        .orderBy('c.name')
        .execute();
      if (referencingClients.length > 0) {
        throw new ConflictException({
          code: FailureCode.UserTagInUse,
          message: `Tag "${existing.name}" is still used by OIDC clients`,
          details: { clients: referencingClients },
        });
      }

      await transaction.deleteFrom('iam.user_tags').where('id', '=', id).execute();
      await this.audit.append(
        transaction,
        actorId,
        AuditAction.DeleteUserTag,
        id,
        'user_tag',
        { name: existing.name },
      );
      return { deleted: true };
    });
  }

  /** Clean up tag assignments and OIDC data when an account is permanently deleted. */
  deleteUserOidcData(
    transaction: Transaction<NyabaseDatabase>,
    userId: string,
  ): Promise<void> {
    return deleteUserOidcDataInTransaction(transaction, userId);
  }

  private async assertNameAvailable(
    transaction: Transaction<NyabaseDatabase>,
    name: string,
    excludeId?: string,
  ): Promise<void> {
    let query = transaction.selectFrom('iam.user_tags')
      .select('id')
      .where(sql<boolean>`lower(btrim(name)) = ${name.toLowerCase()}`);
    if (excludeId) query = query.where('id', '!=', excludeId);
    const conflict = await query.executeTakeFirst();
    if (conflict) {
      throw new ConflictException({
        code: FailureCode.UserTagConflict,
        message: `User tag "${name}" already exists`,
      });
    }
  }

  private async countsFor(
    executor: Executor,
    tagId: string,
  ): Promise<[number, number]> {
    const [users, clients] = await Promise.all([
      executor.selectFrom('iam.user_tag_assignments as uta')
        .innerJoin('iam.users as u', 'u.id', 'uta.user_id')
        .select(sql<number>`count(*)::integer`.as('count'))
        .where('uta.tag_id', '=', tagId)
        .where('u.status', '!=', UserStatus.Deleted)
        .executeTakeFirstOrThrow(),
      executor.selectFrom('iam.oidc_client_tag_grants')
        .select(sql<number>`count(*)::integer`.as('count'))
        .where('tag_id', '=', tagId)
        .executeTakeFirstOrThrow(),
    ]);
    return [users.count, clients.count];
  }

  private toDto(
    row: {
      id: string;
      name: string;
      description: string | null;
      revision: string;
      created_at: Date;
      updated_at: Date;
    },
    userCount: number,
    oidcClientCount: number,
  ): UserTagDto {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      revision: Number(row.revision),
      userCount,
      oidcClientCount,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }
}

/** Batch-load tag summaries for a set of users (one query total). */
export async function loadTagsByUserIds(
  executor: Executor,
  userIds: readonly string[],
): Promise<Map<string, UserTagSummaryDto[]>> {
  const result = new Map<string, UserTagSummaryDto[]>();
  if (userIds.length === 0) return result;
  const rows = await executor.selectFrom('iam.user_tag_assignments as uta')
    .innerJoin('iam.user_tags as t', 't.id', 'uta.tag_id')
    .select(['uta.user_id', 't.id', 't.name'])
    .where('uta.user_id', 'in', [...new Set(userIds)])
    .orderBy(sql`lower(t.name)`)
    .orderBy('t.id')
    .execute();
  for (const row of rows) {
    const list = result.get(row.user_id) ?? [];
    list.push({ id: row.id, name: row.name });
    result.set(row.user_id, list);
  }
  return result;
}

/**
 * Replace a user's tag assignments inside an existing transaction and revoke
 * any OIDC tokens/consents for clients the user lost access to.
 */
export async function replaceUserTagsInTransaction(
  transaction: Transaction<NyabaseDatabase>,
  userId: string,
  tagIds: readonly string[],
): Promise<void> {
  if (tagIds.length > 0) {
    const found = await transaction.selectFrom('iam.user_tags')
      .select('id')
      .where('id', 'in', [...tagIds])
      .forKeyShare()
      .execute();
    if (found.length !== tagIds.length) {
      throw new BadRequestException('One or more user tags do not exist');
    }
  }
  const previous = await transaction.selectFrom('iam.user_tag_assignments')
    .select('tag_id')
    .where('user_id', '=', userId)
    .execute();
  const nextSet = new Set(tagIds);
  const removedTagIds = previous
    .map((row) => row.tag_id)
    .filter((tagId) => !nextSet.has(tagId));

  await transaction.deleteFrom('iam.user_tag_assignments')
    .where('user_id', '=', userId)
    .execute();
  if (tagIds.length > 0) {
    const now = new Date();
    await transaction.insertInto('iam.user_tag_assignments')
      .values(tagIds.map((tagId) => ({ user_id: userId, tag_id: tagId, created_at: now })))
      .execute();
  }
  await sql`
    UPDATE iam.oidc_access_tokens AS t
    SET revoked = true
    WHERE t.user_id = ${userId}::uuid
      AND NOT t.revoked
      AND NOT EXISTS (
        SELECT 1 FROM iam.effective_oidc_client_access AS a
        WHERE a.user_id = t.user_id AND a.client_id = t.client_id
      )
  `.execute(transaction);
  await sql`
    UPDATE iam.oidc_refresh_tokens AS t
    SET revoked = true
    WHERE t.user_id = ${userId}::uuid
      AND NOT t.revoked
      AND NOT EXISTS (
        SELECT 1 FROM iam.effective_oidc_client_access AS a
        WHERE a.user_id = t.user_id AND a.client_id = t.client_id
      )
  `.execute(transaction);
  await sql`
    DELETE FROM iam.oidc_consents AS c
    WHERE c.user_id = ${userId}::uuid
      AND NOT EXISTS (
        SELECT 1 FROM iam.effective_oidc_client_access AS a
        WHERE a.user_id = c.user_id AND a.client_id = c.client_id
      )
  `.execute(transaction);
  await pruneUnusedTagsInTransaction(transaction, removedTagIds);
}

/** Clean up tag assignments and OIDC data when an account is permanently deleted. */
export async function deleteUserOidcDataInTransaction(
  transaction: Transaction<NyabaseDatabase>,
  userId: string,
): Promise<void> {
  const removed = await transaction.deleteFrom('iam.user_tag_assignments')
    .where('user_id', '=', userId)
    .returning('tag_id')
    .execute();
  await transaction.deleteFrom('iam.oidc_client_user_grants').where('user_id', '=', userId).execute();
  await transaction.deleteFrom('iam.oidc_consents').where('user_id', '=', userId).execute();
  await transaction.deleteFrom('iam.oidc_authorization_codes').where('user_id', '=', userId).execute();
  await transaction.deleteFrom('iam.oidc_access_tokens').where('user_id', '=', userId).execute();
  await transaction.deleteFrom('iam.oidc_refresh_tokens').where('user_id', '=', userId).execute();
  await pruneUnusedTagsInTransaction(transaction, removed.map((row) => row.tag_id));
}
