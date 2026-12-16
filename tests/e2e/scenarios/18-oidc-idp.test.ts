// OIDC IdP end-to-end: discovery, JWKS, user email & tags, deny-by-default tag/user grants,
// Authorization Code + PKCE + Nonce, RS256 ID token verification, UserInfo, refresh rotation
// & replay detection, live revocation on tag removal, key rotation, and impersonation refusal.
import assert from 'node:assert/strict';
import { createHash, createPublicKey, randomBytes, verify as cryptoVerify, type JsonWebKey } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  ACT_AS_HEADER,
  type CreateOidcClientResponse,
  FailureCode,
  type OidcAuthorizeDecisionResponse,
  type OidcAuthorizePrepareResponse,
  type OidcClientDto,
  type OidcClientEffectiveUserDto,
  OidcClientType,
  type OidcProviderStatusDto,
  OidcScope,
  type OidcSigningKeyDto,
  Role,
  type RotateOidcClientSecretResponse,
  type SystemSettingsDto,
  type UserDto,
  type UserOidcGrantDto,
  type UserTagDto,
} from '@nyabase/common';
import { Api, ApiError, login, type Session } from '../client/api.js';
import { Harness, type TestUser } from '../client/harness.js';

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

function computeAtHash(accessToken: string): string {
  return createHash('sha256').update(accessToken, 'ascii').digest().subarray(0, 16).toString('base64url');
}

function basicHeader(clientId: string, clientSecret: string): string {
  const value = `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`;
  return `Basic ${Buffer.from(value, 'utf8').toString('base64')}`;
}

function verifyRs256IdToken(
  keys: Array<Record<string, unknown>>,
  idToken: string,
): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const parts = idToken.split('.');
  assert.equal(parts.length, 3, 'ID token must be a compact JWS');
  const [rawHeader, rawPayload, rawSig] = parts as [string, string, string];
  const header = JSON.parse(Buffer.from(rawHeader, 'base64url').toString('utf8')) as Record<string, unknown>;
  const payload = JSON.parse(Buffer.from(rawPayload, 'base64url').toString('utf8')) as Record<string, unknown>;
  assert.equal(header.alg, 'RS256');
  const jwk = keys.find((candidate) => candidate.kid === header.kid);
  assert.ok(jwk, `JWKS must publish signing key ${String(header.kid)}`);
  const publicKey = createPublicKey({ key: jwk as JsonWebKey, format: 'jwk' });
  const ok = cryptoVerify(
    'RSA-SHA256',
    Buffer.from(`${rawHeader}.${rawPayload}`, 'ascii'),
    publicKey,
    Buffer.from(rawSig, 'base64url'),
  );
  assert.equal(ok, true, 'RS256 signature must verify against JWKS public key');
  return { header, payload };
}

async function clearMustChangePassword(baseUrl: string, user: TestUser): Promise<Session> {
  const nextPassword = `${user.password}-ready`;
  await user.session.api.patch(`/users/${user.id}`, {
    password: nextPassword,
    currentPassword: user.password,
  });
  user.password = nextPassword;
  const fresh = await login(baseUrl, user.username, nextPassword);
  user.session = fresh;
  return fresh;
}

async function failure(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ApiError, `expected ApiError, got ${String(error)}`);
    return error;
  }
  throw new assert.AssertionError({ message: 'expected request to fail' });
}

describe('OIDC IdP, user email and user tags', () => {
  let h: Harness;
  let originalIssuer = '';

  before(async () => {
    h = await Harness.start();
    const settings = await h.api.get<SystemSettingsDto>('/admin/system-settings');
    const issuerField = settings.fields.find((field) => field.key === 'oidc.issuer');
    originalIssuer = typeof issuerField?.effectiveValue === 'string' ? issuerField.effectiveValue : '';

    await h.api.patch<SystemSettingsDto>('/admin/system-settings', {
      expectedRevision: settings.revision,
      values: { 'oidc.issuer': h.state.baseUrl },
    });
    h.defer('restore oidc.issuer', async () => {
      const latest = await h.api.get<SystemSettingsDto>('/admin/system-settings');
      await h.api.patch('/admin/system-settings', {
        expectedRevision: latest.revision,
        values: { 'oidc.issuer': originalIssuer },
      });
    });
  });

  after(async () => h?.cleanup());

  it('serves standard well-known discovery, JWKS, and form-POST authorize redirect', async () => {
    const base = h.state.baseUrl;
    for (const path of ['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server']) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(res.headers.get('access-control-allow-credentials'), null);
      const doc = (await res.json()) as Record<string, unknown>;
      assert.equal(doc.issuer, base);
      assert.equal(doc.authorization_endpoint, `${base}/oidc/authorize`);
      assert.equal(doc.token_endpoint, `${base}/api/oidc/token`);
      assert.equal(doc.userinfo_endpoint, `${base}/api/oidc/userinfo`);
      assert.equal(doc.jwks_uri, `${base}/api/oidc/jwks`);
      assert.equal(doc.revocation_endpoint, `${base}/api/oidc/revoke`);
      assert.deepEqual(doc.id_token_signing_alg_values_supported, ['RS256']);
      assert.deepEqual(doc.code_challenge_methods_supported, ['S256']);
    }

    const jwksRes = await fetch(`${base}/api/oidc/jwks`);
    assert.equal(jwksRes.status, 200);
    assert.equal(jwksRes.headers.get('access-control-allow-origin'), '*');
    const jwks = (await jwksRes.json()) as { keys: Array<Record<string, unknown>> };
    assert.ok(jwks.keys.length >= 1, 'JWKS exposes at least one RS256 public key');
    assert.equal(jwks.keys[0]?.alg, 'RS256');
    assert.equal(jwks.keys[0]?.kty, 'RSA');

    const postAuth = await fetch(`${base}/oidc/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: 'demo', response_type: 'code', state: 'st1' }).toString(),
      redirect: 'manual',
    });
    assert.equal(postAuth.status, 303);
    assert.equal(postAuth.headers.get('location'), '/oidc/authorize?client_id=demo&response_type=code&state=st1');
  });

  it('enforces user email, tags, deny-by-default OIDC access, full auth-code + PKCE + refresh + revocation', async () => {
    const base = h.state.baseUrl;
    const alice = await h.newUser('oidc-alice');
    const bob = await h.newUser('oidc-bob');

    // Assign email + tag by name directly (auto-creates the tag without pre-creating an instance!).
    const tagName = h.name('ml');
    const aliceEmail = `${alice.username}@lab.example.org`;
    const aliceUpdated = await h.api.patch<UserDto>(`/users/${alice.id}`, {
      email: `  ${aliceEmail.toUpperCase()} `,
      tags: [tagName],
    });
    assert.equal(aliceUpdated.email, aliceEmail);
    assert.equal(aliceUpdated.tags?.length, 1);
    const tag = aliceUpdated.tags![0]!;
    assert.equal(tag.name, tagName);
    h.defer(`delete tag ${tag.name} if still present`, async () => {
      try {
        await h.api.delete(`/admin/user-tags/${tag.id}`);
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) throw error;
      }
    });

    // Email uniqueness across non-deleted users + refusal on self-service route.
    const emailConflict = await failure(h.api.patch(`/users/${bob.id}`, { email: aliceEmail }));
    assert.equal(emailConflict.status, 409);
    assert.equal(emailConflict.code, FailureCode.UserEmailConflict);
    assert.equal(await bob.session.api.status('PATCH', `/users/${bob.id}`, { email: 'self@lab.example.org' }), 400);
    assert.equal(await bob.session.api.status('PATCH', `/users/${bob.id}`, { tagIds: [tag.id] }), 400);
    assert.equal(await bob.session.api.status('PATCH', `/users/${bob.id}`, { tags: [tagName] }), 400);

    // Create confidential OIDC app with zero grants initially (deny-by-default).
    const redirectUri = 'https://grafana.example.org/login/generic_oauth';
    const created = await h.api.post<CreateOidcClientResponse>('/admin/oidc-clients', {
      name: h.name('grafana'),
      description: 'E2E OIDC app',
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
      enabled: true,
    });
    h.defer(`delete oidc client ${created.client.name}`, async () => {
      await h.api.delete(`/admin/oidc-clients/${created.client.id}`);
    });
    assert.ok(created.clientSecret?.startsWith('nyas_'));
    assert.equal(created.client.authorizedUserCount, 0);

    const verifier = randomBytes(32).toString('base64url');
    const challenge = pkceChallenge(verifier);
    const authParams = {
      client_id: created.client.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid profile email roles groups offline_access',
      state: 'e2e-state-1',
      nonce: 'e2e-nonce-1',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    };

    // Newly created user with mustChangePassword=true is blocked before authorization.
    const mustChange = await alice.session.api.post<OidcAuthorizePrepareResponse>(
      '/oidc/authorize/prepare',
      authParams,
    );
    assert.deepEqual(mustChange, { kind: 'must_change_password' });

    // Clear mustChangePassword for Alice and Bob.
    await clearMustChangePassword(base, alice);
    await clearMustChangePassword(base, bob);

    // Deny-by-default: neither admin, Alice, nor Bob may log in until granted!
    assert.equal(
      (await h.api.post<OidcAuthorizePrepareResponse>('/oidc/authorize/prepare', authParams)).kind,
      'unauthorized',
    );
    assert.equal(
      (await alice.session.api.post<OidcAuthorizePrepareResponse>('/oidc/authorize/prepare', authParams)).kind,
      'unauthorized',
    );
    assert.equal(
      (await bob.session.api.post<OidcAuthorizePrepareResponse>('/oidc/authorize/prepare', authParams)).kind,
      'unauthorized',
    );

    // Grant access by tag name (covers Alice) and by direct user (covers Bob).
    const granted = await h.api.patch<OidcClientDto>(`/admin/oidc-clients/${created.client.id}`, {
      expectedRevision: created.client.revision,
      authorizedTags: [tagName],
      authorizedUserIds: [bob.id],
    });
    assert.equal(granted.allowAllUsers, false);
    assert.equal(granted.authorizedUserCount, 2);

    const effective = await h.api.get<OidcClientEffectiveUserDto[]>(
      `/admin/oidc-clients/${created.client.id}/effective-users`,
    );
    assert.equal(effective.length, 2);
    const aliceEff = effective.find((entry) => entry.id === alice.id);
    const bobEff = effective.find((entry) => entry.id === bob.id);
    assert.equal(aliceEff?.direct, false);
    assert.deepEqual(aliceEff?.viaTags.map((item) => item.id), [tag.id]);
    assert.equal(bobEff?.direct, true);
    assert.deepEqual(bobEff?.viaTags, []);

    // Tag cannot be deleted while referenced by an OIDC client!
    const tagInUse = await failure(h.api.delete(`/admin/user-tags/${tag.id}`));
    assert.equal(tagInUse.status, 409);
    assert.equal(tagInUse.code, FailureCode.UserTagInUse);

    // Impersonation is strictly refused on OIDC authorization and grant routes!
    const impPrepare = await h.api.raw('POST', '/oidc/authorize/prepare', {
      headers: { [ACT_AS_HEADER]: alice.id },
      body: authParams,
    });
    assert.equal(impPrepare.status, 403);
    assert.equal(((await impPrepare.json()) as { code?: string }).code, 'IMPERSONATION_DENIED');

    // Full Authorization Code + PKCE + Nonce flow for Alice.
    const prepared = await alice.session.api.post<OidcAuthorizePrepareResponse>(
      '/oidc/authorize/prepare',
      authParams,
    );
    assert.equal(prepared.kind, 'consent');
    if (prepared.kind === 'consent') {
      assert.equal(prepared.user.email, aliceEmail);
      assert.deepEqual(prepared.user.tags, [tagName]);
    }

    const approved = await alice.session.api.post<OidcAuthorizeDecisionResponse>(
      '/oidc/authorize/decision',
      { ...authParams, decision: 'approve' },
    );
    const callbackUrl = new URL(approved.redirectTo);
    assert.equal(`${callbackUrl.origin}${callbackUrl.pathname}`, redirectUri);
    assert.equal(callbackUrl.searchParams.get('state'), 'e2e-state-1');
    assert.equal(callbackUrl.searchParams.get('iss'), base);
    const code = callbackUrl.searchParams.get('code');
    assert.ok(code);

    // Exchange authorization code at /api/oidc/token using Basic Auth + urlencoded form body.
    const tokenRes = await fetch(`${base}/api/oidc/token`, {
      method: 'POST',
      headers: {
        authorization: basicHeader(created.client.clientId, created.clientSecret!),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    assert.equal(tokenRes.status, 200);
    assert.equal(tokenRes.headers.get('cache-control'), 'no-store');
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      id_token: string;
      refresh_token: string;
      token_type: string;
    };
    assert.equal(tokens.token_type, 'Bearer');
    assert.ok(tokens.access_token.startsWith('nyaoa_'));
    assert.ok(tokens.refresh_token.startsWith('nyaor_'));

    // Verify RS256 ID token against live JWKS.
    const jwks1 = (await (await fetch(`${base}/api/oidc/jwks`)).json()) as {
      keys: Array<Record<string, unknown>>;
    };
    const { payload } = verifyRs256IdToken(jwks1.keys, tokens.id_token);
    assert.equal(payload.iss, base);
    assert.equal(payload.sub, alice.id);
    assert.equal(payload.aud, created.client.clientId);
    assert.equal(payload.nonce, 'e2e-nonce-1');
    assert.equal(payload.at_hash, computeAtHash(tokens.access_token));
    assert.equal(payload.preferred_username, alice.username);
    assert.equal(payload.email, aliceEmail);
    assert.equal(payload.email_verified, true);
    assert.equal(payload.role, Role.User);
    assert.deepEqual(payload.roles, [Role.User]);
    assert.deepEqual(payload.groups, [tagName]);

    // UserInfo succeeds with OIDC access token; Nyabase panel API rejects OIDC access token!
    const userInfoRes = await fetch(`${base}/api/oidc/userinfo`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    assert.equal(userInfoRes.status, 200);
    const userInfo = (await userInfoRes.json()) as Record<string, unknown>;
    assert.equal(userInfo.sub, alice.id);
    assert.equal(userInfo.email, aliceEmail);
    assert.deepEqual(userInfo.groups, [tagName]);

    assert.equal(
      await new Api(base, tokens.access_token).status('GET', '/auth/me'),
      401,
      'OIDC access token must never authenticate against Nyabase panel APIs',
    );

    // Refresh token rotation works and rotates signing key cleanly.
    const rotatedKey = await h.api.post<OidcSigningKeyDto>('/admin/oidc-clients/signing-keys/rotate');
    const jwks2 = (await (await fetch(`${base}/api/oidc/jwks`)).json()) as {
      keys: Array<Record<string, unknown>>;
    };
    assert.ok(jwks2.keys.length >= 2, 'JWKS keeps retiring key alongside the newly rotated key');

    const refreshRes = await fetch(`${base}/api/oidc/token`, {
      method: 'POST',
      headers: {
        authorization: basicHeader(created.client.clientId, created.clientSecret!),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
      }).toString(),
    });
    assert.equal(refreshRes.status, 200);
    const refreshed = (await refreshRes.json()) as {
      access_token: string;
      id_token: string;
      refresh_token: string;
    };
    const refreshedVerified = verifyRs256IdToken(jwks2.keys, refreshed.id_token);
    assert.equal(refreshedVerified.header.kid, rotatedKey.kid);

    // Replaying the consumed refresh token revokes the entire family + new access token!
    const replayRes = await fetch(`${base}/api/oidc/token`, {
      method: 'POST',
      headers: {
        authorization: basicHeader(created.client.clientId, created.clientSecret!),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
      }).toString(),
    });
    assert.equal(replayRes.status, 400);
    assert.equal(((await replayRes.json()) as { error: string }).error, 'invalid_grant');
    const revokedInfo = await fetch(`${base}/api/oidc/userinfo`, {
      headers: { authorization: `Bearer ${refreshed.access_token}` },
    });
    assert.equal(revokedInfo.status, 401);

    // Rotate client secret and verify old secret fails while new secret works.
    const rotatedSecret = await h.api.post<RotateOidcClientSecretResponse>(
      `/admin/oidc-clients/${created.client.id}/rotate-secret`,
      { expectedRevision: granted.revision },
    );
    assert.notEqual(rotatedSecret.clientSecret, created.clientSecret);

    // Alice's remembered consent enables auto_approve and shows up in /api/oidc/grants.
    assert.equal(
      (await alice.session.api.post<OidcAuthorizePrepareResponse>('/oidc/authorize/prepare', authParams)).kind,
      'auto_approve',
    );
    const myGrants = await alice.session.api.get<UserOidcGrantDto[]>('/oidc/grants');
    assert.ok(myGrants.some((entry) => entry.clientId === created.client.id));

    // Mint a new token with the rotated secret, then remove Alice's tag -> instant revocation!
    const approved2 = await alice.session.api.post<OidcAuthorizeDecisionResponse>(
      '/oidc/authorize/decision',
      { ...authParams, decision: 'approve' },
    );
    const code2 = new URL(approved2.redirectTo).searchParams.get('code')!;
    const oldSecretAttempt = await fetch(`${base}/api/oidc/token`, {
      method: 'POST',
      headers: {
        authorization: basicHeader(created.client.clientId, created.clientSecret!),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code2,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    assert.equal(oldSecretAttempt.status, 401);

    const newSecretTokenRes = await fetch(`${base}/api/oidc/token`, {
      method: 'POST',
      headers: {
        authorization: basicHeader(created.client.clientId, rotatedSecret.clientSecret),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code2,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    assert.equal(newSecretTokenRes.status, 200);
    const tokens2 = (await newSecretTokenRes.json()) as { access_token: string };

    // Remove tag from Alice -> UserInfo immediately returns 401 and authorize returns unauthorized.
    await h.api.patch(`/users/${alice.id}`, { tags: [] });
    const afterUntag = await fetch(`${base}/api/oidc/userinfo`, {
      headers: { authorization: `Bearer ${tokens2.access_token}` },
    });
    assert.equal(afterUntag.status, 401);
    assert.equal(
      (await alice.session.api.post<OidcAuthorizePrepareResponse>('/oidc/authorize/prepare', authParams)).kind,
      'unauthorized',
    );

    // Enable allowAllUsers switch -> untagged Alice and Admin are admitted immediately!
    const allUsersEnabled = await h.api.patch<OidcClientDto>(`/admin/oidc-clients/${created.client.id}`, {
      expectedRevision: rotatedSecret.client.revision,
      allowAllUsers: true,
    });
    assert.equal(allUsersEnabled.allowAllUsers, true);
    assert.equal(
      (await h.api.post<OidcAuthorizePrepareResponse>('/oidc/authorize/prepare', authParams)).kind,
      'consent',
    );
    const aliceViaAllApproved = await alice.session.api.post<OidcAuthorizeDecisionResponse>(
      '/oidc/authorize/decision',
      { ...authParams, decision: 'approve' },
    );
    const aliceViaAllCode = new URL(aliceViaAllApproved.redirectTo).searchParams.get('code')!;
    const aliceViaAllTokenRes = await fetch(`${base}/api/oidc/token`, {
      method: 'POST',
      headers: {
        authorization: basicHeader(created.client.clientId, rotatedSecret.clientSecret),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: aliceViaAllCode,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    assert.equal(aliceViaAllTokenRes.status, 200);
    const aliceViaAllTokens = (await aliceViaAllTokenRes.json()) as { access_token: string };
    assert.equal(
      (await fetch(`${base}/api/oidc/userinfo`, {
        headers: { authorization: `Bearer ${aliceViaAllTokens.access_token}` },
      })).status,
      200,
    );

    // Turning allowAllUsers back off + clearing tags immediately revokes Alice's token & auto-prunes tag!
    await h.api.patch<OidcClientDto>(`/admin/oidc-clients/${created.client.id}`, {
      expectedRevision: allUsersEnabled.revision,
      allowAllUsers: false,
      authorizedTags: [],
    });
    assert.equal(
      (await fetch(`${base}/api/oidc/userinfo`, {
        headers: { authorization: `Bearer ${aliceViaAllTokens.access_token}` },
      })).status,
      401,
    );
    const remainingTags = await h.api.get<UserTagDto[]>('/admin/user-tags');
    assert.equal(remainingTags.some((entry) => entry.id === tag.id), false, 'unused tag must be auto-pruned');

    // Status endpoint reflects enabled IdP and active key.
    const status = await h.api.get<OidcProviderStatusDto>('/admin/oidc-clients/status');
    assert.equal(status.enabled, true);
    assert.equal(status.activeKey?.kid, rotatedKey.kid);
  });
});
