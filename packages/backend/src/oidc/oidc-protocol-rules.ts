import {
  OIDC_SCOPES,
  type OidcAuthorizeParams,
  OidcClientType,
  OidcScope,
} from '@nyabase/common';
import type { OidcClientRow } from './oidc-clients.repository.js';
import type { OidcLiveUser } from './oidc-tokens.repository.js';
import { buildOidcRedirectUrl } from './oidc-errors.js';

export const FRESH_REAUTH_WINDOW_MS = 60_000;
const ALLOWED_PROMPTS = new Set(['none', 'login', 'consent']);

export interface ValidatedAuthorizeContext {
  issuer: string;
  client: OidcClientRow;
  redirectUri: string;
  redirectOrigin: string;
  scopes: OidcScope[];
  state?: string;
  nonce: string | null;
  codeChallenge: string | null;
  codeChallengeMethod: 'S256' | null;
  prompts: Set<string>;
  maxAgeSeconds: number | null;
}

export type AuthorizeValidationResult =
  | { kind: 'ok'; context: ValidatedAuthorizeContext }
  | { kind: 'redirect_error'; redirectTo: string }
  | { kind: 'fatal_error'; error: string; description: string };

export function buildOidcDiscoveryDocument(issuer: string): Record<string, unknown> {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oidc/authorize`,
    token_endpoint: `${issuer}/api/oidc/token`,
    userinfo_endpoint: `${issuer}/api/oidc/userinfo`,
    jwks_uri: `${issuer}/api/oidc/jwks`,
    revocation_endpoint: `${issuer}/api/oidc/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    scopes_supported: [...OIDC_SCOPES],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
    claims_supported: [
      'iss', 'sub', 'aud', 'exp', 'iat', 'auth_time', 'nonce', 'at_hash',
      'preferred_username', 'name', 'updated_at', 'email', 'email_verified',
      'role', 'roles', 'groups',
    ],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
  };
}

export function oidcErrorRedirect(
  redirectUri: string,
  issuer: string,
  error: string,
  description: string,
  state?: string,
): string {
  return buildOidcRedirectUrl(redirectUri, {
    error,
    error_description: description,
    state,
    iss: issuer,
  });
}

export function parseOidcScopes(
  raw: string,
  allowed: readonly OidcScope[],
): { ok: true; scopes: OidcScope[] } | { ok: false; description: string } {
  const tokens = [...new Set(raw.trim().split(/\s+/).filter(Boolean))];
  if (!tokens.includes(OidcScope.OpenId)) {
    return { ok: false, description: 'scope must include openid' };
  }
  const allowedSet = new Set<string>(allowed);
  for (const token of tokens) {
    if (!allowedSet.has(token)) {
      return { ok: false, description: `Scope "${token}" is not allowed for this client` };
    }
  }
  return { ok: true, scopes: tokens as OidcScope[] };
}

export function validateOidcAuthorizeParams(
  issuer: string,
  client: OidcClientRow,
  params: OidcAuthorizeParams,
): AuthorizeValidationResult {
  const redirectUri = params.redirect_uri.trim();
  // RFC 6749 §3.1.2.3: exact byte-for-byte redirect_uri match BEFORE any redirect.
  if (!client.redirect_uris.includes(redirectUri)) {
    return {
      kind: 'fatal_error',
      error: 'invalid_request',
      description: 'redirect_uri is not registered for this client',
    };
  }

  const state = params.state?.trim() || undefined;
  const redirectError = (error: string, description: string) => ({
    kind: 'redirect_error' as const,
    redirectTo: oidcErrorRedirect(redirectUri, issuer, error, description, state),
  });

  if (params.response_type.trim() !== 'code') {
    return redirectError('unsupported_response_type', 'Only response_type=code is supported');
  }

  const parsedScopes = parseOidcScopes(params.scope ?? '', client.allowed_scopes as OidcScope[]);
  if (!parsedScopes.ok) {
    return redirectError('invalid_scope', parsedScopes.description);
  }

  const prompts = new Set((params.prompt ?? '').trim().split(/\s+/).filter(Boolean));
  for (const token of prompts) {
    if (!ALLOWED_PROMPTS.has(token)) {
      return redirectError('invalid_request', `Unsupported prompt value: ${token}`);
    }
  }
  if (prompts.has('none') && prompts.size > 1) {
    return redirectError('invalid_request', 'prompt=none cannot be combined with other prompt values');
  }

  let maxAgeSeconds: number | null = null;
  if (params.max_age !== undefined && params.max_age.trim() !== '') {
    if (!/^\d{1,9}$/.test(params.max_age.trim())) {
      return redirectError('invalid_request', 'max_age must be a non-negative integer');
    }
    maxAgeSeconds = Number.parseInt(params.max_age.trim(), 10);
  }

  const codeChallenge = params.code_challenge?.trim() || null;
  const codeChallengeMethod = params.code_challenge_method?.trim() || null;
  if (codeChallenge) {
    if (codeChallengeMethod !== 'S256') {
      return redirectError('invalid_request', 'Only code_challenge_method=S256 is supported');
    }
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
      return redirectError('invalid_request', 'Invalid code_challenge format');
    }
  } else if (client.require_pkce || client.client_type === OidcClientType.Public) {
    return redirectError('invalid_request', 'PKCE code_challenge (S256) is required for this client');
  } else if (codeChallengeMethod) {
    return redirectError('invalid_request', 'code_challenge_method requires code_challenge');
  }

  return {
    kind: 'ok',
    context: {
      issuer,
      client,
      redirectUri,
      redirectOrigin: new URL(redirectUri).origin,
      scopes: parsedScopes.scopes,
      state,
      nonce: params.nonce?.trim() || null,
      codeChallenge,
      codeChallengeMethod: codeChallenge ? 'S256' : null,
      prompts,
      maxAgeSeconds,
    },
  };
}

export function needsOidcReauth(
  authTime: Date,
  prompts: Set<string>,
  maxAgeSeconds: number | null,
): boolean {
  const ageMs = Date.now() - authTime.getTime();
  if (prompts.has('login')) return ageMs > FRESH_REAUTH_WINDOW_MS;
  if (maxAgeSeconds === null) return false;
  if (maxAgeSeconds === 0) return ageMs > FRESH_REAUTH_WINDOW_MS;
  return ageMs > maxAgeSeconds * 1_000;
}

export function buildOidcUserClaims(
  user: OidcLiveUser,
  scopes: readonly OidcScope[],
): Record<string, unknown> {
  const scopeSet = new Set(scopes);
  const claims: Record<string, unknown> = { sub: user.id };
  if (scopeSet.has(OidcScope.Profile)) {
    claims.preferred_username = user.username;
    claims.name = user.displayName;
    claims.updated_at = Math.floor(user.updatedAt.getTime() / 1_000);
  }
  if (scopeSet.has(OidcScope.Email) && user.email !== null) {
    claims.email = user.email;
    claims.email_verified = true;
  }
  if (scopeSet.has(OidcScope.Roles)) {
    claims.role = user.role;
    claims.roles = [user.role];
  }
  if (scopeSet.has(OidcScope.Groups)) {
    claims.groups = [...user.tags];
  }
  return claims;
}

export function parseFormStringMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') result[key] = value;
  }
  return result;
}
