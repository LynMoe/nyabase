-- Allow an OIDC client to explicitly admit every active platform user.
-- Still deny-by-default: allow_all_users defaults to false.

ALTER TABLE iam.oidc_clients
    ADD COLUMN allow_all_users boolean DEFAULT false NOT NULL;

CREATE OR REPLACE VIEW iam.effective_oidc_client_access AS
SELECT
    u.id AS user_id,
    c.id AS client_id
FROM iam.users AS u
JOIN iam.oidc_clients AS c
  ON c.enabled = true
WHERE u.status = 'active'
  AND (
    c.allow_all_users = true
    OR EXISTS (
        SELECT 1
        FROM iam.oidc_client_user_grants AS ug
        WHERE ug.client_id = c.id
          AND ug.user_id = u.id
    )
    OR EXISTS (
        SELECT 1
        FROM iam.oidc_client_tag_grants AS tg
        JOIN iam.user_tag_assignments AS uta
          ON uta.tag_id = tg.tag_id
        WHERE tg.client_id = c.id
          AND uta.user_id = u.id
    )
  );
