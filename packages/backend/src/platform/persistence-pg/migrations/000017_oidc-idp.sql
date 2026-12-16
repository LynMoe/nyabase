--
-- User email, user tags, and OpenID Connect Identity Provider (OIDC IdP).
--
-- * `iam.users.email` is optional, normalized to lowercase, and unique across
--   non-deleted accounts so downstream OIDC RPs can rely on it safely.
-- * `iam.user_tags` and `iam.user_tag_assignments` attach admin-managed tags to
--   users. Deleting a tag still referenced by an OIDC client grant is refused.
-- * `iam.oidc_clients` are deny-by-default: a user may authenticate to a client
--   only when covered by `iam.effective_oidc_client_access` (direct user grant
--   or any matching tag grant, while both user and client are active/enabled).
-- * Every foreign key is UUID-to-UUID; external client identifiers live in
--   `iam.oidc_clients.client_id` (unique text).
--

-- User email ------------------------------------------------------------------

ALTER TABLE iam.users ADD COLUMN email text;

ALTER TABLE iam.users
    ADD CONSTRAINT users_email_check CHECK (
        email IS NULL OR (
            email = lower(btrim(email))
            AND length(email) BETWEEN 3 AND 254
            AND email ~ '^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$'
        )
    );

CREATE UNIQUE INDEX users_email_active_key
    ON iam.users (email)
    WHERE email IS NOT NULL AND status <> 'deleted';

COMMENT ON COLUMN iam.users.email IS
  'Administrator-managed email address, lowercase and unique among non-deleted users';

-- User tags -------------------------------------------------------------------

CREATE TABLE iam.user_tags (
    id uuid NOT NULL,
    name text NOT NULL,
    description text,
    revision bigint DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT user_tags_pkey PRIMARY KEY (id),
    CONSTRAINT user_tags_name_check CHECK (
        length(btrim(name)) BETWEEN 1 AND 64
        AND name = btrim(name)
        AND name !~ '[\s,]'
    ),
    CONSTRAINT user_tags_description_check CHECK (
        description IS NULL OR length(description) <= 200
    ),
    CONSTRAINT user_tags_revision_check CHECK (revision >= 1)
);

CREATE UNIQUE INDEX user_tags_name_key ON iam.user_tags (lower(btrim(name)));

CREATE TABLE iam.user_tag_assignments (
    user_id uuid NOT NULL REFERENCES iam.users(id) ON DELETE CASCADE,
    tag_id uuid NOT NULL REFERENCES iam.user_tags(id) ON DELETE CASCADE,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT user_tag_assignments_pkey PRIMARY KEY (user_id, tag_id)
);

CREATE INDEX user_tag_assignments_tag_idx ON iam.user_tag_assignments (tag_id);

-- OIDC signing keys -----------------------------------------------------------

CREATE TABLE iam.oidc_signing_keys (
    id uuid NOT NULL,
    kid text NOT NULL,
    alg text NOT NULL,
    public_jwk jsonb NOT NULL,
    encrypted_private_key text NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    rotated_at timestamp with time zone,
    retires_at timestamp with time zone,
    CONSTRAINT oidc_signing_keys_pkey PRIMARY KEY (id),
    CONSTRAINT oidc_signing_keys_kid_key UNIQUE (kid),
    CONSTRAINT oidc_signing_keys_alg_check CHECK (alg IN ('RS256')),
    CONSTRAINT oidc_signing_keys_jwk_check CHECK (jsonb_typeof(public_jwk) = 'object'),
    CONSTRAINT oidc_signing_keys_status_check CHECK (status IN ('active', 'retiring', 'retired')),
    CONSTRAINT oidc_signing_keys_retire_shape_check CHECK (
        (status = 'active' AND rotated_at IS NULL AND retires_at IS NULL)
        OR (status IN ('retiring', 'retired') AND rotated_at IS NOT NULL AND retires_at IS NOT NULL)
    )
);

CREATE UNIQUE INDEX oidc_signing_keys_single_active
    ON iam.oidc_signing_keys ((true))
    WHERE status = 'active';

-- OIDC clients & access grants ------------------------------------------------

CREATE TABLE iam.oidc_clients (
    id uuid NOT NULL,
    client_id text NOT NULL,
    name text NOT NULL,
    description text,
    client_type text NOT NULL,
    client_secret_hash character(64),
    client_secret_prefix text,
    redirect_uris text[] NOT NULL,
    allowed_scopes text[] NOT NULL,
    require_pkce boolean DEFAULT false NOT NULL,
    skip_consent boolean DEFAULT false NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    revision bigint DEFAULT 1 NOT NULL,
    created_by uuid REFERENCES iam.users(id) ON DELETE SET NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT oidc_clients_pkey PRIMARY KEY (id),
    CONSTRAINT oidc_clients_client_id_key UNIQUE (client_id),
    CONSTRAINT oidc_clients_client_id_check CHECK (client_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$'),
    CONSTRAINT oidc_clients_name_check CHECK (length(btrim(name)) BETWEEN 1 AND 128),
    CONSTRAINT oidc_clients_description_check CHECK (description IS NULL OR length(description) <= 500),
    CONSTRAINT oidc_clients_type_check CHECK (client_type IN ('confidential', 'public')),
    CONSTRAINT oidc_clients_secret_shape_check CHECK (
        (client_type = 'confidential'
            AND client_secret_hash ~ '^[0-9a-f]{64}$'
            AND client_secret_prefix IS NOT NULL)
        OR (client_type = 'public'
            AND client_secret_hash IS NULL
            AND client_secret_prefix IS NULL)
    ),
    CONSTRAINT oidc_clients_pkce_public_check CHECK (client_type <> 'public' OR require_pkce = true),
    CONSTRAINT oidc_clients_redirect_uris_check CHECK (cardinality(redirect_uris) BETWEEN 1 AND 16),
    CONSTRAINT oidc_clients_allowed_scopes_check CHECK (
        cardinality(allowed_scopes) >= 1
        AND 'openid' = ANY (allowed_scopes)
    ),
    CONSTRAINT oidc_clients_revision_check CHECK (revision >= 1)
);

CREATE UNIQUE INDEX oidc_clients_name_key ON iam.oidc_clients (lower(btrim(name)));
CREATE INDEX oidc_clients_created_by_idx ON iam.oidc_clients (created_by);

CREATE TABLE iam.oidc_client_tag_grants (
    client_id uuid NOT NULL REFERENCES iam.oidc_clients(id) ON DELETE CASCADE,
    tag_id uuid NOT NULL REFERENCES iam.user_tags(id) ON DELETE RESTRICT,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT oidc_client_tag_grants_pkey PRIMARY KEY (client_id, tag_id)
);

CREATE INDEX oidc_client_tag_grants_tag_idx ON iam.oidc_client_tag_grants (tag_id);

CREATE TABLE iam.oidc_client_user_grants (
    client_id uuid NOT NULL REFERENCES iam.oidc_clients(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES iam.users(id) ON DELETE CASCADE,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT oidc_client_user_grants_pkey PRIMARY KEY (client_id, user_id)
);

CREATE INDEX oidc_client_user_grants_user_idx ON iam.oidc_client_user_grants (user_id);

-- Authoritative effective OIDC client access view (deny-by-default).
CREATE VIEW iam.effective_oidc_client_access AS
SELECT DISTINCT
    u.id AS user_id,
    c.id AS client_id
FROM iam.users AS u
JOIN iam.oidc_clients AS c
  ON u.status = 'active'
 AND c.enabled = true
WHERE EXISTS (
    SELECT 1
    FROM iam.oidc_client_user_grants AS ug
    WHERE ug.client_id = c.id
      AND ug.user_id = u.id
) OR EXISTS (
    SELECT 1
    FROM iam.oidc_client_tag_grants AS tg
    JOIN iam.user_tag_assignments AS uta
      ON uta.tag_id = tg.tag_id
    WHERE tg.client_id = c.id
      AND uta.user_id = u.id
);

-- OIDC runtime grants, codes and tokens ---------------------------------------

CREATE TABLE iam.oidc_consents (
    user_id uuid NOT NULL REFERENCES iam.users(id) ON DELETE CASCADE,
    client_id uuid NOT NULL REFERENCES iam.oidc_clients(id) ON DELETE CASCADE,
    scopes text[] NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT oidc_consents_pkey PRIMARY KEY (user_id, client_id),
    CONSTRAINT oidc_consents_scopes_check CHECK (
        cardinality(scopes) >= 1
        AND 'openid' = ANY (scopes)
    )
);

CREATE INDEX oidc_consents_client_idx ON iam.oidc_consents (client_id);

CREATE TABLE iam.oidc_authorization_codes (
    id uuid NOT NULL,
    code_hash character(64) NOT NULL,
    client_id uuid NOT NULL REFERENCES iam.oidc_clients(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES iam.users(id) ON DELETE CASCADE,
    auth_version integer NOT NULL,
    redirect_uri text NOT NULL,
    scopes text[] NOT NULL,
    nonce text,
    code_challenge text,
    code_challenge_method text,
    auth_time timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT oidc_authorization_codes_pkey PRIMARY KEY (id),
    CONSTRAINT oidc_authorization_codes_hash_key UNIQUE (code_hash),
    CONSTRAINT oidc_authorization_codes_hash_check CHECK (code_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT oidc_authorization_codes_auth_version_check CHECK (auth_version >= 0),
    CONSTRAINT oidc_authorization_codes_pkce_check CHECK (
        (code_challenge IS NULL AND code_challenge_method IS NULL)
        OR (code_challenge IS NOT NULL AND code_challenge_method = 'S256')
    )
);

CREATE INDEX oidc_authorization_codes_expires_idx ON iam.oidc_authorization_codes (expires_at);
CREATE INDEX oidc_authorization_codes_user_idx ON iam.oidc_authorization_codes (user_id);
CREATE INDEX oidc_authorization_codes_client_idx ON iam.oidc_authorization_codes (client_id);

CREATE TABLE iam.oidc_access_tokens (
    id uuid NOT NULL,
    grant_id uuid NOT NULL,
    token_hash character(64) NOT NULL,
    client_id uuid NOT NULL REFERENCES iam.oidc_clients(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES iam.users(id) ON DELETE CASCADE,
    auth_version integer NOT NULL,
    scopes text[] NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT oidc_access_tokens_pkey PRIMARY KEY (id),
    CONSTRAINT oidc_access_tokens_hash_key UNIQUE (token_hash),
    CONSTRAINT oidc_access_tokens_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT oidc_access_tokens_auth_version_check CHECK (auth_version >= 0)
);

CREATE INDEX oidc_access_tokens_grant_idx ON iam.oidc_access_tokens (grant_id);
CREATE INDEX oidc_access_tokens_user_idx ON iam.oidc_access_tokens (user_id);
CREATE INDEX oidc_access_tokens_client_idx ON iam.oidc_access_tokens (client_id);
CREATE INDEX oidc_access_tokens_expires_idx ON iam.oidc_access_tokens (expires_at);

CREATE TABLE iam.oidc_refresh_tokens (
    id uuid NOT NULL,
    grant_id uuid NOT NULL,
    family_id uuid NOT NULL,
    token_hash character(64) NOT NULL,
    client_id uuid NOT NULL REFERENCES iam.oidc_clients(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES iam.users(id) ON DELETE CASCADE,
    auth_version integer NOT NULL,
    scopes text[] NOT NULL,
    auth_time timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    revoked boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT oidc_refresh_tokens_pkey PRIMARY KEY (id),
    CONSTRAINT oidc_refresh_tokens_hash_key UNIQUE (token_hash),
    CONSTRAINT oidc_refresh_tokens_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT oidc_refresh_tokens_auth_version_check CHECK (auth_version >= 0)
);

CREATE INDEX oidc_refresh_tokens_family_idx ON iam.oidc_refresh_tokens (family_id);
CREATE INDEX oidc_refresh_tokens_grant_idx ON iam.oidc_refresh_tokens (grant_id);
CREATE INDEX oidc_refresh_tokens_user_idx ON iam.oidc_refresh_tokens (user_id);
CREATE INDEX oidc_refresh_tokens_client_idx ON iam.oidc_refresh_tokens (client_id);
CREATE INDEX oidc_refresh_tokens_expires_idx ON iam.oidc_refresh_tokens (expires_at);
