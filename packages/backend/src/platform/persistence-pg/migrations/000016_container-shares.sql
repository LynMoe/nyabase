--
-- Container sharing: the owner lets other users of the platform into one of
-- their containers. A user the container is shared with may open its console
-- and log in over SSH with their own platform keys (the SSH proxy routes them
-- to it, and their keys join the owner's in the guest's authorized_keys); the
-- rest of the container is read-only to them. Sharing grants no resources:
-- the container keeps running on the owner's grant.
--
-- One row per (container, user). The owner is never a row (the service refuses
-- it; a container never changes owner). Rows go with the container; a user's
-- rows are removed when the account is deleted (accounts are soft-deleted, so
-- the service does it, the cascade only covers a hard delete).
--

CREATE TABLE control.container_shares (
    container_id uuid NOT NULL REFERENCES control.containers(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES iam.users(id) ON DELETE CASCADE,
    created_by uuid REFERENCES iam.users(id) ON DELETE SET NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT container_shares_pkey PRIMARY KEY (container_id, user_id)
);

-- "Shared with me" lists and the key fan-out when a user's keys change.
CREATE INDEX container_shares_user_idx ON control.container_shares (user_id);
CREATE INDEX container_shares_created_by_idx ON control.container_shares (created_by);
