import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Transaction } from 'kysely';
import { sql } from 'kysely';
import type { Role, UserStatus } from '@nyabase/common';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { PG_DATABASE } from '../platform/persistence-pg/tokens.js';
import { PgTransactionManager } from '../platform/persistence-pg/transaction.js';
import type {
  AuthPersistence,
  AuthTransactionHook,
  AuthUser,
  LiveRefreshSession,
  LoginCredentialSnapshot,
  NewRefreshSession,
  RefreshRotationInput,
  RefreshRotationResult,
  RefreshSessionRef,
} from './auth-persistence.js';

type IamTransaction = Transaction<NyabaseDatabase>;
const REFRESH_SESSION_PURGE_BATCH_SIZE = 128;
/** A locked refresh session with its owner, as the rotation paths read it. */
const SESSION_USER_COLUMNS = [
  'token.id as token_id',
  'token.user_id',
  'token.expires_at',
  'token.created_at as session_started_at',
  'user.id',
  'user.numeric_id',
  'user.username',
  'user.password_hash',
  'user.display_name',
  'user.email',
  'user.status',
  'user.auth_version',
  'user.role',
  'user.must_change_password',
  'user.created_at',
  'user.updated_at',
] as const;

interface UserRow {
  id: string;
  numeric_id: number;
  username: string;
  password_hash: string;
  display_name: string;
  email: string | null;
  status: string;
  auth_version: number;
  role: string;
  must_change_password: boolean;
  created_at: Date;
  updated_at: Date;
}

@Injectable()
export class IamAuthRepository implements AuthPersistence {
  constructor(
    @Inject(PG_DATABASE)
    private readonly database: Kysely<NyabaseDatabase>,
    private readonly transactions: PgTransactionManager,
  ) {}

  async findUserByUsername(username: string): Promise<AuthUser | null> {
    const row = await this.database
      .selectFrom('iam.users')
      .selectAll()
      .where('username', '=', username)
      .executeTakeFirst();
    return row ? this.toUser(row as UserRow) : null;
  }

  async findUserById(id: string): Promise<AuthUser | null> {
    const row = await this.database
      .selectFrom('iam.users')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? this.toUser(row as UserRow) : null;
  }

  async findSessionUser(userId: string, sessionId: string): Promise<AuthUser | null> {
    const row = await this.database
      .selectFrom('iam.users')
      .selectAll()
      .where('id', '=', userId)
      .where(({ exists, selectFrom }) => exists(
        selectFrom('iam.refresh_tokens')
          .select('id')
          .where('id', '=', sessionId)
          .where('user_id', '=', userId)
          .where('revoked', '=', false)
          .where('expires_at', '>', sql<Date>`clock_timestamp()`),
      ))
      .executeTakeFirst();
    return row ? this.toUser(row as UserRow) : null;
  }

  issueRefreshSession(
    userId: string,
    session: NewRefreshSession,
    maximumSessions: number,
    credentialSnapshot?: LoginCredentialSnapshot,
    onIssued?: AuthTransactionHook<AuthUser>,
  ): Promise<AuthUser | null> {
    return this.transactions.run(async (transaction) => {
      const userRow = await transaction
        .selectFrom('iam.users')
        .selectAll()
        .where('id', '=', userId)
        .forUpdate()
        .executeTakeFirst();
      if (!userRow || userRow.status !== 'active') return null;
      if (
        credentialSnapshot
        && (
          userRow.id !== credentialSnapshot.id
          || userRow.password_hash !== credentialSnapshot.passwordHash
          || userRow.auth_version !== credentialSnapshot.authVersion
        )
      ) {
        return null;
      }

      const now = await this.databaseClock(transaction);
      const expiresAt = new Date(now.getTime() + session.expiresInMs);
      await this.purgeExpiredRefreshSessions(transaction, now);
      await this.trimRefreshSessions(
        transaction,
        userId,
        now,
        maximumSessions - 1,
      );
      await transaction
        .insertInto('iam.refresh_tokens')
        .values({
          id: session.id,
          user_id: userId,
          hash: session.hash,
          previous_hash: null,
          previous_request_id_hash: null,
          rotated_at: null,
          expires_at: expiresAt,
          revoked: false,
          created_at: now,
        })
        .executeTakeFirstOrThrow();
      await transaction.updateTable('iam.users')
        .set({ last_login_at: now, last_active_at: now })
        .where('id', '=', userId)
        .execute();
      const user = this.toUser(userRow as UserRow);
      await onIssued?.(transaction, user);
      return user;
    });
  }

  /**
   * One session is one row whose hash rotates in place; `created_at` is the
   * login time and survives every rotation. The newest `retainedAncestors`
   * retired hashes are kept in `iam.refresh_token_ancestors`, so a replayed
   * recent token is recognised and takes the whole session down; an older one
   * is merely invalid. Forgetting a hash younger than `ancestorMinimumAgeMs`
   * is refused instead, so looping refresh can neither grow the table nor
   * push a stolen token's predecessor out of the window to dodge detection.
   */
  rotateRefreshSession(input: RefreshRotationInput): Promise<RefreshRotationResult> {
    return this.transactions.run(async (transaction) => {
      const current = await transaction
        .selectFrom('iam.refresh_tokens as token')
        .innerJoin('iam.users as user', 'user.id', 'token.user_id')
        .select([...SESSION_USER_COLUMNS, 'token.hash as token_hash'])
        .where('token.hash', '=', input.hash)
        .where('token.revoked', '=', false)
        .forUpdate('token')
        .executeTakeFirst();
      if (!current) return this.resolveRetiredRefreshToken(transaction, input);
      if (current.status !== 'active') return { kind: 'invalid' };
      // Sample time only after the candidate row lock has been acquired.
      // A waiter that crosses expiry while blocked must not rotate the row.
      const now = await this.databaseClock(transaction);
      const sessionEnd = current.session_started_at.getTime() + input.absoluteMs;
      if (current.expires_at <= now || sessionEnd <= now.getTime()) {
        await transaction.deleteFrom('iam.refresh_tokens')
          .where('id', '=', current.token_id)
          .execute();
        return { kind: 'invalid' };
      }
      const expiresAt = new Date(Math.min(now.getTime() + input.idleMs, sessionEnd));
      const retryAfterMs = await this.rotationThrottleMs(transaction, current.token_id, now, input);
      if (retryAfterMs > 0) return { kind: 'throttled', retryAfterMs };

      await this.trimRefreshSessions(
        transaction,
        current.user_id,
        now,
        input.maximumSessions - 1,
        current.token_id,
      );
      await this.retireRefreshHash(
        transaction,
        current.token_id,
        input.hash,
        now,
        input.retainedAncestors,
      );
      const updated = await transaction
        .updateTable('iam.refresh_tokens')
        .set({
          hash: input.successorHash(current.token_id),
          previous_hash: input.hash,
          previous_request_id_hash: input.requestIdHash,
          rotated_at: now,
          expires_at: expiresAt,
        })
        .where('id', '=', current.token_id)
        .where('hash', '=', input.hash)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) !== 1) return { kind: 'invalid' };
      await this.recordActivity(transaction, current.user_id, now);
      return {
        kind: 'rotated',
        sessionId: current.token_id,
        user: this.toUser(current),
        expiresInMs: expiresAt.getTime() - now.getTime(),
      };
    });
  }

  /** The current hash or any retained ancestor (the previous hash is always one). */
  deleteRefreshSessionByCurrentOrRetiredHash(
    hash: string,
    onDeleted?: AuthTransactionHook<string>,
  ): Promise<RefreshSessionRef | null> {
    return this.transactions.run(async (transaction) => {
      const selected = await transaction
        .selectFrom('iam.refresh_tokens')
        .select(['id', 'user_id'])
        .where((expression) => expression.or([
          expression('hash', '=', hash),
          expression('id', 'in', expression
            .selectFrom('iam.refresh_token_ancestors')
            .select('session_id')
            .where('hash', '=', hash)),
        ]))
        .forUpdate()
        .executeTakeFirst();
      if (!selected) return null;
      const deleted = await transaction
        .deleteFrom('iam.refresh_tokens')
        .where('id', '=', selected.id)
        .executeTakeFirst();
      if (Number(deleted.numDeletedRows) !== 1) return null;
      await onDeleted?.(transaction, selected.user_id);
      return { userId: selected.user_id, sessionId: selected.id };
    });
  }

  async findLiveRefreshSession(
    userId: string,
    sessionId: string,
  ): Promise<LiveRefreshSession | null> {
    const row = await this.database
      .selectFrom('iam.refresh_tokens')
      .select(['expires_at', 'created_at'])
      .where('id', '=', sessionId)
      .where('user_id', '=', userId)
      .where('revoked', '=', false)
      .where('expires_at', '>', sql<Date>`clock_timestamp()`)
      .executeTakeFirst();
    return row ? { expiresAt: row.expires_at, createdAt: row.created_at } : null;
  }

  /**
   * The presented hash is not current. If a live session retired it:
   *  - immediate predecessor + the same request id: the client lost the
   *    response of that exact rotation; hand back the same successor;
   *  - immediate predecessor + another request id within `reuseGraceMs` of
   *    the rotation: two tabs refreshed concurrently with the shared cookie
   *    (only possible without Web Locks, see the frontend's
   *    `withCrossTabRefreshLock`); refuse the loser, keep the winner's session;
   *  - anything else is reuse of a rotated-out token, i.e. two parties hold
   *    the session: delete it (ancestors cascade) so neither keeps it.
   */
  private async resolveRetiredRefreshToken(
    transaction: IamTransaction,
    input: RefreshRotationInput,
  ): Promise<RefreshRotationResult> {
    const retired = await transaction
      .selectFrom('iam.refresh_token_ancestors as ancestor')
      .innerJoin('iam.refresh_tokens as token', 'token.id', 'ancestor.session_id')
      .innerJoin('iam.users as user', 'user.id', 'token.user_id')
      .select([
        ...SESSION_USER_COLUMNS,
        'token.hash as token_hash',
        'token.previous_hash',
        'token.previous_request_id_hash',
        'token.rotated_at',
      ])
      .where('ancestor.hash', '=', input.hash)
      .where('token.revoked', '=', false)
      .forUpdate('token')
      .executeTakeFirst();
    if (!retired) return { kind: 'invalid' };
    const now = await this.databaseClock(transaction);
    if (retired.previous_hash === input.hash) {
      if (retired.previous_request_id_hash === input.requestIdHash) {
        if (
          retired.status !== 'active'
          || retired.expires_at <= now
          || retired.token_hash !== input.successorHash(retired.token_id)
        ) return { kind: 'invalid' };
        return {
          kind: 'recovered',
          sessionId: retired.token_id,
          user: this.toUser(retired),
          expiresInMs: retired.expires_at.getTime() - now.getTime(),
        };
      }
      if (
        retired.rotated_at
        && now.getTime() - retired.rotated_at.getTime() < input.reuseGraceMs
      ) return { kind: 'superseded' };
    }
    await transaction
      .deleteFrom('iam.refresh_tokens')
      .where('id', '=', retired.token_id)
      .execute();
    const reuse = { userId: retired.user_id, sessionId: retired.token_id };
    await input.onReuse?.(transaction, reuse);
    return { kind: 'reused', ...reuse };
  }

  /**
   * A rotation is the user's latest use of the panel (`last_active_at`): it
   * refreshes on load and whenever its access token has expired. SKIP LOCKED
   * because this transaction already holds a session row, while a login or an
   * account change locks the user row and then deletes sessions: waiting here
   * could deadlock, skipping loses one sample (a login sets it anyway).
   */
  private async recordActivity(transaction: IamTransaction, userId: string, now: Date): Promise<void> {
    await transaction.updateTable('iam.users')
      .set({ last_active_at: now })
      .where('id', 'in', (expression) => expression
        .selectFrom('iam.users')
        .select('id')
        .where('id', '=', userId)
        .forUpdate()
        .skipLocked())
      .execute();
  }

  /**
   * Called under the session row lock, so a session's rotations (and its
   * `retired_at` values) are serialized. The rotation about to happen evicts
   * the `retainedAncestors`-th newest ancestor; refuse while that one is
   * young. Returns how long until it is old enough (0: rotate now).
   */
  private async rotationThrottleMs(
    transaction: IamTransaction,
    sessionId: string,
    now: Date,
    input: RefreshRotationInput,
  ): Promise<number> {
    const evicted = await transaction
      .selectFrom('iam.refresh_token_ancestors')
      .select('retired_at')
      .where('session_id', '=', sessionId)
      .orderBy('retired_at', 'desc')
      .orderBy('hash', 'desc')
      .offset(input.retainedAncestors - 1)
      .limit(1)
      .executeTakeFirst();
    if (!evicted) return 0;
    return Math.max(0, evicted.retired_at.getTime() + input.ancestorMinimumAgeMs - now.getTime());
  }

  /** Record a retired hash and drop all but the session's newest `keepCount`. */
  private async retireRefreshHash(
    transaction: IamTransaction,
    sessionId: string,
    hash: string,
    now: Date,
    keepCount: number,
  ): Promise<void> {
    await transaction
      .insertInto('iam.refresh_token_ancestors')
      .values({ hash, session_id: sessionId, retired_at: now })
      .onConflict((conflict) => conflict.column('hash').doNothing())
      .execute();
    await transaction
      .deleteFrom('iam.refresh_token_ancestors')
      .where('session_id', '=', sessionId)
      .where('hash', 'in', (expression) => expression
        .selectFrom('iam.refresh_token_ancestors')
        .select('hash')
        .where('session_id', '=', sessionId)
        .orderBy('retired_at', 'desc')
        .orderBy('hash', 'desc')
        .offset(keepCount))
      .execute();
  }

  async revokeBrowserSessions(
    transaction: IamTransaction,
    userId: string,
  ): Promise<void> {
    await transaction
      .deleteFrom('iam.refresh_tokens')
      .where('user_id', '=', userId)
      .execute();
  }

  private async purgeExpiredRefreshSessions(
    transaction: IamTransaction,
    now: Date,
  ): Promise<void> {
    // Login is latency-sensitive. Keep opportunistic global cleanup bounded,
    // and skip rows another login already owns instead of serializing unrelated
    // users behind a cleanup batch.
    await sql`
      WITH candidates AS (
        SELECT id
        FROM iam.refresh_tokens
        WHERE expires_at <= ${now}
        ORDER BY expires_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT ${REFRESH_SESSION_PURGE_BATCH_SIZE}
      )
      DELETE FROM iam.refresh_tokens AS token
      USING candidates
      WHERE token.id = candidates.id
    `.execute(transaction);
    await sql`
      WITH candidates AS (
        SELECT id
        FROM iam.refresh_tokens
        WHERE revoked
        ORDER BY id
        FOR UPDATE SKIP LOCKED
        LIMIT ${REFRESH_SESSION_PURGE_BATCH_SIZE}
      )
      DELETE FROM iam.refresh_tokens AS token
      USING candidates
      WHERE token.id = candidates.id
    `.execute(transaction);
  }

  private async databaseClock(transaction: IamTransaction): Promise<Date> {
    const row = await sql<{ now: Date }>`SELECT clock_timestamp() AS now`
      .execute(transaction);
    const now = row.rows[0]?.now;
    if (!(now instanceof Date)) throw new Error('PostgreSQL clock returned an invalid timestamp');
    return now;
  }

  private async trimRefreshSessions(
    transaction: IamTransaction,
    userId: string,
    now: Date,
    keepCount: number,
    preserveSessionId?: string,
  ): Promise<void> {
    let query = transaction
      .selectFrom('iam.refresh_tokens')
      .select('id')
      .where('user_id', '=', userId)
      .where('revoked', '=', false)
      .where('expires_at', '>', now);
    if (preserveSessionId) query = query.where('id', '!=', preserveSessionId);
    const active = await query
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();
    const overflow = active.slice(0, Math.max(0, active.length - keepCount));
    if (overflow.length === 0) return;
    await transaction
      .deleteFrom('iam.refresh_tokens')
      .where('id', 'in', overflow.map((row) => row.id))
      .execute();
  }

  private toUser(row: UserRow): AuthUser {
    return {
      id: row.id,
      numericId: row.numeric_id,
      username: row.username,
      passwordHash: row.password_hash,
      displayName: row.display_name,
      email: row.email,
      status: row.status as UserStatus,
      authVersion: row.auth_version,
      role: row.role as Role,
      mustChangePassword: row.must_change_password,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
