import { sql, type Kysely, type Transaction } from 'kysely';
import type { NyabaseDatabase } from './database.types.js';

/*
 * Who a container is shared with (`control.container_shares`), as read by
 * every module that decides on it: container access, consoles, key sync,
 * usage and the container maintenance view. Writes stay in
 * `container-shares/`.
 */

type Executor = Kysely<NyabaseDatabase> | Transaction<NyabaseDatabase>;

/**
 * `shared_with` of the `control.containers` row being selected (unaliased),
 * ordered so rows compare equal: what `assertCanAccess` decides on.
 */
export const SHARED_WITH = sql<string[]>`ARRAY(
  SELECT share.user_id::text FROM control.container_shares AS share
  WHERE share.container_id = control.containers.id
  ORDER BY share.user_id
)`.as('shared_with');

/** The ids of the containers shared with a user, as a subquery. */
export function containersSharedWith(executor: Executor, userId: string) {
  return executor.selectFrom('control.container_shares')
    .select('container_id')
    .where('user_id', '=', userId);
}

/** Whether a container is shared with a user now. */
export async function isSharedWith(executor: Executor, containerId: string, userId: string): Promise<boolean> {
  const share = await executor.selectFrom('control.container_shares')
    .select('user_id')
    .where('container_id', '=', containerId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  return share !== undefined;
}
