import { ConflictException, ForbiddenException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FailureCode, OidcClientType, OidcScope, Role, UserStatus } from '@nyabase/common';
import { withPostgresTestDatabase } from '../platform/persistence-pg/postgres-test-harness.js';
import { testActor } from '../iam/actor.test-helper.js';
import { UserTagsService } from './user-tags.service.js';
import { userRow, usersPgFixture } from './users.pg-test-helper.js';

const describePg = process.env.NYABASE_TEST_DATABASE_URL ? describe : describe.skip;

describePg('user email and user tags (PostgreSQL)', () => {
  it('normalizes user email, enforces uniqueness among non-deleted users, and releases on delete', async () => {
    await withPostgresTestDatabase(async (db) => {
      const fx = await usersPgFixture(db, { actorRole: Role.Admin, seedTarget: false });
      const created = await fx.users.createUser({
        username: 'alice',
        password: 'password-123',
        displayName: 'Alice',
        email: '  Alice@Example.ORG ',
      }, { actorId: fx.actorId });
      expect(created.email).toBe('alice@example.org');

      await expect(fx.users.createUser({
        username: 'bob',
        password: 'password-123',
        displayName: 'Bob',
        email: 'ALICE@example.org',
      }, { actorId: fx.actorId })).rejects.toMatchObject({
        response: { code: FailureCode.UserEmailConflict },
      });

      await fx.users.deleteUserPermanently(testActor(fx.actorId, Role.Admin), created.id);
      const reused = await fx.users.createUser({
        username: 'alice2',
        password: 'password-123',
        displayName: 'Alice 2',
        email: 'alice@example.org',
      }, { actorId: fx.actorId });
      expect(reused.email).toBe('alice@example.org');
    });
  });

  it('manages tags with revision CAS, batch-loads user tags, and blocks deleting tags in OIDC use', async () => {
    await withPostgresTestDatabase(async (db) => {
      const fx = await usersPgFixture(db, { actorRole: Role.UserAdmin });
      const tags = new UserTagsService(db.database, fx.transactions, fx.audit as never);
      const actor = testActor(fx.actorId, Role.UserAdmin);

      const ml = await tags.create(actor, { name: 'ml-team', description: 'ML researchers' });
      const ops = await tags.create(actor, { name: '视觉组' });
      await expect(tags.create(actor, { name: 'ML-TEAM' })).rejects.toBeInstanceOf(ConflictException);

      const renamed = await tags.update(actor, ml.id, {
        expectedRevision: ml.revision,
        name: 'ai-team',
      });
      expect(renamed.name).toBe('ai-team');
      expect(renamed.revision).toBe(2);
      await expect(tags.update(actor, ml.id, {
        expectedRevision: 1,
        name: 'stale',
      })).rejects.toMatchObject({ response: { code: FailureCode.RevisionConflict } });

      await fx.users.updateUser(fx.userId, { tagIds: [ml.id, ops.id] }, fx.actorId);
      const list = await fx.users.listDtos();
      const targetDto = list.find((item) => item.id === fx.userId);
      expect(targetDto?.tags?.map((item) => item.name)).toEqual(['ai-team', '视觉组']);

      // Attach `ai-team` to an OIDC client grant -> deleting the tag must fail with USER_TAG_IN_USE.
      const clientId = randomUUID();
      await db.database.insertInto('iam.oidc_clients').values({
        id: clientId,
        client_id: 'nyac_test_client',
        name: 'Grafana',
        description: null,
        client_type: OidcClientType.Public,
        client_secret_hash: null,
        client_secret_prefix: null,
        redirect_uris: ['https://grafana.example.org/cb'],
        allowed_scopes: [OidcScope.OpenId],
        require_pkce: true,
        skip_consent: false,
        enabled: true,
        revision: 1,
        created_by: null,
      }).execute();
      await db.database.insertInto('iam.oidc_client_tag_grants').values({
        client_id: clientId,
        tag_id: ml.id,
      }).execute();

      const listedTags = await tags.list();
      const aiSummary = listedTags.find((item) => item.id === ml.id);
      expect(aiSummary).toMatchObject({ userCount: 1, oidcClientCount: 1 });

      await expect(tags.delete(actor, ml.id)).rejects.toMatchObject({
        response: { code: FailureCode.UserTagInUse },
      });

      // Unused tag deletes cleanly and cascades from user assignments.
      await tags.delete(actor, ops.id);
      const afterDelete = await fx.users.toDto(await fx.users.findById(fx.userId), { administrative: true });
      expect(afterDelete.tags?.map((item) => item.id)).toEqual([ml.id]);

      // user_admin cannot assign tags to an admin account.
      const adminId = randomUUID();
      await db.database.insertInto('iam.users')
        .values(userRow(adminId, 1099, 'super', UserStatus.Active, Role.Admin))
        .execute();
      await expect(fx.users.updateUser(adminId, { tagIds: [ml.id] }, fx.actorId))
        .rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  it('auto-creates tags from names on user create/update and prunes them when unused', async () => {
    await withPostgresTestDatabase(async (db) => {
      const fx = await usersPgFixture(db, { actorRole: Role.UserAdmin });
      const tags = new UserTagsService(db.database, fx.transactions, fx.audit as never);

      // Assign brand-new tags by name directly without pre-creating tag instances.
      await fx.users.updateUser(fx.userId, { tags: ['视觉组', 'ML-Team'] }, fx.actorId);
      const afterAssign = await fx.users.toDto(await fx.users.findById(fx.userId), { administrative: true });
      expect(afterAssign.tags?.map((t) => t.name)).toEqual(['ML-Team', '视觉组']);

      // Creating another user with case-variant reuses the existing tag row.
      const second = await fx.users.createUser({
        username: 'bob2',
        password: 'password-123',
        displayName: 'Bob Two',
        tags: ['ml-team'],
      }, { actorId: fx.actorId });
      const listed = await tags.list();
      expect(listed.map((t) => ({ name: t.name, users: t.userCount }))).toEqual([
        { name: 'ML-Team', users: 2 },
        { name: '视觉组', users: 1 },
      ]);

      // Removing `视觉组` from the only user holding it automatically prunes it,
      // while `ML-Team` stays because `bob2` still holds it.
      await fx.users.updateUser(fx.userId, { tags: [] }, fx.actorId);
      expect((await tags.list()).map((t) => t.name)).toEqual(['ML-Team']);

      // Permanently deleting the last user holding `ML-Team` prunes `ML-Team` too.
      await fx.users.deleteUserPermanently(testActor(fx.actorId, Role.UserAdmin), second.id);
      expect(await tags.list()).toEqual([]);
    });
  });
});
