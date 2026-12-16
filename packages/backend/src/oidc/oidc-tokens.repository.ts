import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Transaction } from 'kysely';
import { sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import {
  type OidcScope,
  type Role,
  type UserOidcGrantDto,
  UserStatus,
} from '@nyabase/common';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { PG_DATABASE } from '../platform/persistence-pg/tokens.js';
import { PgTransactionManager } from '../platform/persistence-pg/transaction.js';

const PURGE_BATCH_SIZE = 128;

export interface OidcLiveUser {
  id: string;
  username: string;
  displayName: string;
  email: string | null;
  role: Role;
  authVersion: number;
  updatedAt: Date;
  tags: string[];
}

export interface AuthorizationCodeGrant {
  id: string;
  clientId: string;
  userId: string;
  authVersion: number;
  redirectUri: string;
  scopes: OidcScope[];
  nonce: string | null;
  codeChallenge: string | null;
  codeChallengeMethod: string | null;
  authTime: Date;
}

export type ConsumeAuthCodeResult =
  | { kind: 'missing' }
  | { kind: 'expired' }
  | { kind: 'replayed'; grantId: string; userId: string; clientId: string }
  | { kind: 'consumed'; code: AuthorizationCodeGrant; user: OidcLiveUser };

export type RotateOidcRefreshResult =
  | { kind: 'invalid' }
  | { kind: 'replayed'; grantId: string; familyId: string; userId: string; clientId: string }
  | {
    kind: 'rotated';
    grantId: string;
    familyId: string;
    scopes: OidcScope[];
    authTime: Date;
    user: OidcLiveUser;
  };

export interface ValidAccessTokenContext {
  clientId: string;
  scopes: OidcScope[];
  user: OidcLiveUser;
}

type OidcTx = Transaction<NyabaseDatabase>;

@Injectable()
export class OidcTokensRepository {
  constructor(
    @Inject(PG_DATABASE)
    private readonly database: Kysely<NyabaseDatabase>,
    private readonly transactions: PgTransactionManager,
  ) {}

  async hasEffectiveAccess(
    userId: string,
    clientId: string,
    executor: Kysely<NyabaseDatabase> | OidcTx = this.database,
  ): Promise<boolean> {
    const row = await executor.selectFrom('iam.effective_oidc_client_access')
      .select('user_id')
      .where('user_id', '=', userId)
      .where('client_id', '=', clientId)
      .executeTakeFirst();
    return Boolean(row);
  }

  async findConsentScopes(
    userId: string,
    clientId: string,
    executor: Kysely<NyabaseDatabase> | OidcTx = this.database,
  ): Promise<OidcScope[] | null> {
    const row = await executor.selectFrom('iam.oidc_consents')
      .select('scopes')
      .where('user_id', '=', userId)
      .where('client_id', '=', clientId)
      .executeTakeFirst();
    return row ? (row.scopes as OidcScope[]) : null;
  }

  async findSessionStartedAt(userId: string, sessionId: string): Promise<Date | null> {
    const row = await this.database.selectFrom('iam.refresh_tokens')
      .select('created_at')
      .where('id', '=', sessionId)
      .where('user_id', '=', userId)
      .where('revoked', '=', false)
      .where('expires_at', '>', sql<Date>`clock_timestamp()`)
      .executeTakeFirst();
    return row?.created_at ?? null;
  }

  async loadUserTagNames(
    userId: string,
    executor: Kysely<NyabaseDatabase> | OidcTx = this.database,
  ): Promise<string[]> {
    const rows = await executor.selectFrom('iam.user_tag_assignments as uta')
      .innerJoin('iam.user_tags as t', 't.id', 'uta.tag_id')
      .select('t.name')
      .where('uta.user_id', '=', userId)
      .orderBy(sql`lower(t.name)`)
      .orderBy('t.id')
      .execute();
    return rows.map((row) => row.name);
  }

  /**
   * Issue a single-use authorization code and record consent atomically, re-checking
   * effective access inside the same transaction.
   */
  issueAuthorizationCode(input: {
    codeHash: string;
    clientId: string;
    userId: string;
    authVersion: number;
    redirectUri: string;
    scopes: OidcScope[];
    nonce: string | null;
    codeChallenge: string | null;
    codeChallengeMethod: 'S256' | null;
    authTime: Date;
    ttlSeconds: number;
    recordConsent: boolean;
    onIssued?: (tx: OidcTx, codeId: string) => Promise<void>;
  }): Promise<{ ok: true; codeId: string } | { ok: false; reason: 'unauthorized' }> {
    return this.transactions.run(async (tx) => {
      const allowed = await this.hasEffectiveAccess(input.userId, input.clientId, tx);
      if (!allowed) return { ok: false, reason: 'unauthorized' };

      const now = await this.clock(tx);
      await this.purgeExpired(tx, now);
      const codeId = randomUUID();
      await tx.insertInto('iam.oidc_authorization_codes').values({
        id: codeId,
        code_hash: input.codeHash,
        client_id: input.clientId,
        user_id: input.userId,
        auth_version: input.authVersion,
        redirect_uri: input.redirectUri,
        scopes: input.scopes,
        nonce: input.nonce,
        code_challenge: input.codeChallenge,
        code_challenge_method: input.codeChallengeMethod,
        auth_time: input.authTime,
        expires_at: new Date(now.getTime() + input.ttlSeconds * 1_000),
        consumed_at: null,
        created_at: now,
      }).execute();

      if (input.recordConsent) {
        const existing = await this.findConsentScopes(input.userId, input.clientId, tx);
        const merged = [...new Set([...(existing ?? []), ...input.scopes])];
        await tx.insertInto('iam.oidc_consents').values({
          user_id: input.userId,
          client_id: input.clientId,
          scopes: merged,
          created_at: now,
          updated_at: now,
        }).onConflict((oc) => oc.columns(['user_id', 'client_id']).doUpdateSet({
          scopes: merged,
          updated_at: now,
        })).execute();
      }
      await input.onIssued?.(tx, codeId);
      return { ok: true, codeId };
    });
  }

  /**
   * Atomically consume an authorization code and mint its tokens. If the code
   * was already consumed, revoke all tokens previously minted from that grant.
   */
  consumeCodeAndIssueTokens(input: {
    codeHash: string;
    clientId: string;
    redirectUri: string;
    accessTokenHash: string;
    accessTokenTtlSeconds: number;
    refreshTokenHash: string | null;
    refreshTokenTtlDays: number;
    verifyCode: (code: AuthorizationCodeGrant) => boolean;
    onReplay?: (tx: OidcTx, info: { grantId: string; userId: string; clientId: string }) => Promise<void>;
  }): Promise<ConsumeAuthCodeResult> {
    return this.transactions.run(async (tx) => {
      const row = await tx.selectFrom('iam.oidc_authorization_codes')
        .selectAll()
        .where('code_hash', '=', input.codeHash)
        .forUpdate()
        .executeTakeFirst();
      if (!row) return { kind: 'missing' };

      if (row.consumed_at !== null) {
        await this.revokeByGrant(tx, row.id);
        await input.onReplay?.(tx, { grantId: row.id, userId: row.user_id, clientId: row.client_id });
        return { kind: 'replayed', grantId: row.id, userId: row.user_id, clientId: row.client_id };
      }

      const now = await this.clock(tx);
      if (row.client_id !== input.clientId || row.redirect_uri !== input.redirectUri) {
        return { kind: 'missing' };
      }
      if (row.expires_at <= now) return { kind: 'expired' };

      const code: AuthorizationCodeGrant = {
        id: row.id,
        clientId: row.client_id,
        userId: row.user_id,
        authVersion: row.auth_version,
        redirectUri: row.redirect_uri,
        scopes: row.scopes as OidcScope[],
        nonce: row.nonce,
        codeChallenge: row.code_challenge,
        codeChallengeMethod: row.code_challenge_method,
        authTime: row.auth_time,
      };
      if (!input.verifyCode(code)) return { kind: 'missing' };

      // Mark consumed before checking user/access so failed checks cannot retry the code.
      await tx.updateTable('iam.oidc_authorization_codes')
        .set({ consumed_at: now })
        .where('id', '=', row.id)
        .execute();

      const user = await this.loadAdmittedUser(tx, row.user_id, row.client_id, row.auth_version);
      if (!user) return { kind: 'missing' };

      await tx.insertInto('iam.oidc_access_tokens').values({
        id: randomUUID(),
        grant_id: row.id,
        token_hash: input.accessTokenHash,
        client_id: row.client_id,
        user_id: row.user_id,
        auth_version: row.auth_version,
        scopes: row.scopes,
        expires_at: new Date(now.getTime() + input.accessTokenTtlSeconds * 1_000),
        revoked: false,
        created_at: now,
      }).execute();

      if (input.refreshTokenHash && code.scopes.includes('offline_access' as OidcScope)) {
        await tx.insertInto('iam.oidc_refresh_tokens').values({
          id: randomUUID(),
          grant_id: row.id,
          family_id: randomUUID(),
          token_hash: input.refreshTokenHash,
          client_id: row.client_id,
          user_id: row.user_id,
          auth_version: row.auth_version,
          scopes: row.scopes,
          auth_time: row.auth_time,
          expires_at: new Date(now.getTime() + input.refreshTokenTtlDays * 86_400_000),
          consumed_at: null,
          revoked: false,
          created_at: now,
        }).execute();
      }
      await this.purgeExpired(tx, now);
      return { kind: 'consumed', code, user };
    });
  }

  /**
   * Rotate a refresh token with reuse detection: presenting an already-consumed
   * refresh token revokes the entire family and grant.
   */
  rotateRefreshToken(input: {
    refreshTokenHash: string;
    clientId: string;
    requestedScopes: OidcScope[] | null;
    nextAccessTokenHash: string;
    accessTokenTtlSeconds: number;
    nextRefreshTokenHash: string;
    refreshTokenTtlDays: number;
    onReplay?: (
      tx: OidcTx,
      info: { grantId: string; familyId: string; userId: string; clientId: string },
    ) => Promise<void>;
  }): Promise<RotateOidcRefreshResult> {
    return this.transactions.run(async (tx) => {
      const row = await tx.selectFrom('iam.oidc_refresh_tokens')
        .selectAll()
        .where('token_hash', '=', input.refreshTokenHash)
        .forUpdate()
        .executeTakeFirst();
      if (!row || row.client_id !== input.clientId) return { kind: 'invalid' };

      if (row.consumed_at !== null) {
        await this.revokeByFamily(tx, row.family_id, row.grant_id);
        await input.onReplay?.(tx, {
          grantId: row.grant_id,
          familyId: row.family_id,
          userId: row.user_id,
          clientId: row.client_id,
        });
        return {
          kind: 'replayed',
          grantId: row.grant_id,
          familyId: row.family_id,
          userId: row.user_id,
          clientId: row.client_id,
        };
      }
      if (row.revoked) return { kind: 'invalid' };

      const now = await this.clock(tx);
      if (row.expires_at <= now) return { kind: 'invalid' };

      const grantedScopes = row.scopes as OidcScope[];
      const nextScopes = input.requestedScopes ?? grantedScopes;
      if (!nextScopes.every((scope) => grantedScopes.includes(scope))) {
        return { kind: 'invalid' };
      }

      const user = await this.loadAdmittedUser(tx, row.user_id, row.client_id, row.auth_version);
      if (!user) {
        await tx.updateTable('iam.oidc_refresh_tokens')
          .set({ revoked: true })
          .where('id', '=', row.id)
          .execute();
        return { kind: 'invalid' };
      }

      await tx.updateTable('iam.oidc_refresh_tokens')
        .set({ consumed_at: now })
        .where('id', '=', row.id)
        .execute();

      await tx.insertInto('iam.oidc_access_tokens').values({
        id: randomUUID(),
        grant_id: row.grant_id,
        token_hash: input.nextAccessTokenHash,
        client_id: row.client_id,
        user_id: row.user_id,
        auth_version: row.auth_version,
        scopes: nextScopes,
        expires_at: new Date(now.getTime() + input.accessTokenTtlSeconds * 1_000),
        revoked: false,
        created_at: now,
      }).execute();

      await tx.insertInto('iam.oidc_refresh_tokens').values({
        id: randomUUID(),
        grant_id: row.grant_id,
        family_id: row.family_id,
        token_hash: input.nextRefreshTokenHash,
        client_id: row.client_id,
        user_id: row.user_id,
        auth_version: row.auth_version,
        scopes: nextScopes,
        auth_time: row.auth_time,
        expires_at: new Date(now.getTime() + input.refreshTokenTtlDays * 86_400_000),
        consumed_at: null,
        revoked: false,
        created_at: now,
      }).execute();

      await this.purgeExpired(tx, now);
      return {
        kind: 'rotated',
        grantId: row.grant_id,
        familyId: row.family_id,
        scopes: nextScopes,
        authTime: row.auth_time,
        user,
      };
    });
  }

  async resolveAccessToken(tokenHash: string): Promise<ValidAccessTokenContext | null> {
    const token = await this.database.selectFrom('iam.oidc_access_tokens')
      .select(['client_id', 'user_id', 'auth_version', 'scopes'])
      .where('token_hash', '=', tokenHash)
      .where('revoked', '=', false)
      .where('expires_at', '>', sql<Date>`clock_timestamp()`)
      .executeTakeFirst();
    if (!token) return null;
    const user = await this.loadAdmittedUser(
      this.database,
      token.user_id,
      token.client_id,
      token.auth_version,
    );
    if (!user) return null;
    return {
      clientId: token.client_id,
      scopes: token.scopes as OidcScope[],
      user,
    };
  }

  async revokeTokenForClient(clientId: string, tokenHash: string): Promise<void> {
    await this.transactions.run(async (tx) => {
      await tx.updateTable('iam.oidc_access_tokens')
        .set({ revoked: true })
        .where('client_id', '=', clientId)
        .where('token_hash', '=', tokenHash)
        .execute();
      const refresh = await tx.selectFrom('iam.oidc_refresh_tokens')
        .select(['family_id', 'grant_id'])
        .where('client_id', '=', clientId)
        .where('token_hash', '=', tokenHash)
        .executeTakeFirst();
      if (refresh) {
        await this.revokeByFamily(tx, refresh.family_id, refresh.grant_id);
      }
    });
  }

  async revokeAllForUser(userId: string): Promise<void> {
    await this.transactions.run(async (tx) => {
      await tx.deleteFrom('iam.oidc_authorization_codes').where('user_id', '=', userId).execute();
      await tx.updateTable('iam.oidc_access_tokens')
        .set({ revoked: true })
        .where('user_id', '=', userId)
        .where('revoked', '=', false)
        .execute();
      await tx.updateTable('iam.oidc_refresh_tokens')
        .set({ revoked: true })
        .where('user_id', '=', userId)
        .where('revoked', '=', false)
        .execute();
    });
  }

  async listGrantsForUser(userId: string): Promise<UserOidcGrantDto[]> {
    const rows = await this.database.selectFrom('iam.oidc_consents as co')
      .innerJoin('iam.oidc_clients as cl', 'cl.id', 'co.client_id')
      .select([
        'cl.id as client_id',
        'cl.client_id as client_identifier',
        'cl.name as client_name',
        'cl.description as client_description',
        'co.scopes',
        'co.created_at',
        'co.updated_at',
      ])
      .where('co.user_id', '=', userId)
      .orderBy('co.updated_at', 'desc')
      .execute();
    return rows.map((row) => ({
      clientId: row.client_id,
      clientIdentifier: row.client_identifier,
      clientName: row.client_name,
      clientDescription: row.client_description,
      scopes: row.scopes as OidcScope[],
      grantedAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }));
  }

  async revokeUserGrant(
    userId: string,
    clientId: string,
    onRevoked?: (tx: OidcTx, clientName: string) => Promise<void>,
  ): Promise<boolean> {
    return this.transactions.run(async (tx) => {
      const existing = await tx.selectFrom('iam.oidc_consents as co')
        .innerJoin('iam.oidc_clients as cl', 'cl.id', 'co.client_id')
        .select(['cl.name'])
        .where('co.user_id', '=', userId)
        .where('co.client_id', '=', clientId)
        .executeTakeFirst();
      if (!existing) return false;
      await tx.deleteFrom('iam.oidc_consents')
        .where('user_id', '=', userId)
        .where('client_id', '=', clientId)
        .execute();
      await tx.deleteFrom('iam.oidc_authorization_codes')
        .where('user_id', '=', userId)
        .where('client_id', '=', clientId)
        .execute();
      await tx.updateTable('iam.oidc_access_tokens')
        .set({ revoked: true })
        .where('user_id', '=', userId)
        .where('client_id', '=', clientId)
        .execute();
      await tx.updateTable('iam.oidc_refresh_tokens')
        .set({ revoked: true })
        .where('user_id', '=', userId)
        .where('client_id', '=', clientId)
        .execute();
      await onRevoked?.(tx, existing.name);
      return true;
    });
  }

  private async loadAdmittedUser(
    executor: Kysely<NyabaseDatabase> | OidcTx,
    userId: string,
    clientId: string,
    expectedAuthVersion: number,
  ): Promise<OidcLiveUser | null> {
    const user = await executor.selectFrom('iam.users as u')
      .innerJoin('iam.effective_oidc_client_access as a', (join) => join
        .onRef('a.user_id', '=', 'u.id')
        .on('a.client_id', '=', clientId))
      .select(['u.id', 'u.username', 'u.display_name', 'u.email', 'u.role', 'u.auth_version', 'u.updated_at'])
      .where('u.id', '=', userId)
      .where('u.status', '=', UserStatus.Active)
      .where('u.auth_version', '=', expectedAuthVersion)
      .executeTakeFirst();
    if (!user) return null;
    const tags = await this.loadUserTagNames(user.id, executor);
    return {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      email: user.email,
      role: user.role as Role,
      authVersion: user.auth_version,
      updatedAt: user.updated_at,
      tags,
    };
  }

  private async revokeByGrant(tx: OidcTx, grantId: string): Promise<void> {
    await tx.updateTable('iam.oidc_access_tokens')
      .set({ revoked: true })
      .where('grant_id', '=', grantId)
      .execute();
    await tx.updateTable('iam.oidc_refresh_tokens')
      .set({ revoked: true })
      .where('grant_id', '=', grantId)
      .execute();
  }

  private async revokeByFamily(tx: OidcTx, familyId: string, grantId: string): Promise<void> {
    await tx.updateTable('iam.oidc_refresh_tokens')
      .set({ revoked: true })
      .where('family_id', '=', familyId)
      .execute();
    await this.revokeByGrant(tx, grantId);
  }

  private async purgeExpired(tx: OidcTx, now: Date): Promise<void> {
    const codeRetentionCutoff = new Date(now.getTime() - 10 * 60_000);
    await sql`
      WITH stale AS (
        SELECT id FROM iam.oidc_authorization_codes
        WHERE expires_at <= ${codeRetentionCutoff}
        ORDER BY expires_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT ${PURGE_BATCH_SIZE}
      )
      DELETE FROM iam.oidc_authorization_codes AS c
      USING stale WHERE c.id = stale.id
    `.execute(tx);
    await sql`
      WITH stale AS (
        SELECT id FROM iam.oidc_access_tokens
        WHERE expires_at <= ${now} OR revoked
        ORDER BY expires_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT ${PURGE_BATCH_SIZE}
      )
      DELETE FROM iam.oidc_access_tokens AS t
      USING stale WHERE t.id = stale.id
    `.execute(tx);
    await sql`
      WITH stale AS (
        SELECT id FROM iam.oidc_refresh_tokens
        WHERE expires_at <= ${now}
        ORDER BY expires_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT ${PURGE_BATCH_SIZE}
      )
      DELETE FROM iam.oidc_refresh_tokens AS t
      USING stale WHERE t.id = stale.id
    `.execute(tx);
  }

  private async clock(tx: OidcTx): Promise<Date> {
    const row = await sql<{ now: Date }>`SELECT clock_timestamp() AS now`.execute(tx);
    return row.rows[0]?.now ?? new Date();
  }
}
