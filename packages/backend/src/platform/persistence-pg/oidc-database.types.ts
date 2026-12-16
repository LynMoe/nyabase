import type { ColumnType, Generated } from 'kysely';

type OidcTimestamp = ColumnType<Date, Date | string, Date | string>;
type OidcGeneratedTimestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type OidcNullableTimestamp = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
type OidcBigInt = ColumnType<string, string | number | bigint, string | number | bigint>;

export interface IamUserTagTable {
  id: string;
  name: string;
  description: string | null;
  revision: OidcBigInt;
  created_at: OidcGeneratedTimestamp;
  updated_at: OidcGeneratedTimestamp;
}

export interface IamUserTagAssignmentTable {
  user_id: string;
  tag_id: string;
  created_at: OidcGeneratedTimestamp;
}

export interface IamOidcSigningKeyTable {
  id: string;
  kid: string;
  alg: string;
  public_jwk: ColumnType<Record<string, unknown>, Record<string, unknown> | string, Record<string, unknown> | string>;
  encrypted_private_key: string;
  status: string;
  created_at: OidcGeneratedTimestamp;
  rotated_at: OidcNullableTimestamp;
  retires_at: OidcNullableTimestamp;
}

export interface IamOidcClientTable {
  id: string;
  client_id: string;
  name: string;
  description: string | null;
  client_type: string;
  client_secret_hash: string | null;
  client_secret_prefix: string | null;
  redirect_uris: string[];
  allowed_scopes: string[];
  require_pkce: Generated<boolean>;
  skip_consent: Generated<boolean>;
  allow_all_users: Generated<boolean>;
  enabled: Generated<boolean>;
  revision: OidcBigInt;
  created_by: string | null;
  created_at: OidcGeneratedTimestamp;
  updated_at: OidcGeneratedTimestamp;
}

export interface IamOidcClientTagGrantTable {
  client_id: string;
  tag_id: string;
  created_at: OidcGeneratedTimestamp;
}

export interface IamOidcClientUserGrantTable {
  client_id: string;
  user_id: string;
  created_at: OidcGeneratedTimestamp;
}

export interface IamEffectiveOidcClientAccessView {
  user_id: string;
  client_id: string;
}

export interface IamOidcConsentTable {
  user_id: string;
  client_id: string;
  scopes: string[];
  created_at: OidcGeneratedTimestamp;
  updated_at: OidcGeneratedTimestamp;
}

export interface IamOidcAuthorizationCodeTable {
  id: string;
  code_hash: string;
  client_id: string;
  user_id: string;
  auth_version: number;
  redirect_uri: string;
  scopes: string[];
  nonce: string | null;
  code_challenge: string | null;
  code_challenge_method: string | null;
  auth_time: OidcTimestamp;
  expires_at: OidcTimestamp;
  consumed_at: OidcNullableTimestamp;
  created_at: OidcGeneratedTimestamp;
}

export interface IamOidcAccessTokenTable {
  id: string;
  grant_id: string;
  token_hash: string;
  client_id: string;
  user_id: string;
  auth_version: number;
  scopes: string[];
  expires_at: OidcTimestamp;
  revoked: Generated<boolean>;
  created_at: OidcGeneratedTimestamp;
}

export interface IamOidcRefreshTokenTable {
  id: string;
  grant_id: string;
  family_id: string;
  token_hash: string;
  client_id: string;
  user_id: string;
  auth_version: number;
  scopes: string[];
  auth_time: OidcTimestamp;
  expires_at: OidcTimestamp;
  consumed_at: OidcNullableTimestamp;
  revoked: Generated<boolean>;
  created_at: OidcGeneratedTimestamp;
}

export interface OidcDatabase {
  'iam.user_tags': IamUserTagTable;
  'iam.user_tag_assignments': IamUserTagAssignmentTable;
  'iam.oidc_signing_keys': IamOidcSigningKeyTable;
  'iam.oidc_clients': IamOidcClientTable;
  'iam.oidc_client_tag_grants': IamOidcClientTagGrantTable;
  'iam.oidc_client_user_grants': IamOidcClientUserGrantTable;
  'iam.effective_oidc_client_access': IamEffectiveOidcClientAccessView;
  'iam.oidc_consents': IamOidcConsentTable;
  'iam.oidc_authorization_codes': IamOidcAuthorizationCodeTable;
  'iam.oidc_access_tokens': IamOidcAccessTokenTable;
  'iam.oidc_refresh_tokens': IamOidcRefreshTokenTable;
}
