import { z } from 'zod';
import { OidcClientType, OidcScope, UserStatus } from '../enums.js';

export const MAX_USER_EMAIL_LENGTH = 254;
export const MAX_USER_TAGS = 256;
export const MAX_TAGS_PER_USER = 32;
export const MAX_USER_TAG_NAME_LENGTH = 64;
export const MAX_USER_TAG_DESCRIPTION_LENGTH = 200;

export const OIDC_SCOPES: readonly OidcScope[] = [
  OidcScope.OpenId,
  OidcScope.Profile,
  OidcScope.Email,
  OidcScope.Roles,
  OidcScope.Groups,
  OidcScope.OfflineAccess,
];
export const OIDC_MAX_REDIRECT_URIS = 16;
export const OIDC_MAX_CLIENTS = 128;
export const OIDC_MAX_CLIENT_NAME_LENGTH = 128;
export const OIDC_MAX_CLIENT_DESCRIPTION_LENGTH = 500;
export const OIDC_AUTH_CODE_TTL_SECONDS = 60;
export const OIDC_KEY_RETIRE_GRACE_SECONDS = 24 * 60 * 60;
export const OIDC_MAX_AUTHORIZED_TAGS = 64;
export const OIDC_MAX_AUTHORIZED_USERS = 512;

const USER_TAG_VISIBLE_RE = /^[\p{L}\p{M}\p{N}\p{P}\p{S}]+$/u;
const USER_TAG_BLANK_RE = /[\u115f\u1160\u3164\uffa0\u2800]/u;
const EMAIL_SHAPE_RE = /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/;
const OIDC_CLIENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;
const OIDC_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Normalize a user email: trimmed and lowercased; empty or null becomes null. */
export function normalizeUserEmail(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length === 0 ? null : normalized;
}

export function userEmailProblem(email: string): string | null {
  if (email.length < 3 || email.length > MAX_USER_EMAIL_LENGTH) {
    return `Email must be between 3 and ${MAX_USER_EMAIL_LENGTH} characters`;
  }
  if (!EMAIL_SHAPE_RE.test(email) || /[\0\r\n]/.test(email)) {
    return 'Expected a valid email address';
  }
  const at = email.indexOf('@');
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length > 64 || domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) {
    return 'Expected a valid email address';
  }
  return null;
}

/** Optional email field: trimmed, lowercased, blank clears to null. */
export const zOptionalUserEmail = z.string()
  .refine((value) => !/[\0\r\n]/.test(value), 'Email must not contain control characters')
  .transform((value) => {
    const normalized = value.trim().toLowerCase();
    return normalized === '' ? null : normalized;
  })
  .superRefine((value, context) => {
    if (value === null) return;
    const problem = userEmailProblem(value);
    if (problem) context.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  })
  .nullable()
  .optional();

/** Why a trimmed NFC tag name is invalid, or null when accepted. */
export function userTagNameProblem(name: string): string | null {
  if (name.length === 0 || name.length > MAX_USER_TAG_NAME_LENGTH) {
    return `Tag name must be 1-${MAX_USER_TAG_NAME_LENGTH} characters`;
  }
  if (name.includes(',') || !USER_TAG_VISIBLE_RE.test(name) || USER_TAG_BLANK_RE.test(name)) {
    return 'Tag name may only contain visible non-whitespace characters and no commas';
  }
  return null;
}

export const zUserTagName = z.string().trim().transform((value) => value.normalize('NFC'))
  .superRefine((value, context) => {
    const problem = userTagNameProblem(value);
    if (problem) context.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  });

const zOptionalTagDescription = z.string().trim().max(MAX_USER_TAG_DESCRIPTION_LENGTH)
  .transform((value) => (value === '' ? null : value))
  .nullable()
  .optional();

const zUniqueUuidList = (max: number) => z.array(z.string().regex(OIDC_UUID_RE, 'Expected a UUID'))
  .max(max)
  .refine((items) => new Set(items).size === items.length, 'List must not contain duplicate ids');

export const zUserTagIds = zUniqueUuidList(MAX_TAGS_PER_USER);

const zUniqueTagNameList = (max: number) => z.array(zUserTagName)
  .max(max)
  .refine(
    (items) => new Set(items.map((item) => item.toLowerCase())).size === items.length,
    'Tag list must not contain duplicate names',
  );

export const zUserTagNames = zUniqueTagNameList(MAX_TAGS_PER_USER);
export const zOidcAuthorizedTagNames = zUniqueTagNameList(OIDC_MAX_AUTHORIZED_TAGS);

export const zCreateUserTagRequest = z.object({
  name: zUserTagName,
  description: zOptionalTagDescription,
}).strict();

export const zUpdateUserTagRequest = z.object({
  expectedRevision: z.number().int().positive().safe(),
  name: zUserTagName.optional(),
  description: zOptionalTagDescription,
}).strict().refine(
  (value) => value.name !== undefined || value.description !== undefined,
  'At least one mutable tag field is required',
);

export interface UserTagSummaryDto {
  id: string;
  name: string;
}

export interface UserTagDto extends UserTagSummaryDto {
  description: string | null;
  revision: number;
  userCount: number;
  oidcClientCount: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * Validate `oidc.issuer`: empty (disabled) or a canonical HTTPS origin with no
 * path, query, hash, trailing slash or userinfo. Loopback HTTP is accepted for
 * local development and automated tests.
 */
export function oidcIssuerProblem(raw: string): string | null {
  const value = raw.trim();
  if (value === '') return null;
  if (value.endsWith('/')) return 'Issuer URL must not end with a trailing slash';
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return 'Issuer must be a valid URL';
  }
  const loopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname);
  if (parsed.protocol !== 'https:' && !loopbackHttp) {
    return 'Issuer must use https:// (http:// is allowed only for localhost / 127.0.0.1 / [::1])';
  }
  if (parsed.username || parsed.password) return 'Issuer must not include credentials';
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return 'Issuer must be an origin without a path, query string or fragment';
  }
  if (parsed.origin !== value) {
    return `Issuer must be in canonical origin form (${parsed.origin})`;
  }
  return null;
}

/**
 * Validate one OIDC redirect_uri: absolute HTTPS URL (or RFC 8252 loopback HTTP),
 * no fragment, no wildcard, no embedded credentials.
 */
export function oidcRedirectUriProblem(raw: string): string | null {
  const value = raw.trim();
  if (value.length === 0 || value.length > 2_048) {
    return 'Redirect URI must be 1-2048 characters';
  }
  if (/[\0\r\n\s]/.test(value) || value.includes('*')) {
    return 'Redirect URI must not contain whitespace or wildcards';
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return 'Redirect URI must be a valid absolute URL';
  }
  const loopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname);
  if (parsed.protocol !== 'https:' && !loopbackHttp) {
    return 'Redirect URI must use https:// (or loopback http://localhost / 127.0.0.1 / [::1])';
  }
  if (parsed.username || parsed.password) return 'Redirect URI must not contain credentials';
  if (parsed.hash) return 'Redirect URI must not contain a fragment (#...)';
  return null;
}

export const zOidcClientType = z.nativeEnum(OidcClientType);
export const zOidcScope = z.nativeEnum(OidcScope);
export const zOidcClientId = z.string().trim().regex(
  OIDC_CLIENT_ID_RE,
  'clientId must be 3-64 ASCII letters, digits, ., _ or -, starting with a letter or digit',
);

export const zOidcRedirectUri = z.string().trim().superRefine((value, context) => {
  const problem = oidcRedirectUriProblem(value);
  if (problem) context.addIssue({ code: z.ZodIssueCode.custom, message: problem });
});

export const zOidcRedirectUris = z.array(zOidcRedirectUri)
  .min(1, 'At least one redirect URI is required')
  .max(OIDC_MAX_REDIRECT_URIS, `At most ${OIDC_MAX_REDIRECT_URIS} redirect URIs are allowed`)
  .refine((uris) => new Set(uris).size === uris.length, 'Redirect URIs must be unique');

export const zOidcAllowedScopes = z.array(zOidcScope)
  .min(1)
  .max(OIDC_SCOPES.length)
  .refine((scopes) => new Set(scopes).size === scopes.length, 'Allowed scopes must be unique')
  .refine((scopes) => scopes.includes(OidcScope.OpenId), 'Allowed scopes must include openid');

const zOptionalClientDescription = z.string().trim().max(OIDC_MAX_CLIENT_DESCRIPTION_LENGTH)
  .transform((value) => (value === '' ? null : value))
  .nullable()
  .optional();

export const zCreateOidcClientRequest = z.object({
  name: z.string().trim().min(1).max(OIDC_MAX_CLIENT_NAME_LENGTH),
  description: zOptionalClientDescription,
  clientId: zOidcClientId.optional(),
  clientType: zOidcClientType.default(OidcClientType.Confidential),
  redirectUris: zOidcRedirectUris,
  allowedScopes: zOidcAllowedScopes.default([OidcScope.OpenId, OidcScope.Profile, OidcScope.Email]),
  requirePkce: z.boolean().optional(),
  skipConsent: z.boolean().default(false),
  allowAllUsers: z.boolean().default(false),
  enabled: z.boolean().default(true),
  authorizedTagIds: zUniqueUuidList(OIDC_MAX_AUTHORIZED_TAGS).optional(),
  authorizedTags: zOidcAuthorizedTagNames.optional(),
  authorizedUserIds: zUniqueUuidList(OIDC_MAX_AUTHORIZED_USERS).default([]),
}).strict().superRefine((value, context) => {
  if (value.clientType === OidcClientType.Public && value.requirePkce === false) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['requirePkce'],
      message: 'Public clients must require PKCE',
    });
  }
  if (value.authorizedTagIds !== undefined && value.authorizedTags !== undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['authorizedTags'],
      message: 'Specify either authorizedTags or authorizedTagIds, not both',
    });
  }
});

export const zUpdateOidcClientRequest = z.object({
  expectedRevision: z.number().int().positive().safe(),
  name: z.string().trim().min(1).max(OIDC_MAX_CLIENT_NAME_LENGTH).optional(),
  description: zOptionalClientDescription,
  redirectUris: zOidcRedirectUris.optional(),
  allowedScopes: zOidcAllowedScopes.optional(),
  requirePkce: z.boolean().optional(),
  skipConsent: z.boolean().optional(),
  allowAllUsers: z.boolean().optional(),
  enabled: z.boolean().optional(),
  authorizedTagIds: zUniqueUuidList(OIDC_MAX_AUTHORIZED_TAGS).optional(),
  authorizedTags: zOidcAuthorizedTagNames.optional(),
  authorizedUserIds: zUniqueUuidList(OIDC_MAX_AUTHORIZED_USERS).optional(),
}).strict().superRefine((value, context) => {
  if (value.authorizedTagIds !== undefined && value.authorizedTags !== undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['authorizedTags'],
      message: 'Specify either authorizedTags or authorizedTagIds, not both',
    });
  }
  if (
    value.name === undefined
    && value.description === undefined
    && value.redirectUris === undefined
    && value.allowedScopes === undefined
    && value.requirePkce === undefined
    && value.skipConsent === undefined
    && value.allowAllUsers === undefined
    && value.enabled === undefined
    && value.authorizedTagIds === undefined
    && value.authorizedTags === undefined
    && value.authorizedUserIds === undefined
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'At least one mutable OIDC client field is required',
    });
  }
});

export const zRotateOidcClientSecretRequest = z.object({
  expectedRevision: z.number().int().positive().safe(),
}).strict();

export const zOidcAuthorizeParams = z.object({
  client_id: z.string().max(128).default(''),
  redirect_uri: z.string().max(2_048).default(''),
  response_type: z.string().max(64).default(''),
  scope: z.string().max(512).optional(),
  state: z.string().max(2_048).optional(),
  nonce: z.string().max(512).optional(),
  code_challenge: z.string().max(256).optional(),
  code_challenge_method: z.string().max(32).optional(),
  prompt: z.string().max(128).optional(),
  max_age: z.string().max(32).optional(),
}).strict();

export const zOidcAuthorizeDecisionRequest = zOidcAuthorizeParams.extend({
  decision: z.enum(['approve', 'deny']),
}).strict();

export type CreateUserTagRequest = z.infer<typeof zCreateUserTagRequest>;
export type UpdateUserTagRequest = z.infer<typeof zUpdateUserTagRequest>;
export type CreateOidcClientRequest = z.infer<typeof zCreateOidcClientRequest>;
export type UpdateOidcClientRequest = z.infer<typeof zUpdateOidcClientRequest>;
export type RotateOidcClientSecretRequest = z.infer<typeof zRotateOidcClientSecretRequest>;
export type OidcAuthorizeParams = z.infer<typeof zOidcAuthorizeParams>;
export type OidcAuthorizeDecisionRequest = z.infer<typeof zOidcAuthorizeDecisionRequest>;

export interface OidcClientAuthorizedUserDto {
  id: string;
  username: string;
  displayName: string;
  status: UserStatus;
}

export interface OidcClientDto {
  id: string;
  clientId: string;
  name: string;
  description: string | null;
  clientType: OidcClientType;
  clientSecretPrefix: string | null;
  redirectUris: string[];
  allowedScopes: OidcScope[];
  requirePkce: boolean;
  skipConsent: boolean;
  allowAllUsers: boolean;
  enabled: boolean;
  revision: number;
  authorizedTags: UserTagSummaryDto[];
  authorizedUsers: OidcClientAuthorizedUserDto[];
  /** Distinct active users currently admitted via `iam.effective_oidc_client_access`. */
  authorizedUserCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface OidcClientEffectiveUserDto {
  id: string;
  username: string;
  displayName: string;
  email: string | null;
  viaAllUsers: boolean;
  direct: boolean;
  viaTags: UserTagSummaryDto[];
}

export interface CreateOidcClientResponse {
  client: OidcClientDto;
  /** Shown once for confidential clients; null for public clients. */
  clientSecret: string | null;
}

export interface RotateOidcClientSecretResponse {
  client: OidcClientDto;
  /** Shown once; replaces the previous secret immediately. */
  clientSecret: string;
}

export interface OidcSigningKeyDto {
  id: string;
  kid: string;
  alg: string;
  status: 'active' | 'retiring' | 'retired';
  createdAt: string;
  rotatedAt: string | null;
  retiresAt: string | null;
}

export interface OidcProviderStatusDto {
  enabled: boolean;
  issuer: string | null;
  discoveryUrl: string | null;
  jwksUrl: string | null;
  authorizeUrl: string | null;
  tokenUrl: string | null;
  userinfoUrl: string | null;
  revocationUrl: string | null;
  activeKey: OidcSigningKeyDto | null;
  keys: OidcSigningKeyDto[];
}

export type OidcAuthorizePreflightResponse =
  | { kind: 'redirect_error'; redirectTo: string }
  | { kind: 'fatal_error'; error: string; description: string };

export interface OidcAuthorizeClientPreview {
  id: string;
  clientId: string;
  name: string;
  description: string | null;
  redirectOrigin: string;
}

export type OidcAuthorizePrepareResponse =
  | {
    kind: 'consent';
    client: OidcAuthorizeClientPreview;
    scopes: OidcScope[];
    user: {
      id: string;
      username: string;
      displayName: string;
      email: string | null;
      tags: string[];
    };
  }
  | {
    kind: 'auto_approve';
    client: OidcAuthorizeClientPreview;
    scopes: OidcScope[];
  }
  | {
    kind: 'reauth_required';
    client: { id: string; clientId: string; name: string };
  }
  | { kind: 'must_change_password' }
  | {
    kind: 'unauthorized';
    client: { id: string; clientId: string; name: string };
    denyRedirectTo: string;
  }
  | { kind: 'redirect_error'; redirectTo: string }
  | { kind: 'fatal_error'; error: string; description: string };

export interface OidcAuthorizeDecisionResponse {
  redirectTo: string;
}

export interface UserOidcGrantDto {
  clientId: string;
  clientIdentifier: string;
  clientName: string;
  clientDescription: string | null;
  scopes: OidcScope[];
  grantedAt: string;
  updatedAt: string;
}
