import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Transaction } from 'kysely';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { PG_DATABASE } from '../platform/persistence-pg/tokens.js';

type Executor = Kysely<NyabaseDatabase> | Transaction<NyabaseDatabase>;

export interface ContainerShareRow {
  user_id: string;
  username: string;
  display_name: string;
  created_by: string | null;
  created_at: Date;
}

/** `control.container_shares`: who a container is shared with. */
@Injectable()
export class ContainerSharesRepository {
  constructor(@Inject(PG_DATABASE) private readonly database: Kysely<NyabaseDatabase>) {}

  /** In the order they were shared. */
  list(containerId: string, executor: Executor = this.database): Promise<ContainerShareRow[]> {
    return executor.selectFrom('control.container_shares as share')
      .innerJoin('iam.users as user', 'user.id', 'share.user_id')
      .select([
        'share.user_id',
        'user.username',
        'user.display_name',
        'share.created_by',
        'share.created_at',
      ])
      .where('share.container_id', '=', containerId)
      .orderBy('share.created_at')
      .orderBy('share.user_id')
      .execute();
  }

  /**
   * The user to share with, share-locked: an account deletion (which drops the
   * user's shares) waits for this transaction, or this one sees it deleted.
   */
  lockUser(userId: string, transaction: Transaction<NyabaseDatabase>) {
    return transaction.selectFrom('iam.users')
      .select(['id', 'username', 'display_name', 'status'])
      .where('id', '=', userId)
      .forShare()
      .executeTakeFirst();
  }

  insert(
    input: { containerId: string; userId: string; createdBy: string | null },
    transaction: Transaction<NyabaseDatabase>,
  ) {
    return transaction.insertInto('control.container_shares')
      .values({ container_id: input.containerId, user_id: input.userId, created_by: input.createdBy })
      .returning(['created_by', 'created_at'])
      .executeTakeFirstOrThrow();
  }

  /** True when there was a share to remove. */
  async delete(containerId: string, userId: string, transaction: Transaction<NyabaseDatabase>): Promise<boolean> {
    const removed = await transaction.deleteFrom('control.container_shares')
      .where('container_id', '=', containerId)
      .where('user_id', '=', userId)
      .returning('user_id')
      .executeTakeFirst();
    return removed !== undefined;
  }
}
