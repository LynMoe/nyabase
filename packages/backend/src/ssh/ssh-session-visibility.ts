import { sql, type RawBuilder } from 'kysely';
import type { SshSessionRouteDto } from '@nyabase/common';

/**
 * Who sees which SSH connection history (`scope=mine`). Your own connections
 * are yours whole. Someone else's connection (a user one of your containers
 * is shared with) is yours as far as it touched containers you own: who made
 * it, from where, with which key, when and how it ended, and of its channels,
 * byte counts and targets only those to your containers. Its refused requests,
 * its traffic to other containers and a login naming one stay theirs.
 */

/** The containers `ownerId` owns, as a SQL set for `IN`. */
export function ownedBy(ownerId: string): RawBuilder<unknown> {
  return sql`(SELECT owned.id FROM control.containers AS owned WHERE owned.owner_id = ${ownerId})`;
}

/**
 * Distinct containers the connection (alias `c`) opened channels to, oldest
 * first; only those `ownerId` owns when given.
 */
export function connectionTargets(ownerId: string | null): RawBuilder<SshSessionRouteDto[]> {
  return sql<SshSessionRouteDto[]>`(
    SELECT jsonb_agg(jsonb_build_object(
      'serverId', t.server_id, 'serverSlug', t.server_slug,
      'containerId', t.container_id, 'containerName', t.container_name
    ) ORDER BY t.channel_seq)
    FROM (
      SELECT DISTINCT ON (ch.container_id)
        ch.container_id, ch.container_name, ch.server_id, ch.server_slug, ch.channel_seq
      FROM interaction.ssh_proxy_channels ch
      WHERE ch.proxy_instance = c.proxy_instance
        AND ch.connection_seq = c.connection_seq
        AND ch.result = 'opened'
        AND ch.container_id IS NOT NULL
        ${ownerId === null ? sql`` : sql`AND ch.container_id IN ${ownedBy(ownerId)}`}
      ORDER BY ch.container_id, ch.channel_seq
    ) t
  )`;
}

/** What someone else's connection did to the viewer's containers (`foreign_usage`). */
export interface ForeignUsage {
  bytesFromClient: number;
  bytesToClient: number;
  opened: number;
  rejected: number;
}

/**
 * The select list for connections (alias `c`, users `u`) as `viewer` sees
 * them; null for the whole rows (`scope=all`). For a connection that is not
 * the viewer's it adds `foreign_usage` (its channels to the viewer's
 * containers), `pinned_owned` (whether its pinned container is one) and
 * `touches_viewer` (whether it reached or pinned one at all); `projectForeign`
 * applies them.
 */
export function connectionColumns(viewer: string | null): RawBuilder<unknown> {
  if (viewer === null) return sql`c.*, u.display_name, ${connectionTargets(null)} AS targets`;
  const owned = ownedBy(viewer);
  return sql`c.*, u.display_name,
    CASE WHEN c.user_id = ${viewer} THEN ${connectionTargets(null)} ELSE ${connectionTargets(viewer)} END AS targets,
    CASE WHEN c.user_id = ${viewer} THEN NULL ELSE (
      SELECT jsonb_build_object(
        'bytesFromClient', coalesce(sum(ch.bytes_from_client), 0),
        'bytesToClient', coalesce(sum(ch.bytes_to_client), 0),
        'opened', count(*) FILTER (WHERE ch.result = 'opened'),
        'rejected', count(*) FILTER (WHERE ch.result <> 'opened'))
      FROM interaction.ssh_proxy_channels ch
      WHERE ch.proxy_instance = c.proxy_instance
        AND ch.connection_seq = c.connection_seq
        AND ch.container_id IN ${owned}
    ) END AS foreign_usage,
    coalesce(c.pinned_container_id IN ${owned}, false) AS pinned_owned,
    (coalesce(c.pinned_container_id IN ${owned}, false) OR EXISTS (
      SELECT 1 FROM interaction.ssh_proxy_channels ch
      WHERE ch.proxy_instance = c.proxy_instance
        AND ch.connection_seq = c.connection_seq
        AND ch.container_id IN ${owned}
    )) AS touches_viewer`;
}

export interface ProjectableConnection {
  username: string;
  login: string;
  pinned_server_id: string | null;
  pinned_server_slug: string | null;
  pinned_container_id: string | null;
  pinned_container_name: string | null;
  bytes_from_client: string;
  bytes_to_client: string;
  channels_opened: string;
  channels_rejected: string;
  rejected_requests: Record<string, number>;
  foreign_usage?: ForeignUsage | null;
  pinned_owned?: boolean;
}

/** Someone else's connection reduced to what it did to the viewer's containers; the viewer's own as it is. */
export function projectForeign<T extends ProjectableConnection>(row: T): T {
  const usage = row.foreign_usage;
  if (!usage) return row;
  const pinned = row.pinned_owned === true;
  return {
    ...row,
    // A jump-format login names the container it pins (`user.server.name`).
    login: pinned ? row.login : row.username,
    pinned_server_id: pinned ? row.pinned_server_id : null,
    pinned_server_slug: pinned ? row.pinned_server_slug : null,
    pinned_container_id: pinned ? row.pinned_container_id : null,
    pinned_container_name: pinned ? row.pinned_container_name : null,
    bytes_from_client: String(usage.bytesFromClient),
    bytes_to_client: String(usage.bytesToClient),
    channels_opened: String(usage.opened),
    channels_rejected: String(usage.rejected),
    rejected_requests: {},
  };
}
