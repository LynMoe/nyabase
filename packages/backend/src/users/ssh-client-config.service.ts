import { Inject, Injectable } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { formatSshKnownHosts, UserStatus, type SshClientConfigDto } from '@nyabase/common';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { PG_DATABASE } from '../platform/persistence-pg/tokens.js';
import { SshHostCaService } from '../ssh-host-ca/ssh-host-ca.service.js';
import { SshIdentityService } from '../ssh/ssh-identity.service.js';
import { SshProxyLinesService } from '../ssh/ssh-proxy-lines.service.js';
import { SshProxySnapshotService } from '../ssh/ssh-proxy-snapshot.service.js';

/**
 * The proxy's lines and the known_hosts lines that reach all of a user's
 * containers by name, and those shared with them (as `<name>.<owner>`):
 * their hosts present certificates from their owners' authorities.
 */
@Injectable()
export class SshClientConfigService {
  constructor(
    @Inject(PG_DATABASE) private readonly database: Kysely<NyabaseDatabase>,
    private readonly hostCa: SshHostCaService,
    private readonly identities: SshIdentityService,
    private readonly lines: SshProxyLinesService,
    private readonly snapshots: SshProxySnapshotService,
  ) {}

  async forUser(user: { id: string }): Promise<SshClientConfigDto> {
    const hostSuffix = this.snapshots.hostSuffix();
    const [lines, hostCertificateAuthority, { publicKey }, sharingOwners] = await Promise.all([
      this.lines.list(),
      this.hostCa.publicKey(user.id),
      this.identities.getProxyHostKeySummary(),
      this.sharingOwners(user.id),
    ]);
    return {
      hostSuffix,
      lines,
      proxyHostKey: publicKey,
      hostCertificateAuthority,
      knownHosts: lines.length === 0
        ? null
        : formatSshKnownHosts({ endpoints: lines, hostSuffix, proxyHostKey: publicKey, hostCertificateAuthority, sharingOwners }),
    };
  }

  /** The active owners of containers shared with the user, with their host authorities. */
  private async sharingOwners(userId: string) {
    const owners = await this.database.selectFrom('control.container_shares as share')
      .innerJoin('control.containers as container', 'container.id', 'share.container_id')
      .innerJoin('iam.users as owner', 'owner.id', 'container.owner_id')
      .select(['owner.id', 'owner.username'])
      .distinct()
      .where('share.user_id', '=', userId)
      .where('owner.status', '=', UserStatus.Active)
      .where('container.lifecycle_phase', '<>', 'deleting')
      .orderBy('owner.username')
      .execute();
    return Promise.all(owners.map(async (owner) => ({
      username: owner.username,
      hostCertificateAuthority: await this.hostCa.publicKey(owner.id),
    })));
  }
}
