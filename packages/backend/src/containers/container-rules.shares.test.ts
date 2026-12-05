import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { Role } from '@nyabase/common';
import { SYSTEM_ACTOR } from '../iam/actor.js';
import { testActor } from '../iam/actor.test-helper.js';
import { composeAuthorizedKeys } from './container-reconcile.store.js';
import { assertCanAccess, type ContainerUse } from './container-rules.js';
import { withManagedKeys } from './container-ssh.js';

const owner = testActor('owner-1');
const sharee = testActor('sharee-1');
const stranger = testActor('stranger-1');
const userAdmin = testActor('user-admin-1', Role.UserAdmin);
const row = { owner_id: owner.userId!, shared_with: [sharee.userId!] };
const USES: ContainerUse[] = ['view', 'enter', 'manage'];

describe('assertCanAccess with shares', () => {
  it('gives the owner every use and the user it is shared with view and enter only', () => {
    for (const use of USES) expect(assertCanAccess(owner, row, 'mine', use)).toBe('owner');
    expect(assertCanAccess(sharee, row, 'mine', 'view')).toBe('shared');
    expect(assertCanAccess(sharee, row, 'mine', 'enter')).toBe('shared');
    // They know it exists, so a change is forbidden rather than not found.
    expect(() => assertCanAccess(sharee, row, 'mine', 'manage')).toThrow(ForbiddenException);
  });

  it('hides it from everyone else, a user admin without scope=all included', () => {
    for (const actor of [stranger, userAdmin]) {
      for (const use of USES) {
        expect(() => assertCanAccess(actor, row, 'mine', use)).toThrow(NotFoundException);
      }
    }
  });

  it('lets a share grant no administrator view: scope=all still needs the role', () => {
    expect(() => assertCanAccess(sharee, row, 'all', 'view')).toThrow(ForbiddenException);
    expect(assertCanAccess(userAdmin, row, 'all', 'manage')).toBe('admin');
    expect(assertCanAccess(SYSTEM_ACTOR, row, 'mine', 'manage')).toBe('system');
  });
});

describe('composeAuthorizedKeys', () => {
  it('puts the owner\'s keys first, then each sharee\'s under a label, each key once', () => {
    expect(composeAuthorizedKeys([
      { sharedWith: null, key: 'ssh-ed25519 AAAA owner@laptop' },
      { sharedWith: null, key: '  ssh-ed25519 BBBB owner@desk  ' },
      { sharedWith: 'bob', key: 'ssh-ed25519 CCCC bob@laptop' },
      { sharedWith: 'bob', key: 'ssh-ed25519 AAAA owner@laptop' },
      { sharedWith: 'carol', key: 'ssh-ed25519 DDDD carol' },
      { sharedWith: 'carol', key: '' },
    ])).toBe([
      'ssh-ed25519 AAAA owner@laptop',
      'ssh-ed25519 BBBB owner@desk',
      '# shared with bob',
      'ssh-ed25519 CCCC bob@laptop',
      '# shared with carol',
      'ssh-ed25519 DDDD carol',
    ].join('\n'));
  });

  it('labels a sharee even when the owner has no key, and is null with no key at all', () => {
    expect(composeAuthorizedKeys([{ sharedWith: 'bob', key: 'ssh-ed25519 CCCC bob' }]))
      .toBe('# shared with bob\nssh-ed25519 CCCC bob');
    expect(composeAuthorizedKeys([])).toBeNull();
    expect(composeAuthorizedKeys(null)).toBeNull();
  });

  it('keeps the label inside the managed block, so removing the share removes it', () => {
    const shared = withManagedKeys('my-own-key\n', composeAuthorizedKeys([
      { sharedWith: null, key: 'ssh-ed25519 AAAA owner' },
      { sharedWith: 'bob', key: 'ssh-ed25519 CCCC bob' },
    ]));
    const unshared = withManagedKeys(shared, composeAuthorizedKeys([
      { sharedWith: null, key: 'ssh-ed25519 AAAA owner' },
    ]));
    expect(unshared).toBe(withManagedKeys('my-own-key\n', 'ssh-ed25519 AAAA owner'));
    expect(unshared).not.toContain('bob');
  });
});
