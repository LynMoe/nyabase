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
  type CreateOidcClientRequest,
  type CreateOidcClientResponse,
  FailureCode,
  OIDC_MAX_CLIENTS,
  type OidcClientDto,
  type OidcClientEffectiveUserDto,
  OidcClientType,
  Role,
  type RotateOidcClientSecretRequest,
  type RotateOidcClientSecretResponse,
  type UpdateOidcClientRequest,
  UserStatus,
} from '@nyabase/common';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { PG_DATABASE } from '../platform/persistence-pg/tokens.js';
import { PgTransactionManager } from '../platform/persistence-pg/transaction.js';
import { lockOidcPolicy } from '../platform/persistence-pg/advisory-locks.js';
import { AuditService } from '../iam/audit.service.js';
import { type Actor, requireUserId } from '../iam/actor.js';
import {
  assertActorRole,
  pruneUnusedTagsInTransaction,
  resolveOrCreateTagIdsByNames,
} from '../iam/administration.js';
import { OidcClientsRepository } from './oidc-clients.repository.js';
import { generateOpaqueToken, secretPrefix, sha256Hex } from './oidc-crypto.js';

@Injectable()
export class OidcClientsService {
  constructor(
    @Inject(PG_DATABASE)
    private readonly database: Kysely<NyabaseDatabase>,
    private readonly transactions: PgTransactionManager,
    private readonly clients: OidcClientsRepository,
    private readonly audit: AuditService,
  ) {}

  list(): Promise<OidcClientDto[]> {
    return this.clients.listDtos(this.database);
  }

  async get(id: string): Promise<OidcClientDto> {
    const client = await this.clients.findDtoById(id, this.database);
    if (!client) throw new NotFoundException('OIDC client not found');
    return client;
  }

  async effectiveUsers(id: string): Promise<OidcClientEffectiveUserDto[]> {
    const existing = await this.clients.findById(id, this.database);
    if (!existing) throw new NotFoundException('OIDC client not found');
    return this.clients.listEffectiveUsers(id, this.database);
  }

  async create(actor: Actor, dto: CreateOidcClientRequest): Promise<CreateOidcClientResponse> {
    const actorId = requireUserId(actor);
    const confidential = dto.clientType === OidcClientType.Confidential;
    const rawSecret = confidential ? generateOpaqueToken('nyas_', 32) : null;
    const clientIdentifier = dto.clientId ?? generateOpaqueToken('nyac_', 18);
    const requirePkce = confidential ? (dto.requirePkce ?? false) : true;

    const client = await this.transactions.run(async (transaction) => {
      await assertActorRole(transaction, actorId, Role.Admin);
      await lockOidcPolicy(transaction);

      const total = await transaction.selectFrom('iam.oidc_clients')
        .select(sql<number>`count(*)::integer`.as('count'))
        .executeTakeFirstOrThrow();
      if (total.count >= OIDC_MAX_CLIENTS) {
        throw new ConflictException({
          code: FailureCode.OidcClientLimitReached,
          message: `At most ${OIDC_MAX_CLIENTS} OIDC clients are supported`,
        });
      }
      await this.assertUniqueIdentity(transaction, dto.name, clientIdentifier);
      const authorizedTagIds = dto.authorizedTags !== undefined
        ? await resolveOrCreateTagIdsByNames(transaction, dto.authorizedTags, this.audit, actorId)
        : (dto.authorizedTagIds ?? []);
      await this.validateGrantTargets(transaction, authorizedTagIds, dto.authorizedUserIds);

      const id = randomUUID();
      const now = new Date();
      await transaction.insertInto('iam.oidc_clients').values({
        id,
        client_id: clientIdentifier,
        name: dto.name,
        description: dto.description ?? null,
        client_type: dto.clientType,
        client_secret_hash: rawSecret ? sha256Hex(rawSecret) : null,
        client_secret_prefix: rawSecret ? secretPrefix(rawSecret) : null,
        redirect_uris: dto.redirectUris,
        allowed_scopes: dto.allowedScopes,
        require_pkce: requirePkce,
        skip_consent: dto.skipConsent,
        allow_all_users: dto.allowAllUsers,
        enabled: dto.enabled,
        revision: 1,
        created_by: actorId,
        created_at: now,
        updated_at: now,
      }).execute();

      await this.writeGrantTargets(transaction, id, authorizedTagIds, dto.authorizedUserIds, now);

      await this.audit.append(
        transaction,
        actorId,
        AuditAction.CreateOidcClient,
        id,
        'oidc_client',
        {
          name: dto.name,
          clientId: clientIdentifier,
          clientType: dto.clientType,
          allowedScopes: dto.allowedScopes,
          allowAllUsers: dto.allowAllUsers,
          authorizedTagCount: authorizedTagIds.length,
          authorizedUserCount: dto.authorizedUserIds.length,
        },
      );
      const hydrated = await this.clients.findDtoById(id, transaction);
      if (!hydrated) throw new Error('Inserted OIDC client could not be loaded');
      return hydrated;
    });

    return { client, clientSecret: rawSecret };
  }

  async update(actor: Actor, id: string, dto: UpdateOidcClientRequest): Promise<OidcClientDto> {
    const actorId = requireUserId(actor);
    return this.transactions.run(async (transaction) => {
      await assertActorRole(transaction, actorId, Role.Admin);
      await lockOidcPolicy(transaction);

      const existing = await transaction.selectFrom('iam.oidc_clients')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!existing) throw new NotFoundException('OIDC client not found');
      if (Number(existing.revision) !== dto.expectedRevision) {
        throw new ConflictException({
          code: FailureCode.RevisionConflict,
          message: 'OIDC client changed concurrently; reload and retry',
          details: { currentRevision: Number(existing.revision) },
        });
      }
      if (existing.client_type === OidcClientType.Public && dto.requirePkce === false) {
        throw new BadRequestException('Public clients must require PKCE');
      }
      if (dto.name !== undefined && dto.name.toLowerCase() !== existing.name.toLowerCase()) {
        await this.assertUniqueIdentity(transaction, dto.name, undefined, id);
      }
      const updatingTags = dto.authorizedTags !== undefined || dto.authorizedTagIds !== undefined;
      const nextTagIds = dto.authorizedTags !== undefined
        ? await resolveOrCreateTagIdsByNames(transaction, dto.authorizedTags, this.audit, actorId)
        : dto.authorizedTagIds;
      if (updatingTags || dto.authorizedUserIds !== undefined) {
        await this.validateGrantTargets(
          transaction,
          nextTagIds ?? [],
          dto.authorizedUserIds ?? [],
        );
      }

      const now = new Date();
      const nextRevision = Number(existing.revision) + 1;
      await transaction.updateTable('iam.oidc_clients').set({
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.description !== undefined ? { description: dto.description } : {}),
        ...(dto.redirectUris !== undefined ? { redirect_uris: dto.redirectUris } : {}),
        ...(dto.allowedScopes !== undefined ? { allowed_scopes: dto.allowedScopes } : {}),
        ...(dto.requirePkce !== undefined ? { require_pkce: dto.requirePkce } : {}),
        ...(dto.skipConsent !== undefined ? { skip_consent: dto.skipConsent } : {}),
        ...(dto.allowAllUsers !== undefined ? { allow_all_users: dto.allowAllUsers } : {}),
        ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
        revision: nextRevision,
        updated_at: now,
      }).where('id', '=', id).execute();

      let removedTagIds: string[] = [];
      if (nextTagIds !== undefined) {
        const previous = await transaction.selectFrom('iam.oidc_client_tag_grants')
          .select('tag_id')
          .where('client_id', '=', id)
          .execute();
        const nextSet = new Set(nextTagIds);
        removedTagIds = previous.map((row) => row.tag_id).filter((tagId) => !nextSet.has(tagId));
        await transaction.deleteFrom('iam.oidc_client_tag_grants')
          .where('client_id', '=', id)
          .execute();
        if (nextTagIds.length > 0) {
          await transaction.insertInto('iam.oidc_client_tag_grants')
            .values(nextTagIds.map((tagId) => ({
              client_id: id,
              tag_id: tagId,
              created_at: now,
            })))
            .execute();
        }
      }
      if (dto.authorizedUserIds !== undefined) {
        await transaction.deleteFrom('iam.oidc_client_user_grants')
          .where('client_id', '=', id)
          .execute();
        if (dto.authorizedUserIds.length > 0) {
          await transaction.insertInto('iam.oidc_client_user_grants')
            .values(dto.authorizedUserIds.map((userId) => ({
              client_id: id,
              user_id: userId,
              created_at: now,
            })))
            .execute();
        }
      }

      if (
        updatingTags
        || dto.authorizedUserIds !== undefined
        || dto.allowAllUsers === false
        || dto.enabled === false
      ) {
        await this.revokeLostAccessForClient(transaction, id);
      }
      await pruneUnusedTagsInTransaction(transaction, removedTagIds);

      await this.audit.append(
        transaction,
        actorId,
        AuditAction.UpdateOidcClient,
        id,
        'oidc_client',
        {
          name: dto.name ?? existing.name,
          clientId: existing.client_id,
          revision: nextRevision,
          enabled: dto.enabled,
          allowAllUsers: dto.allowAllUsers,
          accessChanged: updatingTags || dto.authorizedUserIds !== undefined || dto.allowAllUsers !== undefined,
        },
      );
      const hydrated = await this.clients.findDtoById(id, transaction);
      if (!hydrated) throw new Error('Updated OIDC client could not be loaded');
      return hydrated;
    });
  }

  async rotateSecret(
    actor: Actor,
    id: string,
    dto: RotateOidcClientSecretRequest,
  ): Promise<RotateOidcClientSecretResponse> {
    const actorId = requireUserId(actor);
    const rawSecret = generateOpaqueToken('nyas_', 32);

    const client = await this.transactions.run(async (transaction) => {
      await assertActorRole(transaction, actorId, Role.Admin);
      await lockOidcPolicy(transaction);

      const existing = await transaction.selectFrom('iam.oidc_clients')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!existing) throw new NotFoundException('OIDC client not found');
      if (existing.client_type !== OidcClientType.Confidential) {
        throw new BadRequestException('Public clients do not have a client secret');
      }
      if (Number(existing.revision) !== dto.expectedRevision) {
        throw new ConflictException({
          code: FailureCode.RevisionConflict,
          message: 'OIDC client changed concurrently; reload and retry',
          details: { currentRevision: Number(existing.revision) },
        });
      }
      const nextRevision = Number(existing.revision) + 1;
      await transaction.updateTable('iam.oidc_clients').set({
        client_secret_hash: sha256Hex(rawSecret),
        client_secret_prefix: secretPrefix(rawSecret),
        revision: nextRevision,
        updated_at: new Date(),
      }).where('id', '=', id).execute();

      await this.audit.append(
        transaction,
        actorId,
        AuditAction.RotateOidcClientSecret,
        id,
        'oidc_client',
        { name: existing.name, clientId: existing.client_id, revision: nextRevision },
      );
      const hydrated = await this.clients.findDtoById(id, transaction);
      if (!hydrated) throw new Error('Rotated OIDC client could not be loaded');
      return hydrated;
    });

    return { client, clientSecret: rawSecret };
  }

  async delete(actor: Actor, id: string): Promise<{ deleted: boolean }> {
    const actorId = requireUserId(actor);
    return this.transactions.run(async (transaction) => {
      await assertActorRole(transaction, actorId, Role.Admin);
      await lockOidcPolicy(transaction);

      const existing = await transaction.selectFrom('iam.oidc_clients')
        .select(['id', 'name', 'client_id'])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!existing) throw new NotFoundException('OIDC client not found');

      const previousTags = await transaction.selectFrom('iam.oidc_client_tag_grants')
        .select('tag_id')
        .where('client_id', '=', id)
        .execute();
      await transaction.deleteFrom('iam.oidc_clients').where('id', '=', id).execute();
      await pruneUnusedTagsInTransaction(transaction, previousTags.map((row) => row.tag_id));
      await this.audit.append(
        transaction,
        actorId,
        AuditAction.DeleteOidcClient,
        id,
        'oidc_client',
        { name: existing.name, clientId: existing.client_id },
      );
      return { deleted: true };
    });
  }

  private async assertUniqueIdentity(
    transaction: Transaction<NyabaseDatabase>,
    name: string,
    clientId?: string,
    excludeId?: string,
  ): Promise<void> {
    let nameQuery = transaction.selectFrom('iam.oidc_clients')
      .select('id')
      .where(sql<boolean>`lower(btrim(name)) = ${name.toLowerCase()}`);
    if (excludeId) nameQuery = nameQuery.where('id', '!=', excludeId);
    if (await nameQuery.executeTakeFirst()) {
      throw new ConflictException({
        code: FailureCode.OidcClientConflict,
        message: `OIDC client name "${name}" already exists`,
      });
    }
    if (!clientId) return;
    let idQuery = transaction.selectFrom('iam.oidc_clients')
      .select('id')
      .where('client_id', '=', clientId);
    if (excludeId) idQuery = idQuery.where('id', '!=', excludeId);
    if (await idQuery.executeTakeFirst()) {
      throw new ConflictException({
        code: FailureCode.OidcClientConflict,
        message: `OIDC client_id "${clientId}" already exists`,
      });
    }
  }

  private async validateGrantTargets(
    transaction: Transaction<NyabaseDatabase>,
    tagIds: readonly string[],
    userIds: readonly string[],
  ): Promise<void> {
    if (tagIds.length > 0) {
      const tags = await transaction.selectFrom('iam.user_tags')
        .select('id')
        .where('id', 'in', [...tagIds])
        .forKeyShare()
        .execute();
      if (tags.length !== tagIds.length) {
        throw new BadRequestException('One or more authorized tags do not exist');
      }
    }
    if (userIds.length > 0) {
      const users = await transaction.selectFrom('iam.users')
        .select('id')
        .where('id', 'in', [...userIds])
        .where('status', '!=', UserStatus.Deleted)
        .forKeyShare()
        .execute();
      if (users.length !== userIds.length) {
        throw new BadRequestException('One or more authorized users do not exist');
      }
    }
  }

  private async writeGrantTargets(
    transaction: Transaction<NyabaseDatabase>,
    clientId: string,
    tagIds: readonly string[],
    userIds: readonly string[],
    now: Date,
  ): Promise<void> {
    if (tagIds.length > 0) {
      await transaction.insertInto('iam.oidc_client_tag_grants')
        .values(tagIds.map((tagId) => ({ client_id: clientId, tag_id: tagId, created_at: now })))
        .execute();
    }
    if (userIds.length > 0) {
      await transaction.insertInto('iam.oidc_client_user_grants')
        .values(userIds.map((userId) => ({ client_id: clientId, user_id: userId, created_at: now })))
        .execute();
    }
  }

  private async revokeLostAccessForClient(
    transaction: Transaction<NyabaseDatabase>,
    clientId: string,
  ): Promise<void> {
    await sql`
      UPDATE iam.oidc_access_tokens AS t
      SET revoked = true
      WHERE t.client_id = ${clientId}::uuid
        AND NOT t.revoked
        AND NOT EXISTS (
          SELECT 1 FROM iam.effective_oidc_client_access AS a
          WHERE a.user_id = t.user_id AND a.client_id = t.client_id
        )
    `.execute(transaction);
    await sql`
      UPDATE iam.oidc_refresh_tokens AS t
      SET revoked = true
      WHERE t.client_id = ${clientId}::uuid
        AND NOT t.revoked
        AND NOT EXISTS (
          SELECT 1 FROM iam.effective_oidc_client_access AS a
          WHERE a.user_id = t.user_id AND a.client_id = t.client_id
        )
    `.execute(transaction);
    await sql`
      DELETE FROM iam.oidc_consents AS c
      WHERE c.client_id = ${clientId}::uuid
        AND NOT EXISTS (
          SELECT 1 FROM iam.effective_oidc_client_access AS a
          WHERE a.user_id = c.user_id AND a.client_id = c.client_id
        )
    `.execute(transaction);
  }
}
