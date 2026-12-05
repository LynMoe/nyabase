import { JwtService } from '@nestjs/jwt';
import { Role, UserStatus } from '@nyabase/common';
import type { Kysely } from 'kysely';
import { describe, expect, it, vi } from 'vitest';
import { AccessChangeNotifier } from '../iam/access-resolver.service.js';
import type { Actor } from '../iam/actor.js';
import { testActor } from '../iam/actor.test-helper.js';
import { AuthService } from '../iam/auth.service.js';
import { IamAuthRepository } from '../iam/iam-auth.repository.js';
import { SessionRevocationService } from '../iam/session-revocation.service.js';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { MonotonicClock } from '../platform/monotonic-clock.js';
import { withPostgresTestDatabase } from '../platform/persistence-pg/postgres-test-harness.js';
import { PgTransactionManager } from '../platform/persistence-pg/transaction.js';
import { UserSshKeysService } from './user-ssh-keys.service.js';
import { UsersService } from './users.service.js';

const describePg = process.env.NYABASE_TEST_DATABASE_URL ? describe : describe.skip;

const SSH_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAFd/vaXN2I0jY5BiWgFdcK4lc66lU/wUQqmKHUgQzt3';

describePg('credential revocation on password change, reset and account changes', () => {
  it('ends refresh sessions but keeps SSH keys when an admin resets the password', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const context = await setup(database);
      await context.addKey();
      await context.auth.login({ id: context.user.id });

      await context.users.updateUser(context.user.id, { password: 'reset-password-1' }, context.admin.id);

      expect(await context.credentialCounts()).toEqual({ refreshTokens: 0, sshKeys: 1 });
      expect(context.revoked).toEqual([context.user.id]);
    });
  });

  it('ends refresh sessions but keeps SSH keys when the user changes their own password', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const context = await setup(database);
      await context.addKey();
      await context.auth.login({ id: context.user.id });

      await context.users.updateSelf(context.user.id, { password: 'changed-password-1' }, 'user-password-1');

      expect(await context.credentialCounts()).toEqual({ refreshTokens: 0, sshKeys: 1 });
      expect(context.revoked).toEqual([context.user.id]);
    });
  });

  it('records a login only in the administrators\' view of the user', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const context = await setup(database);
      expect((await context.users.listDtos()).find((user) => user.id === context.user.id)?.lastLoginAt).toBeNull();
      await context.auth.login({ id: context.user.id });
      const listed = (await context.users.listDtos()).find((user) => user.id === context.user.id);
      expect(listed?.lastLoginAt).toEqual(expect.any(String));
      const fresh = await context.users.findById(context.user.id);
      expect((await context.users.toDto(fresh, { administrative: true })).lastLoginAt).toBe(listed?.lastLoginAt);
      expect(await context.users.toDto(fresh)).not.toHaveProperty('lastLoginAt');
    });
  });

  it('counts a login and every session refresh as activity, never waiting for the user row', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const context = await setup(database);
      const listed = async () => (await context.users.listDtos()).find((user) => user.id === context.user.id);
      expect((await listed())?.lastActiveAt).toBeNull();
      const { refreshToken } = await context.auth.login({ id: context.user.id });
      const loggedIn = await listed();
      expect(loggedIn?.lastActiveAt).toBe(loggedIn?.lastLoginAt);

      const longAgo = new Date('2026-01-01T00:00:00Z');
      await database.updateTable('iam.users').set({ last_active_at: longAgo }).where('id', '=', context.user.id).execute();
      const refreshed = await context.auth.refreshTokens(refreshToken, 'a'.repeat(64));
      const active = await listed();
      expect(new Date(active?.lastActiveAt ?? 0).getTime()).toBeGreaterThan(longAgo.getTime());
      expect(active?.lastLoginAt).toBe(loggedIn?.lastLoginAt);
      const fresh = await context.users.findById(context.user.id);
      expect((await context.users.toDto(fresh, { administrative: true })).lastActiveAt).toBe(active?.lastActiveAt);
      expect(await context.users.toDto(fresh)).not.toHaveProperty('lastActiveAt');

      // A login or an account change holding the user row: the refresh goes through and skips the sample.
      await database.updateTable('iam.users').set({ last_active_at: longAgo }).where('id', '=', context.user.id).execute();
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let locked!: () => void;
      const lockHeld = new Promise<void>((resolve) => { locked = resolve; });
      const holder = database.transaction().execute(async (transaction) => {
        await transaction.selectFrom('iam.users').select('id').where('id', '=', context.user.id).forUpdate().execute();
        locked();
        await released;
      });
      await lockHeld;
      try {
        await context.auth.refreshTokens(refreshed.refreshToken, 'b'.repeat(64));
      } finally {
        release();
        await holder;
      }
      expect((await listed())?.lastActiveAt).toBe(longAgo.toISOString());
    });
  });

  it('requires a new password after an administrator chose it, until the user changes it', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const context = await setup(database);
      const mustChange = async (id: string) => (await context.auth.findUserById(id))?.mustChangePassword;
      // Created without an acting administrator (the bootstrap path): nothing to replace.
      expect(await mustChange(context.user.id)).toBe(false);

      const bob = await context.users.createUser(
        { username: 'bob', password: 'bob-password-1', displayName: 'Bob' },
        { actorId: context.admin.id },
      );
      expect(bob.mustChangePassword).toBe(true);
      await context.users.updateSelf(bob.id, { password: 'bob-password-2' }, 'bob-password-1');
      expect(await mustChange(bob.id)).toBe(false);

      await context.users.updateUser(bob.id, { displayName: 'Bobby' }, context.admin.id);
      expect(await mustChange(bob.id)).toBe(false);
      await context.users.updateUser(bob.id, { password: 'reset-password-1' }, context.admin.id);
      expect(await mustChange(bob.id)).toBe(true);

      // An administrator resetting their own password chose it themselves.
      await context.users.updateUser(context.admin.id, { password: 'admin-password-2' }, context.admin.id);
      expect(await mustChange(context.admin.id)).toBe(false);
    });
  });

  it('adds an SSH key only after proving the current password', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const context = await setup(database);

      await expect(context.sshKeys.addSshKey(context.userActor, 'k', SSH_KEY, 'wrong-password'))
        .rejects.toMatchObject({ response: { code: 'CURRENT_PASSWORD_INCORRECT' } });
      expect((await context.credentialCounts()).sshKeys).toBe(0);

      await context.addKey();
      expect((await context.credentialCounts()).sshKeys).toBe(1);
    });
  });

  it('signals revocation after commit for disable, role change and deletion, never on rollback', async () => {
    await withPostgresTestDatabase(async ({ database }) => {
      const context = await setup(database);

      await context.users.updateUser(context.user.id, { displayName: 'Renamed' }, context.admin.id);
      expect(context.revoked).toEqual([]);

      await context.users.updateUser(context.user.id, { role: Role.UserAdmin }, context.admin.id);
      expect(context.revoked).toEqual([context.user.id]);
      await context.users.updateUser(context.user.id, { status: UserStatus.Disabled }, context.admin.id);
      expect(context.revoked).toEqual([context.user.id, context.user.id]);

      // The last active administrator cannot be demoted: the transaction rolls back.
      await expect(context.users.updateUser(context.admin.id, { role: Role.User }, context.admin.id))
        .rejects.toBeDefined();
      expect(context.revoked).not.toContain(context.admin.id);

      await context.users.deleteUserPermanently(context.adminActor, context.user.id);
      expect(context.revoked).toEqual([context.user.id, context.user.id, context.user.id]);
    });
  });
});

async function setup(database: Kysely<NyabaseDatabase>) {
  const transactions = new PgTransactionManager(database);
  const audit = { append: async (..._args: unknown[]) => undefined };
  const config = {
    get<T>(key: string): T {
      const values: Record<string, unknown> = {
        'runtime.nodeEnv': 'test',
        'auth.jwtSecret': 'revocation-jwt-secret-revocation-jwt-secret',
        'auth.refreshTokenExpiresDays': 7,
        'auth.sessionMaxLifetimeDays': 30,
        'auth.jwtExpiresIn': '15m',
      };
      return values[key] as T;
    },
  };
  const sessions = new SessionRevocationService();
  const auth = new AuthService(
    new IamAuthRepository(database, transactions),
    new JwtService({ secret: config.get<string>('auth.jwtSecret'), signOptions: { expiresIn: '15m' } }),
    config as never,
    audit as never,
    new MonotonicClock(),
    sessions,
  );
  const revoked: string[] = [];
  sessions.subscribe((userId) => revoked.push(userId));
  const convergence = { reconcileUser: vi.fn().mockResolvedValue(undefined) };
  const sshKeys = new UserSshKeysService(
    database,
    transactions,
    convergence as never,
    { notify: async () => undefined } as never,
    audit as never,
    auth,
  );
  const users = new UsersService(
    database,
    transactions,
    auth,
    { notify: async () => undefined } as never,
    config as never,
    audit as never,
    new AccessChangeNotifier(),
    sessions,
    { reconcileSharedWith: async () => undefined } as never,
  );
  const admin = await users.createUser({
    username: 'root-admin', password: 'admin-password-1', displayName: 'Admin', role: Role.Admin,
  });
  const user = await users.createUser({
    username: 'alice', password: 'user-password-1', displayName: 'Alice',
  });
  const userActor: Actor = { userId: user.id, role: Role.User, authKind: 'jwt', authVersion: 0 };
  return {
    auth,
    users,
    admin,
    user,
    revoked,
    sshKeys,
    userActor,
    adminActor: testActor(admin.id, Role.Admin),
    async addKey(): Promise<void> {
      await sshKeys.addSshKey(userActor, 'laptop', SSH_KEY, 'user-password-1');
    },
    async credentialCounts() {
      const [refreshTokens, sshKeys] = await Promise.all([
        database.selectFrom('iam.refresh_tokens').select('id').where('user_id', '=', user.id).execute(),
        database.selectFrom('iam.ssh_public_keys').select('id').where('user_id', '=', user.id).execute(),
      ]);
      return { refreshTokens: refreshTokens.length, sshKeys: sshKeys.length };
    },
  };
}
