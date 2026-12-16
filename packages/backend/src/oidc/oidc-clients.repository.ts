import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Transaction } from 'kysely';
import { sql } from 'kysely';
import {
  type OidcClientAuthorizedUserDto,
  type OidcClientDto,
  type OidcClientEffectiveUserDto,
  type OidcClientType,
  type OidcScope,
  type UserStatus,
  type UserTagSummaryDto,
} from '@nyabase/common';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { PG_DATABASE } from '../platform/persistence-pg/tokens.js';

export type OidcExecutor = Kysely<NyabaseDatabase> | Transaction<NyabaseDatabase>;

export interface OidcClientRow {
  id: string;
  client_id: string;
  name: string;
  description: string | null;
  client_type: string;
  client_secret_hash: string | null;
  client_secret_prefix: string | null;
  redirect_uris: string[];
  allowed_scopes: string[];
  require_pkce: boolean;
  skip_consent: boolean;
  allow_all_users: boolean;
  enabled: boolean;
  revision: string;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

@Injectable()
export class OidcClientsRepository {
  constructor(
    @Inject(PG_DATABASE)
    private readonly database: Kysely<NyabaseDatabase>,
  ) {}

  async listDtos(executor: OidcExecutor = this.database): Promise<OidcClientDto[]> {
    const rows = await executor.selectFrom('iam.oidc_clients')
      .selectAll()
      .orderBy(sql`lower(name)`)
      .orderBy('id')
      .execute();
    return this.hydrateDtos(executor, rows);
  }

  async findDtoById(id: string, executor: OidcExecutor = this.database): Promise<OidcClientDto | null> {
    const row = await executor.selectFrom('iam.oidc_clients')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) return null;
    const [dto] = await this.hydrateDtos(executor, [row]);
    return dto ?? null;
  }

  async findByClientId(
    clientId: string,
    executor: OidcExecutor = this.database,
  ): Promise<OidcClientRow | null> {
    const row = await executor.selectFrom('iam.oidc_clients')
      .selectAll()
      .where('client_id', '=', clientId)
      .executeTakeFirst();
    return row ?? null;
  }

  async findById(
    id: string,
    executor: OidcExecutor = this.database,
  ): Promise<OidcClientRow | null> {
    const row = await executor.selectFrom('iam.oidc_clients')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    return row ?? null;
  }

  /** Distinct active users currently admitted to `clientId`, with how each matched. */
  async listEffectiveUsers(
    clientId: string,
    executor: OidcExecutor = this.database,
  ): Promise<OidcClientEffectiveUserDto[]> {
    const [client, users, directRows, tagRows] = await Promise.all([
      executor.selectFrom('iam.oidc_clients')
        .select('allow_all_users')
        .where('id', '=', clientId)
        .executeTakeFirst(),
      executor.selectFrom('iam.effective_oidc_client_access as a')
        .innerJoin('iam.users as u', 'u.id', 'a.user_id')
        .select(['u.id', 'u.username', 'u.display_name', 'u.email'])
        .where('a.client_id', '=', clientId)
        .orderBy('u.username')
        .orderBy('u.id')
        .execute(),
      executor.selectFrom('iam.oidc_client_user_grants')
        .select('user_id')
        .where('client_id', '=', clientId)
        .execute(),
      executor.selectFrom('iam.oidc_client_tag_grants as tg')
        .innerJoin('iam.user_tag_assignments as uta', 'uta.tag_id', 'tg.tag_id')
        .innerJoin('iam.user_tags as t', 't.id', 'tg.tag_id')
        .select(['uta.user_id', 't.id', 't.name'])
        .where('tg.client_id', '=', clientId)
        .orderBy(sql`lower(t.name)`)
        .orderBy('t.id')
        .execute(),
    ]);
    const allowAllUsers = client?.allow_all_users ?? false;
    const directSet = new Set(directRows.map((row) => row.user_id));
    const tagsByUser = new Map<string, UserTagSummaryDto[]>();
    for (const row of tagRows) {
      const list = tagsByUser.get(row.user_id) ?? [];
      list.push({ id: row.id, name: row.name });
      tagsByUser.set(row.user_id, list);
    }
    return users.map((user) => ({
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      email: user.email,
      viaAllUsers: allowAllUsers,
      direct: directSet.has(user.id),
      viaTags: tagsByUser.get(user.id) ?? [],
    }));
  }

  private async hydrateDtos(
    executor: OidcExecutor,
    rows: readonly OidcClientRow[],
  ): Promise<OidcClientDto[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const [tagGrants, userGrants, effectiveCounts] = await Promise.all([
      executor.selectFrom('iam.oidc_client_tag_grants as tg')
        .innerJoin('iam.user_tags as t', 't.id', 'tg.tag_id')
        .select(['tg.client_id', 't.id', 't.name'])
        .where('tg.client_id', 'in', ids)
        .orderBy(sql`lower(t.name)`)
        .orderBy('t.id')
        .execute(),
      executor.selectFrom('iam.oidc_client_user_grants as ug')
        .innerJoin('iam.users as u', 'u.id', 'ug.user_id')
        .select(['ug.client_id', 'u.id', 'u.username', 'u.display_name', 'u.status'])
        .where('ug.client_id', 'in', ids)
        .where('u.status', '!=', 'deleted')
        .orderBy('u.username')
        .orderBy('u.id')
        .execute(),
      executor.selectFrom('iam.effective_oidc_client_access')
        .select(['client_id', sql<number>`count(*)::integer`.as('count')])
        .where('client_id', 'in', ids)
        .groupBy('client_id')
        .execute(),
    ]);

    const tagsByClient = new Map<string, UserTagSummaryDto[]>();
    for (const row of tagGrants) {
      const list = tagsByClient.get(row.client_id) ?? [];
      list.push({ id: row.id, name: row.name });
      tagsByClient.set(row.client_id, list);
    }
    const usersByClient = new Map<string, OidcClientAuthorizedUserDto[]>();
    for (const row of userGrants) {
      const list = usersByClient.get(row.client_id) ?? [];
      list.push({
        id: row.id,
        username: row.username,
        displayName: row.display_name,
        status: row.status as UserStatus,
      });
      usersByClient.set(row.client_id, list);
    }
    const countByClient = new Map(effectiveCounts.map((row) => [row.client_id, row.count]));

    return rows.map((row) => ({
      id: row.id,
      clientId: row.client_id,
      name: row.name,
      description: row.description,
      clientType: row.client_type as OidcClientType,
      clientSecretPrefix: row.client_secret_prefix,
      redirectUris: [...row.redirect_uris],
      allowedScopes: [...row.allowed_scopes] as OidcScope[],
      requirePkce: row.require_pkce,
      skipConsent: row.skip_consent,
      allowAllUsers: row.allow_all_users,
      enabled: row.enabled,
      revision: Number(row.revision),
      authorizedTags: tagsByClient.get(row.id) ?? [],
      authorizedUsers: usersByClient.get(row.id) ?? [],
      authorizedUserCount: countByClient.get(row.id) ?? 0,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }));
  }
}
