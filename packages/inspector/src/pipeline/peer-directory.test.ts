import { ContainerStatus, Role, UserStatus, type InspectionInventory } from '@nyabase/common';
import { describe, expect, it } from 'vitest';
import { DEFAULT_INTERNAL_NETWORKS, createPeerDirectory, ipv4Of, parseCidr, peerDirectoryData } from './peer-directory.js';
import { parseConfig } from '../service/config.js';

describe('addresses', () => {
  it('reads IPv4 and IPv4-mapped IPv6 in both spellings, and nothing else', () => {
    expect(ipv4Of('10.8.1.2')).toBe(ipv4Of('::ffff:10.8.1.2'));
    expect(ipv4Of('::ffff:0a08:0102')).toBe(ipv4Of('10.8.1.2'));
    expect(ipv4Of('::FFFF:A08:102')).toBe(ipv4Of('10.8.1.2'));
    expect(ipv4Of('2001:db8::1')).toBeNull();
    expect(ipv4Of('10.8.1.256')).toBeNull();
    expect(ipv4Of('not an address')).toBeNull();
  });

  it('parses CIDRs and rejects malformed ones', () => {
    expect(parseCidr('172.16.0.0/12')).not.toBeNull();
    expect(parseCidr('203.0.113.9')).not.toBeNull();
    for (const bad of ['172.16.0.0/33', '172.16.0.0/', 'a/8', '1.2.3.4/8/9', '']) expect(parseCidr(bad)).toBeNull();
  });
});

describe('peer directory', () => {
  const inventory: InspectionInventory = {
    generatedAt: '2026-12-09T00:00:00Z', revision: 1, servers: [{ id: '0a0a0a0a-0000-4000-8000-00000000000a', name: 's' }],
    users: ['a1', 'b2', 'c3'].map((tail, i) => ({ id: `00000000-0000-4000-8000-0000000000${tail}`, username: ['alice', 'bob', 'carol'][i] as string, displayName: null, role: Role.User, status: UserStatus.Active })),
    workloads: [
      { containerId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', name: 'alice-1', instanceName: 'nyc-aaaaaaaabbbb4ccc8dddeeeeeeeeeeee', serverId: '0a0a0a0a-0000-4000-8000-00000000000a',
        ownerId: '00000000-0000-4000-8000-0000000000a1', sharedWith: ['00000000-0000-4000-8000-0000000000b2'], routedIp: '10.8.2.5', status: ContainerStatus.Running, powerIntent: 'running', imageId: null, imageFingerprint: null },
      { containerId: '11111111-2222-4333-8444-555555555555', name: 'no-ip', instanceName: 'nyc-11111111222243338444555555555555', serverId: '0a0a0a0a-0000-4000-8000-00000000000a',
        ownerId: '00000000-0000-4000-8000-0000000000c3', sharedWith: [], routedIp: null, status: ContainerStatus.Running, powerIntent: 'running', imageId: null, imageFingerprint: null },
    ],
  };
  const data = peerDirectoryData(inventory, { platformPeers: ['198.51.100.0/24'], internalNetworks: DEFAULT_INTERNAL_NETWORKS });
  const peers = createPeerDirectory(data);

  it('resolves a routed address to workload, owner and share targets, also as an IPv4-mapped address', () => {
    expect(peers.containerAt('10.8.2.5')).toEqual({ workload: 'nyabase:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', owner: 'alice', sharedWith: ['bob'] });
    expect(peers.containerAt('::ffff:10.8.2.5')?.owner).toBe('alice');
    expect(peers.containerAt('10.8.2.6')).toBeNull();
    expect(data.containers).toHaveLength(1);
  });

  it('classifies platform and internal addresses, mapped ones included', () => {
    expect(peers.isPlatform('198.51.100.31')).toBe(true);
    expect(peers.isPlatform('::ffff:198.51.100.31')).toBe(true);
    expect(peers.isPlatform('10.8.17.1')).toBe(false);
    expect(peers.isInternal('172.20.0.3')).toBe(true);
    expect(peers.isInternal('192.168.9.9')).toBe(true);
    expect(peers.isInternal('198.18.0.7')).toBe(false);
    expect(peers.isInternal('172.32.0.1')).toBe(false);
  });

  it('works from no inventory at all', () => {
    const none = createPeerDirectory(peerDirectoryData(null, { platformPeers: [], internalNetworks: [] }));
    expect(none.containerAt('10.8.2.5')).toBeNull();
    expect(none.isInternal('172.20.0.3')).toBe(false);
  });
});

describe('triage configuration', () => {
  const base = { databaseUrl: 'postgres://x/y', dataDir: '/tmp/x', backend: { url: 'ws://x' } };
  it('defaults to 0.75, no platform peers and the private ranges', () => {
    expect(parseConfig(JSON.stringify(base), {}).triage).toEqual({ modelConfidence: 0.75, platformPeers: [], internalNetworks: ['172.16.0.0/12', '192.168.0.0/16'] });
  });
  it('takes overrides and rejects a malformed network or confidence', () => {
    expect(parseConfig(JSON.stringify({ ...base, triage: { modelConfidence: 0.9, platformPeers: ['198.51.100.31'] } }), {}).triage)
      .toMatchObject({ modelConfidence: 0.9, platformPeers: ['198.51.100.31'] });
    expect(() => parseConfig(JSON.stringify({ ...base, triage: { platformPeers: ['10.8.16.0/40'] } }), {})).toThrow(/not an IPv4/);
    expect(() => parseConfig(JSON.stringify({ ...base, triage: { modelConfidence: 1.5 } }), {})).toThrow();
  });
});
