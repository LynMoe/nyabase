import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  AuditAction,
  OIDC_AUTH_CODE_TTL_SECONDS,
  type OidcAuthorizeDecisionRequest,
  type OidcAuthorizeDecisionResponse,
  type OidcAuthorizeParams,
  type OidcAuthorizePreflightResponse,
  type OidcAuthorizePrepareResponse,
  OidcClientType,
  type OidcProviderStatusDto,
  OidcScope,
  type UserOidcGrantDto,
} from '@nyabase/common';
import { NyabaseConfigService } from '../platform/config/nyabase-config.service.js';
import type { AuthUser } from '../iam/auth-persistence.js';
import { AuditService } from '../iam/audit.service.js';
import { SessionRevocationService } from '../iam/session-revocation.service.js';
import { type Actor, requireUserId } from '../iam/actor.js';
import { OidcClientsRepository, type OidcClientRow } from './oidc-clients.repository.js';
import { OidcKeysService } from './oidc-keys.service.js';
import { type OidcLiveUser, OidcTokensRepository } from './oidc-tokens.repository.js';
import {
  computeAtHash,
  constantTimeEqual,
  generateOpaqueToken,
  parseClientBasicAuth,
  sha256Hex,
  signRs256Jwt,
  verifyPkceS256,
} from './oidc-crypto.js';
import { buildOidcRedirectUrl, OidcProtocolError } from './oidc-errors.js';
import {
  type AuthorizeValidationResult,
  buildOidcDiscoveryDocument,
  buildOidcUserClaims,
  needsOidcReauth,
  oidcErrorRedirect,
  parseFormStringMap,
  parseOidcScopes,
  validateOidcAuthorizeParams,
} from './oidc-protocol-rules.js';

@Injectable()
export class OidcProviderService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OidcProviderService.name);
  private unsubscribeRevocation: (() => void) | null = null;

  constructor(
    private readonly config: NyabaseConfigService,
    private readonly clients: OidcClientsRepository,
    private readonly keys: OidcKeysService,
    private readonly tokens: OidcTokensRepository,
    private readonly audit: AuditService,
    private readonly sessionRevocations: SessionRevocationService,
  ) {}

  onModuleInit(): void {
    this.unsubscribeRevocation = this.sessionRevocations.subscribe((userId, sessionId) => {
      if (sessionId !== undefined) return;
      void this.tokens.revokeAllForUser(userId).catch((error: unknown) => {
        this.logger.warn(
          `OIDC token revocation failed for user ${userId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    });
  }

  onModuleDestroy(): void {
    this.unsubscribeRevocation?.();
    this.unsubscribeRevocation = null;
  }

  configuredIssuer(): string | null {
    const raw = this.config.get<string>('oidc.issuer').trim();
    return raw.length > 0 ? raw : null;
  }

  async status(): Promise<OidcProviderStatusDto> {
    const issuer = this.configuredIssuer();
    if (issuer) await this.keys.ensureActiveSigningKey();
    const keys = await this.keys.listSummaries();
    const activeKey = keys.find((key) => key.status === 'active') ?? null;
    if (!issuer) {
      return {
        enabled: false,
        issuer: null,
        discoveryUrl: null,
        jwksUrl: null,
        authorizeUrl: null,
        tokenUrl: null,
        userinfoUrl: null,
        revocationUrl: null,
        activeKey,
        keys,
      };
    }
    return {
      enabled: true,
      issuer,
      discoveryUrl: `${issuer}/.well-known/openid-configuration`,
      jwksUrl: `${issuer}/api/oidc/jwks`,
      authorizeUrl: `${issuer}/oidc/authorize`,
      tokenUrl: `${issuer}/api/oidc/token`,
      userinfoUrl: `${issuer}/api/oidc/userinfo`,
      revocationUrl: `${issuer}/api/oidc/revoke`,
      activeKey,
      keys,
    };
  }

  discoveryDocument(): Record<string, unknown> {
    return buildOidcDiscoveryDocument(this.requireIssuer());
  }

  async jwks(): Promise<{ keys: Array<Record<string, unknown>> }> {
    this.requireIssuer();
    return this.keys.jwks();
  }

  async preflightAnonymous(params: OidcAuthorizeParams): Promise<OidcAuthorizePreflightResponse> {
    const validated = await this.validateAuthorizeRequest(params);
    if (validated.kind !== 'ok') return validated;
    const { context } = validated;
    return {
      kind: 'redirect_error',
      redirectTo: oidcErrorRedirect(
        context.redirectUri,
        context.issuer,
        'login_required',
        'User authentication is required',
        context.state,
      ),
    };
  }

  async prepareAuthorization(
    user: AuthUser,
    sessionId: string | undefined,
    params: OidcAuthorizeParams,
  ): Promise<OidcAuthorizePrepareResponse> {
    const validated = await this.validateAuthorizeRequest(params);
    if (validated.kind !== 'ok') return validated;
    const { context } = validated;
    const { client, prompts } = context;

    if (user.mustChangePassword) {
      if (prompts.has('none')) {
        return {
          kind: 'redirect_error',
          redirectTo: oidcErrorRedirect(
            context.redirectUri,
            context.issuer,
            'interaction_required',
            'Password change is required before authorization',
            context.state,
          ),
        };
      }
      return { kind: 'must_change_password' };
    }

    const admitted = await this.tokens.hasEffectiveAccess(user.id, client.id);
    if (!admitted) {
      const denyRedirectTo = oidcErrorRedirect(
        context.redirectUri,
        context.issuer,
        'access_denied',
        'You are not authorized to access this application',
        context.state,
      );
      if (prompts.has('none')) return { kind: 'redirect_error', redirectTo: denyRedirectTo };
      return {
        kind: 'unauthorized',
        client: { id: client.id, clientId: client.client_id, name: client.name },
        denyRedirectTo,
      };
    }

    const authTime = await this.resolveAuthTime(user.id, sessionId);
    if (needsOidcReauth(authTime, prompts, context.maxAgeSeconds)) {
      if (prompts.has('none')) {
        return {
          kind: 'redirect_error',
          redirectTo: oidcErrorRedirect(
            context.redirectUri,
            context.issuer,
            'login_required',
            'Fresh authentication is required',
            context.state,
          ),
        };
      }
      return {
        kind: 'reauth_required',
        client: { id: client.id, clientId: client.client_id, name: client.name },
      };
    }

    const preview = {
      id: client.id,
      clientId: client.client_id,
      name: client.name,
      description: client.description,
      redirectOrigin: context.redirectOrigin,
    };
    const existingConsent = await this.tokens.findConsentScopes(user.id, client.id);
    const alreadyConsented = existingConsent !== null
      && context.scopes.every((scope) => existingConsent.includes(scope));

    if (!prompts.has('consent') && (client.skip_consent || alreadyConsented)) {
      return { kind: 'auto_approve', client: preview, scopes: context.scopes };
    }
    if (prompts.has('none')) {
      return {
        kind: 'redirect_error',
        redirectTo: oidcErrorRedirect(
          context.redirectUri,
          context.issuer,
          'consent_required',
          'User consent is required',
          context.state,
        ),
      };
    }

    const tags = await this.tokens.loadUserTagNames(user.id);
    return {
      kind: 'consent',
      client: preview,
      scopes: context.scopes,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        email: user.email,
        tags,
      },
    };
  }

  async decideAuthorization(
    user: AuthUser,
    sessionId: string | undefined,
    input: OidcAuthorizeDecisionRequest,
  ): Promise<OidcAuthorizeDecisionResponse> {
    const { decision, ...params } = input;
    const validated = await this.validateAuthorizeRequest(params);
    if (validated.kind === 'fatal_error') {
      throw new OidcProtocolError(400, validated.error, validated.description);
    }
    if (validated.kind === 'redirect_error') return { redirectTo: validated.redirectTo };
    const { context } = validated;
    const { client } = context;

    if (user.mustChangePassword) {
      throw new OidcProtocolError(403, 'interaction_required', 'Password change is required');
    }

    if (decision === 'deny') {
      await this.audit.log(
        user.id,
        AuditAction.OidcAuthorizeDeny,
        client.id,
        'oidc_client',
        { clientId: client.client_id, clientName: client.name, scopes: context.scopes },
      );
      return {
        redirectTo: oidcErrorRedirect(
          context.redirectUri,
          context.issuer,
          'access_denied',
          'User denied the authorization request',
          context.state,
        ),
      };
    }

    const authTime = await this.resolveAuthTime(user.id, sessionId);
    if (needsOidcReauth(authTime, context.prompts, context.maxAgeSeconds)) {
      throw new OidcProtocolError(403, 'login_required', 'Fresh authentication is required');
    }

    const rawCode = generateOpaqueToken('nyacode_', 32);
    const issued = await this.tokens.issueAuthorizationCode({
      codeHash: sha256Hex(rawCode),
      clientId: client.id,
      userId: user.id,
      authVersion: user.authVersion,
      redirectUri: context.redirectUri,
      scopes: context.scopes,
      nonce: context.nonce,
      codeChallenge: context.codeChallenge,
      codeChallengeMethod: context.codeChallengeMethod,
      authTime,
      ttlSeconds: OIDC_AUTH_CODE_TTL_SECONDS,
      recordConsent: true,
      onIssued: (tx) => this.audit.append(
        tx,
        user.id,
        AuditAction.OidcAuthorizeApprove,
        client.id,
        'oidc_client',
        { clientId: client.client_id, clientName: client.name, scopes: context.scopes },
      ),
    });

    if (!issued.ok) {
      return {
        redirectTo: oidcErrorRedirect(
          context.redirectUri,
          context.issuer,
          'access_denied',
          'You are not authorized to access this application',
          context.state,
        ),
      };
    }

    return {
      redirectTo: buildOidcRedirectUrl(context.redirectUri, {
        code: rawCode,
        state: context.state,
        iss: context.issuer,
      }),
    };
  }

  async exchangeToken(
    headers: Record<string, unknown>,
    rawBody: unknown,
  ): Promise<Record<string, unknown>> {
    const issuer = this.requireIssuer();
    const body = parseFormStringMap(rawBody);
    const grantType = body.grant_type;
    if (!grantType) {
      throw new OidcProtocolError(400, 'invalid_request', 'grant_type is required');
    }

    const client = await this.authenticateClient(headers, body);
    if (grantType === 'authorization_code') return this.exchangeAuthorizationCode(issuer, client, body);
    if (grantType === 'refresh_token') return this.exchangeRefreshToken(issuer, client, body);
    throw new OidcProtocolError(400, 'unsupported_grant_type', `Unsupported grant_type: ${grantType}`);
  }

  async userInfo(bearerToken: string | null): Promise<Record<string, unknown>> {
    this.requireIssuer();
    if (!bearerToken) {
      throw new OidcProtocolError(
        401,
        'invalid_token',
        'Bearer access token is required',
        'Bearer error="invalid_token", error_description="Bearer access token is required"',
      );
    }
    const resolved = await this.tokens.resolveAccessToken(sha256Hex(bearerToken));
    if (!resolved) {
      throw new OidcProtocolError(
        401,
        'invalid_token',
        'The access token is invalid, expired, or revoked',
        'Bearer error="invalid_token", error_description="The access token is invalid, expired, or revoked"',
      );
    }
    return buildOidcUserClaims(resolved.user, resolved.scopes);
  }

  async revokeToken(headers: Record<string, unknown>, rawBody: unknown): Promise<void> {
    this.requireIssuer();
    const body = parseFormStringMap(rawBody);
    const client = await this.authenticateClient(headers, body);
    const token = body.token?.trim();
    if (!token) throw new OidcProtocolError(400, 'invalid_request', 'token is required');
    await this.tokens.revokeTokenForClient(client.id, sha256Hex(token));
  }

  listUserGrants(actor: Actor): Promise<UserOidcGrantDto[]> {
    return this.tokens.listGrantsForUser(requireUserId(actor));
  }

  async revokeUserGrant(actor: Actor, clientId: string): Promise<{ revoked: boolean }> {
    const userId = requireUserId(actor);
    const revoked = await this.tokens.revokeUserGrant(
      userId,
      clientId,
      (tx, clientName) => this.audit.append(
        tx,
        userId,
        AuditAction.RevokeOidcConsent,
        clientId,
        'oidc_client',
        { clientName },
      ),
    );
    if (!revoked) throw new NotFoundException('OIDC authorization grant not found');
    return { revoked: true };
  }

  private async exchangeAuthorizationCode(
    issuer: string,
    client: OidcClientRow,
    body: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const rawCode = body.code?.trim();
    const redirectUri = body.redirect_uri?.trim();
    const codeVerifier = body.code_verifier?.trim();
    if (!rawCode) throw new OidcProtocolError(400, 'invalid_request', 'code is required');
    if (!redirectUri) throw new OidcProtocolError(400, 'invalid_request', 'redirect_uri is required');

    const accessTokenTtl = this.config.get<number>('oidc.accessTokenTtlSeconds');
    const refreshTokenTtlDays = this.config.get<number>('oidc.refreshTokenTtlDays');
    const rawAccessToken = generateOpaqueToken('nyaoa_', 32);
    const candidateRefreshToken = generateOpaqueToken('nyaor_', 32);
    let issueRefresh = false;

    const consumed = await this.tokens.consumeCodeAndIssueTokens({
      codeHash: sha256Hex(rawCode),
      clientId: client.id,
      redirectUri,
      accessTokenHash: sha256Hex(rawAccessToken),
      accessTokenTtlSeconds: accessTokenTtl,
      refreshTokenHash: client.allowed_scopes.includes(OidcScope.OfflineAccess)
        ? sha256Hex(candidateRefreshToken)
        : null,
      refreshTokenTtlDays,
      verifyCode: (code) => {
        issueRefresh = code.scopes.includes(OidcScope.OfflineAccess)
          && client.allowed_scopes.includes(OidcScope.OfflineAccess);
        if (code.codeChallenge) return Boolean(codeVerifier && verifyPkceS256(codeVerifier, code.codeChallenge));
        if (client.require_pkce) return false;
        return !codeVerifier;
      },
      onReplay: (tx, info) => this.audit.append(
        tx,
        null,
        AuditAction.OidcTokenReplay,
        info.clientId,
        'oidc_client',
        { kind: 'authorization_code', userId: info.userId, clientId: client.client_id },
      ),
    });

    if (consumed.kind !== 'consumed') {
      throw new OidcProtocolError(400, 'invalid_grant', 'Authorization code is invalid, expired, or already used');
    }

    const idToken = await this.signIdToken({
      issuer,
      clientId: client.client_id,
      user: consumed.user,
      scopes: consumed.code.scopes,
      accessToken: rawAccessToken,
      authTime: consumed.code.authTime,
      nonce: consumed.code.nonce,
      ttlSeconds: accessTokenTtl,
    });

    return {
      access_token: rawAccessToken,
      token_type: 'Bearer',
      expires_in: accessTokenTtl,
      scope: consumed.code.scopes.join(' '),
      id_token: idToken,
      ...(issueRefresh ? { refresh_token: candidateRefreshToken } : {}),
    };
  }

  private async exchangeRefreshToken(
    issuer: string,
    client: OidcClientRow,
    body: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    if (!client.allowed_scopes.includes(OidcScope.OfflineAccess)) {
      throw new OidcProtocolError(400, 'unauthorized_client', 'Refresh tokens are not enabled for this client');
    }
    const rawRefresh = body.refresh_token?.trim();
    if (!rawRefresh) throw new OidcProtocolError(400, 'invalid_request', 'refresh_token is required');

    let requestedScopes: OidcScope[] | null = null;
    if (body.scope !== undefined && body.scope.trim() !== '') {
      const parsed = parseOidcScopes(body.scope, client.allowed_scopes as OidcScope[]);
      if (!parsed.ok) throw new OidcProtocolError(400, 'invalid_scope', parsed.description);
      requestedScopes = parsed.scopes;
    }

    const accessTokenTtl = this.config.get<number>('oidc.accessTokenTtlSeconds');
    const refreshTokenTtlDays = this.config.get<number>('oidc.refreshTokenTtlDays');
    const nextAccessToken = generateOpaqueToken('nyaoa_', 32);
    const nextRefreshToken = generateOpaqueToken('nyaor_', 32);

    const rotated = await this.tokens.rotateRefreshToken({
      refreshTokenHash: sha256Hex(rawRefresh),
      clientId: client.id,
      requestedScopes,
      nextAccessTokenHash: sha256Hex(nextAccessToken),
      accessTokenTtlSeconds: accessTokenTtl,
      nextRefreshTokenHash: sha256Hex(nextRefreshToken),
      refreshTokenTtlDays,
      onReplay: (tx, info) => this.audit.append(
        tx,
        null,
        AuditAction.OidcTokenReplay,
        info.clientId,
        'oidc_client',
        { kind: 'refresh_token', userId: info.userId, clientId: client.client_id },
      ),
    });

    if (rotated.kind !== 'rotated') {
      throw new OidcProtocolError(400, 'invalid_grant', 'Refresh token is invalid, expired, or revoked');
    }

    const idToken = await this.signIdToken({
      issuer,
      clientId: client.client_id,
      user: rotated.user,
      scopes: rotated.scopes,
      accessToken: nextAccessToken,
      authTime: rotated.authTime,
      nonce: null,
      ttlSeconds: accessTokenTtl,
    });

    return {
      access_token: nextAccessToken,
      token_type: 'Bearer',
      expires_in: accessTokenTtl,
      scope: rotated.scopes.join(' '),
      id_token: idToken,
      refresh_token: nextRefreshToken,
    };
  }

  private async authenticateClient(
    headers: Record<string, unknown>,
    body: Record<string, string>,
  ): Promise<OidcClientRow> {
    const basic = parseClientBasicAuth(headers.authorization);
    const hasBasicHeader = typeof headers.authorization === 'string'
      && /^basic\s/i.test(headers.authorization);
    if (hasBasicHeader && !basic) {
      throw new OidcProtocolError(401, 'invalid_client', 'Malformed Basic authorization header', 'Basic realm="oidc"');
    }
    const bodyClientId = body.client_id?.trim() || undefined;
    const bodyClientSecret = body.client_secret !== undefined ? body.client_secret : undefined;

    if (basic && bodyClientSecret !== undefined) {
      throw new OidcProtocolError(400, 'invalid_request', 'Multiple client authentication methods provided');
    }
    if (basic && bodyClientId && bodyClientId !== basic.clientId) {
      throw new OidcProtocolError(400, 'invalid_request', 'client_id in body does not match Basic auth');
    }

    const clientId = basic?.clientId ?? bodyClientId;
    const clientSecret = basic?.clientSecret ?? bodyClientSecret;
    if (!clientId) {
      throw new OidcProtocolError(401, 'invalid_client', 'client_id is required', 'Basic realm="oidc"');
    }

    const client = await this.clients.findByClientId(clientId);
    if (!client || !client.enabled) {
      throw new OidcProtocolError(401, 'invalid_client', 'Unknown or disabled client', 'Basic realm="oidc"');
    }

    if (client.client_type === OidcClientType.Public) {
      if (clientSecret !== undefined && clientSecret !== '') {
        throw new OidcProtocolError(401, 'invalid_client', 'Public clients must not send a client_secret');
      }
      return client;
    }

    if (!clientSecret || !client.client_secret_hash) {
      throw new OidcProtocolError(401, 'invalid_client', 'Client authentication failed', 'Basic realm="oidc"');
    }
    if (!constantTimeEqual(sha256Hex(clientSecret), client.client_secret_hash)) {
      throw new OidcProtocolError(401, 'invalid_client', 'Client authentication failed', 'Basic realm="oidc"');
    }
    return client;
  }

  private async validateAuthorizeRequest(params: OidcAuthorizeParams): Promise<AuthorizeValidationResult> {
    const issuer = this.configuredIssuer();
    if (!issuer) {
      return {
        kind: 'fatal_error',
        error: 'temporarily_unavailable',
        description: 'OIDC identity provider is not enabled (oidc.issuer is not configured)',
      };
    }
    const clientId = params.client_id.trim();
    if (!clientId) return { kind: 'fatal_error', error: 'invalid_request', description: 'Missing client_id' };
    if (!params.redirect_uri.trim()) {
      return { kind: 'fatal_error', error: 'invalid_request', description: 'Missing redirect_uri' };
    }
    const client = await this.clients.findByClientId(clientId);
    if (!client || !client.enabled) {
      return { kind: 'fatal_error', error: 'unauthorized_client', description: 'Unknown or disabled OIDC client' };
    }
    return validateOidcAuthorizeParams(issuer, client, params);
  }

  private async resolveAuthTime(userId: string, sessionId: string | undefined): Promise<Date> {
    if (sessionId) {
      const started = await this.tokens.findSessionStartedAt(userId, sessionId);
      if (started) return started;
    }
    return new Date(0);
  }

  private async signIdToken(input: {
    issuer: string;
    clientId: string;
    user: OidcLiveUser;
    scopes: readonly OidcScope[];
    accessToken: string;
    authTime: Date;
    nonce: string | null;
    ttlSeconds: number;
  }): Promise<string> {
    const key = await this.keys.ensureActiveSigningKey();
    const nowSec = Math.floor(Date.now() / 1_000);
    const claims: Record<string, unknown> = {
      ...buildOidcUserClaims(input.user, input.scopes),
      iss: input.issuer,
      aud: input.clientId,
      iat: nowSec,
      exp: nowSec + input.ttlSeconds,
      auth_time: Math.floor(input.authTime.getTime() / 1_000),
      at_hash: computeAtHash(input.accessToken),
      ...(input.nonce ? { nonce: input.nonce } : {}),
    };
    return signRs256Jwt(key.privateKeyPem, key.kid, claims);
  }

  private requireIssuer(): string {
    const issuer = this.configuredIssuer();
    if (!issuer) {
      throw new OidcProtocolError(404, 'temporarily_unavailable', 'OIDC identity provider is not configured');
    }
    return issuer;
  }
}
