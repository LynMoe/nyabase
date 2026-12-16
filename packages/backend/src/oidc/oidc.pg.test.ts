import type { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  AuditAction,
  OidcClientType,
  OidcScope,
  Role,
  UserStatus,
} from '@nyabase/common';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { withPostgresTestDatabase } from '../platform/persistence-pg/postgres-test-harness.js';
import { PgTransactionManager } from '../platform/persistence-pg/transaction.js';
import { SshKeyCryptoService } from '../platform/ssh-key-crypto.service.js';
import { SessionRevocationService } from '../iam/session-revocation.service.js';
import { testActor } from '../iam/actor.test-helper.js';
import type { AuthUser } from '../iam/auth-persistence.js';
import { UserTagsService, replaceUserTagsInTransaction } from '../users/user-tags.service.js';
import { OidcClientsRepository } from './oidc-clients.repository.js';
import { OidcClientsService } from './oidc-clients.service.js';
import { OidcKeysService } from './oidc-keys.service.js';
import { OidcTokensRepository } from './oidc-tokens.repository.js';
import { OidcProviderService } from './oidc-provider.service.js';
import { computeAtHash, computePkceS256, verifyRs256Jwt } from './oidc-crypto.js';
import { OidcProtocolError } from './oidc-errors.js';

const describePg = process.env.NYABASE_TEST_DATABASE_URL ? describe : describe.skip;

function makeConfig(overrides: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = {
    'oidc.issuer': 'https://panel.example.org',
    'oidc.accessTokenTtlSeconds': 3600,
    'oidc.refreshTokenTtlDays': 30,
    'runtime.nodeEnv': 'test',
    'ssh.keyEncryptionSecret': 'test-encryption-secret-0123456789abcdef',
    'auth.jwtSecret': 'test-jwt-secret-0123456789abcdef0123456789',
    ...overrides,
  };
  return {
    get: <T>(key: string) => values[key] as T,
    keyEncryptionSecret: () => String(values['ssh.keyEncryptionSecret']),
    set: (key: string, value: unknown) => { values[key] = value; },
  };
}

function basicAuth(clientId: string, clientSecret: string): string {
  const encoded = `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`;
  return `Basic ${Buffer.from(encoded, 'utf8').toString('base64')}`;
}

async function seedUser(
  database: Kysely<NyabaseDatabase>,
  input: {
    numericId: number;
    username: string;
    role?: Role;
    email?: string | null;
    status?: UserStatus;
    mustChangePassword?: boolean;
  },
): Promise<{ user: AuthUser; sessionId: string }> {
  const id = randomUUID();
  const sessionId = randomUUID();
  const now = new Date();
  await database.insertInto('iam.users').values({
    id,
    numeric_id: input.numericId,
    username: input.username,
    password_hash: 'hash',
    display_name: input.username.toUpperCase(),
    email: input.email ?? null,
    status: input.status ?? UserStatus.Active,
    auth_version: 0,
    role: input.role ?? Role.User,
    must_change_password: input.mustChangePassword ?? false,
    created_at: now,
    updated_at: now,
  }).execute();
  await database.insertInto('iam.refresh_tokens').values({
    id: sessionId,
    user_id: id,
    hash: 'a'.repeat(64 - String(input.numericId).length) + String(input.numericId),
    previous_hash: null,
    previous_request_id_hash: null,
    rotated_at: null,
    expires_at: new Date(now.getTime() + 86_400_000),
    revoked: false,
    created_at: now,
  }).execute();
  return {
    sessionId,
    user: {
      id,
      numericId: input.numericId,
      username: input.username,
      passwordHash: 'hash',
      displayName: input.username.toUpperCase(),
      email: input.email ?? null,
      status: input.status ?? UserStatus.Active,
      authVersion: 0,
      role: input.role ?? Role.User,
      mustChangePassword: input.mustChangePassword ?? false,
      createdAt: now,
      updatedAt: now,
    },
  };
}

describePg('OIDC IdP end-to-end persistence and protocol (PostgreSQL)', () => {
  it('enforces deny-by-default, tag/user union grants, PKCE, RS256 JWKS, replay and revocation', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const transactions = new PgTransactionManager(database);
      const config = makeConfig();
      const crypto = new SshKeyCryptoService(config as never);
      const auditEvents: Array<{ action: AuditAction; targetId: string | null }> = [];
      const audit = {
        log: vi.fn(async (_actor: string | null, action: AuditAction, targetId: string | null) => {
          auditEvents.push({ action, targetId });
        }),
        append: vi.fn(async (_tx: unknown, _actor: string | null, action: AuditAction, targetId: string | null) => {
          auditEvents.push({ action, targetId });
        }),
      };
      const revocations = new SessionRevocationService();
      const tags = new UserTagsService(database, transactions, audit as never);
      const keys = new OidcKeysService(database, transactions, crypto, audit as never);
      const clientsRepo = new OidcClientsRepository(database);
      const clients = new OidcClientsService(database, transactions, clientsRepo, audit as never);
      const tokens = new OidcTokensRepository(database, transactions);
      const provider = new OidcProviderService(
        config as never,
        clientsRepo,
        keys,
        tokens,
        audit as never,
        revocations,
      );

      const admin = await seedUser(database, { numericId: 1, username: 'admin', role: Role.Admin, email: 'admin@lab.test' });
      const alice = await seedUser(database, { numericId: 2, username: 'alice', role: Role.User, email: 'alice@lab.test' });
      const bob = await seedUser(database, { numericId: 3, username: 'bob', role: Role.User, email: null });
      const adminActor = testActor(admin.user.id, Role.Admin);

      // 1. Disabled when oidc.issuer is empty.
      config.set('oidc.issuer', '');
      expect((await provider.status()).enabled).toBe(false);
      expect(() => provider.discoveryDocument()).toThrow(OidcProtocolError);
      config.set('oidc.issuer', 'https://panel.example.org');

      const discovery = provider.discoveryDocument();
      expect(discovery).toMatchObject({
        issuer: 'https://panel.example.org',
        authorization_endpoint: 'https://panel.example.org/oidc/authorize',
        token_endpoint: 'https://panel.example.org/api/oidc/token',
        userinfo_endpoint: 'https://panel.example.org/api/oidc/userinfo',
        jwks_uri: 'https://panel.example.org/api/oidc/jwks',
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      });

      // 2. Create tag and confidential OIDC client (zero grants initially -> deny-by-default!).
      const mlTag = await tags.create(adminActor, { name: 'ml-team' });
      await transactions.run((tx) => replaceUserTagsInTransaction(tx, alice.user.id, [mlTag.id]));

      const redirectUri = 'https://grafana.example.org/login/generic_oauth';
      const created = await clients.create(adminActor, {
        name: 'Grafana',
        clientType: OidcClientType.Confidential,
        redirectUris: [redirectUri],
        allowedScopes: [
          OidcScope.OpenId,
          OidcScope.Profile,
          OidcScope.Email,
          OidcScope.Roles,
          OidcScope.Groups,
          OidcScope.OfflineAccess,
        ],
        requirePkce: true,
        skipConsent: false,
        allowAllUsers: false,
        enabled: true,
        authorizedTagIds: [],
        authorizedUserIds: [],
      });
      expect(created.clientSecret).toMatch(/^nyas_/);
      expect(created.client.authorizedUserCount).toBe(0);

      const verifier = 'a'.repeat(50);
      const challenge = computePkceS256(verifier);
      const baseParams = {
        client_id: created.client.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid profile email roles groups offline_access',
        state: 'state-123',
        nonce: 'nonce-456',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      };

      // Invalid redirect_uri -> fatal_error (never redirect!).
      expect(await provider.prepareAuthorization(alice.user, alice.sessionId, {
        ...baseParams,
        redirect_uri: 'https://evil.example.org/cb',
      })).toMatchObject({ kind: 'fatal_error', error: 'invalid_request' });

      // Deny-by-default: even admin and alice are denied when no tag/user is granted.
      expect(await provider.prepareAuthorization(admin.user, admin.sessionId, baseParams))
        .toMatchObject({ kind: 'unauthorized' });
      expect(await provider.prepareAuthorization(alice.user, alice.sessionId, baseParams))
        .toMatchObject({ kind: 'unauthorized' });

      // 3. Grant by tag (ml-team -> covers alice) AND by direct user (bob).
      const updated = await clients.update(adminActor, created.client.id, {
        expectedRevision: created.client.revision,
        authorizedTagIds: [mlTag.id],
        authorizedUserIds: [bob.user.id],
      });
      expect(updated.authorizedUserCount).toBe(2);
      const effective = await clients.effectiveUsers(created.client.id);
      expect(effective).toEqual([
        expect.objectContaining({ username: 'alice', direct: false, viaTags: [{ id: mlTag.id, name: 'ml-team' }] }),
        expect.objectContaining({ username: 'bob', direct: true, viaTags: [] }),
      ]);

      // 4. Alice approves authorization and exchanges code for RS256 ID token + access/refresh tokens.
      const prepared = await provider.prepareAuthorization(alice.user, alice.sessionId, baseParams);
      expect(prepared).toMatchObject({
        kind: 'consent',
        user: { username: 'alice', email: 'alice@lab.test', tags: ['ml-team'] },
      });
      const approved = await provider.decideAuthorization(alice.user, alice.sessionId, {
        ...baseParams,
        decision: 'approve',
      });
      const redirectUrl = new URL(approved.redirectTo);
      const code = redirectUrl.searchParams.get('code')!;
      expect(code).toMatch(/^nyacode_/);
      expect(redirectUrl.searchParams.get('state')).toBe('state-123');
      expect(redirectUrl.searchParams.get('iss')).toBe('https://panel.example.org');

      // Wrong PKCE verifier fails without returning tokens.
      const authHeader = { authorization: basicAuth(created.client.clientId, created.clientSecret!) };
      await expect(provider.exchangeToken(authHeader, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: 'b'.repeat(50),
      })).rejects.toMatchObject({ error: 'invalid_grant' });

      // Valid exchange succeeds.
      const tokenRes = await provider.exchangeToken(authHeader, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }) as { access_token: string; id_token: string; refresh_token: string; token_type: string };
      expect(tokenRes.token_type).toBe('Bearer');
      expect(tokenRes.access_token).toMatch(/^nyaoa_/);
      expect(tokenRes.refresh_token).toMatch(/^nyaor_/);

      // Verify RS256 ID token against published JWKS.
      const jwksBefore = await provider.jwks();
      expect(jwksBefore.keys).toHaveLength(1);
      const verified = verifyRs256Jwt(jwksBefore.keys[0]!, tokenRes.id_token);
      expect(verified?.payload).toMatchObject({
        iss: 'https://panel.example.org',
        sub: alice.user.id,
        aud: created.client.clientId,
        nonce: 'nonce-456',
        at_hash: computeAtHash(tokenRes.access_token),
        preferred_username: 'alice',
        name: 'ALICE',
        email: 'alice@lab.test',
        email_verified: true,
        role: Role.User,
        roles: [Role.User],
        groups: ['ml-team'],
      });

      // UserInfo returns matching live claims.
      expect(await provider.userInfo(tokenRes.access_token)).toMatchObject({
        sub: alice.user.id,
        email: 'alice@lab.test',
        email_verified: true,
        groups: ['ml-team'],
      });

      // Replaying the consumed authorization code revokes the issued access + refresh tokens!
      await expect(provider.exchangeToken(authHeader, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      })).rejects.toMatchObject({ error: 'invalid_grant' });
      await expect(provider.userInfo(tokenRes.access_token)).rejects.toMatchObject({ error: 'invalid_token' });
      expect(auditEvents.some((e) => e.action === AuditAction.OidcTokenReplay)).toBe(true);

      // 5. Bob (no email!) gets a fresh code -> email & email_verified are omitted, auto_approve works on repeat.
      const bobApproved = await provider.decideAuthorization(bob.user, bob.sessionId, {
        ...baseParams,
        decision: 'approve',
      });
      const bobCode = new URL(bobApproved.redirectTo).searchParams.get('code')!;
      const bobTokens = await provider.exchangeToken(authHeader, {
        grant_type: 'authorization_code',
        code: bobCode,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }) as { access_token: string; id_token: string; refresh_token: string };
      const bobInfo = await provider.userInfo(bobTokens.access_token);
      expect(bobInfo.email).toBeUndefined();
      expect(bobInfo.email_verified).toBeUndefined();
      expect(bobInfo.groups).toEqual([]);
      expect(await provider.prepareAuthorization(bob.user, bob.sessionId, baseParams))
        .toMatchObject({ kind: 'auto_approve' });

      // 6. Refresh token rotation + reuse detection.
      const rotated = await provider.exchangeToken(authHeader, {
        grant_type: 'refresh_token',
        refresh_token: bobTokens.refresh_token,
      }) as { access_token: string; refresh_token: string; id_token: string };
      expect(rotated.refresh_token).not.toBe(bobTokens.refresh_token);
      expect((await provider.userInfo(rotated.access_token)).sub).toBe(bob.user.id);

      // Replaying Bob's old refresh token revokes the entire family & access token!
      await expect(provider.exchangeToken(authHeader, {
        grant_type: 'refresh_token',
        refresh_token: bobTokens.refresh_token,
      })).rejects.toMatchObject({ error: 'invalid_grant' });
      await expect(provider.userInfo(rotated.access_token)).rejects.toMatchObject({ error: 'invalid_token' });

      // 7. Signing key rotation keeps previous key in JWKS for 24h while signing new tokens with new kid.
      const rotatedKey = await keys.rotate(adminActor);
      const jwksAfter = await provider.jwks();
      expect(jwksAfter.keys).toHaveLength(2);
      expect(jwksAfter.keys.some((k) => k.kid === rotatedKey.kid)).toBe(true);
      expect(jwksAfter.keys.some((k) => k.kid === jwksBefore.keys[0]!.kid)).toBe(true);

      // 8. Removing ml-team tag from Alice immediately revokes her active OIDC access token!
      const aliceApproved2 = await provider.decideAuthorization(alice.user, alice.sessionId, {
        ...baseParams,
        decision: 'approve',
      });
      const aliceCode2 = new URL(aliceApproved2.redirectTo).searchParams.get('code')!;
      const aliceTokens2 = await provider.exchangeToken(authHeader, {
        grant_type: 'authorization_code',
        code: aliceCode2,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }) as { access_token: string; id_token: string };
      expect((await provider.userInfo(aliceTokens2.access_token)).sub).toBe(alice.user.id);

      // Verify new token was signed with the rotated key!
      const newJwk = jwksAfter.keys.find((k) => k.kid === rotatedKey.kid)!;
      expect(verifyRs256Jwt(newJwk, aliceTokens2.id_token)?.header.kid).toBe(rotatedKey.kid);

      await transactions.run((tx) => replaceUserTagsInTransaction(tx, alice.user.id, []));
      await expect(provider.userInfo(aliceTokens2.access_token))
        .rejects.toMatchObject({ error: 'invalid_token' });
      expect(await provider.prepareAuthorization(alice.user, alice.sessionId, baseParams))
        .toMatchObject({ kind: 'unauthorized' });

      // 9. mustChangePassword blocks authorization.
      const mustChangeUser: AuthUser = { ...bob.user, mustChangePassword: true };
      expect(await provider.prepareAuthorization(mustChangeUser, bob.sessionId, baseParams))
        .toEqual({ kind: 'must_change_password' });

      // 10. allowAllUsers switch: enabling admits untagged Alice & Admin; disabling revokes Alice's token!
      const latestClient = await clients.get(created.client.id);
      const allUsersOn = await clients.update(adminActor, created.client.id, {
        expectedRevision: latestClient.revision,
        allowAllUsers: true,
      });
      expect(allUsersOn.allowAllUsers).toBe(true);
      expect(allUsersOn.authorizedUserCount).toBe(3);
      const effAll = await clients.effectiveUsers(created.client.id);
      expect(effAll.every((entry) => entry.viaAllUsers)).toBe(true);

      const aliceViaAll = await provider.decideAuthorization(alice.user, alice.sessionId, {
        ...baseParams,
        decision: 'approve',
      });
      const aliceAllCode = new URL(aliceViaAll.redirectTo).searchParams.get('code')!;
      const aliceAllTokens = await provider.exchangeToken(authHeader, {
        grant_type: 'authorization_code',
        code: aliceAllCode,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }) as { access_token: string };
      expect((await provider.userInfo(aliceAllTokens.access_token)).sub).toBe(alice.user.id);

      // Turn allowAllUsers off + auto-create a brand-new authorized tag by name!
      const allUsersOff = await clients.update(adminActor, created.client.id, {
        expectedRevision: allUsersOn.revision,
        allowAllUsers: false,
        authorizedTags: ['auto-oidc-tag'],
      });
      expect(allUsersOff.allowAllUsers).toBe(false);
      expect(allUsersOff.authorizedTags.map((t) => t.name)).toEqual(['auto-oidc-tag']);
      await expect(provider.userInfo(aliceAllTokens.access_token))
        .rejects.toMatchObject({ error: 'invalid_token' });

      // Deleting the client automatically prunes the now-unused `auto-oidc-tag`.
      await clients.delete(adminActor, created.client.id);
      const remainingTags = await database.selectFrom('iam.user_tags').select('name').execute();
      expect(remainingTags.map((row) => row.name)).not.toContain('auto-oidc-tag');
    });
  });
});
