import type { InspectionInventory } from '@nyabase/common';
import type { PeerDirectory } from './triage-types.js';

/*
 * Who an address belongs to, for triage (pipeline/triage-types.ts `PeerDirectory`). The service builds a plain-data
 * description from the latest Backend inventory and the configuration (`PeerDirectoryData`: structured-cloneable, so it
 * can cross into the pipeline's worker thread) and `createPeerDirectory` turns it into the lookup object.
 * IPv4 only: the platform routes IPv4 to containers; an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) is the same address.
 */

export interface PeerContainerData {
  /** Routed IPv4 address of the container. */
  address: string;
  workload: string;
  owner: string | null;
  sharedWith: string[];
}

export interface PeerDirectoryData {
  containers: PeerContainerData[];
  /** IPv4 CIDRs of platform infrastructure (SSH / HTTP proxies). */
  platform: string[];
  /** IPv4 CIDRs of internal networks (nested Docker bridges and the like). */
  internal: string[];
}

export const DEFAULT_INTERNAL_NETWORKS: readonly string[] = ['172.16.0.0/12', '192.168.0.0/16'];

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const MAPPED_DOTTED = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i;
const MAPPED_HEX = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i;

function parseV4(text: string): number | null {
  const m = IPV4.exec(text);
  if (!m) return null;
  let value = 0;
  for (let i = 1; i <= 4; i++) {
    const part = Number(m[i]);
    if (part > 255) return null;
    value = value * 256 + part;
  }
  return value;
}

/** The IPv4 address as a number; IPv4-mapped IPv6 is unwrapped; anything else (IPv6, garbage) is null. */
export function ipv4Of(address: string): number | null {
  const text = address.trim();
  const dotted = MAPPED_DOTTED.exec(text);
  if (dotted) return parseV4(dotted[1] as string);
  const hex = MAPPED_HEX.exec(text);
  if (hex) return (Number.parseInt(hex[1] as string, 16) * 65536 + Number.parseInt(hex[2] as string, 16)) >>> 0;
  return parseV4(text);
}

/** `[network, mask]` of an IPv4 CIDR (a bare address is a /32); null when malformed. */
export function parseCidr(text: string): [number, number] | null {
  const [address, bits, ...rest] = text.trim().split('/');
  if (rest.length > 0 || address === undefined) return null;
  const network = parseV4(address);
  if (network === null) return null;
  const length = bits === undefined ? 32 : /^\d{1,2}$/.test(bits) ? Number(bits) : NaN;
  if (!(length >= 0 && length <= 32)) return null;
  const mask = length === 0 ? 0 : (0xffffffff << (32 - length)) >>> 0;
  return [(network & mask) >>> 0, mask];
}

function matcher(cidrs: readonly string[]): (address: string) => boolean {
  const ranges = cidrs.map(parseCidr).filter((r): r is [number, number] => r !== null);
  return (address) => {
    const value = ipv4Of(address);
    return value !== null && ranges.some(([network, mask]) => ((value & mask) >>> 0) === network);
  };
}

export function createPeerDirectory(data: PeerDirectoryData): PeerDirectory {
  const byAddress = new Map<number, PeerContainerData>();
  const byWorkload = new Map<string, PeerContainerData>();
  for (const c of data.containers) {
    const value = ipv4Of(c.address);
    if (value !== null) byAddress.set(value, c);
    byWorkload.set(c.workload, c);
  }
  const platform = matcher(data.platform);
  const internal = matcher(data.internal);
  return {
    containerAt(address) {
      const value = ipv4Of(address);
      const found = value === null ? undefined : byAddress.get(value);
      return found ? { workload: found.workload, owner: found.owner, sharedWith: found.sharedWith } : null;
    },
    sharedWithOf: (workload) => byWorkload.get(workload)?.sharedWith ?? [],
    isPlatform: platform,
    isInternal: internal,
  };
}

/** The data form from the Backend inventory (containers with a routed address) and the configured networks. */
export function peerDirectoryData(inventory: InspectionInventory | null, networks: { platformPeers: readonly string[]; internalNetworks: readonly string[] }): PeerDirectoryData {
  const users = new Map((inventory?.users ?? []).map((u) => [u.id, u.username]));
  const containers: PeerContainerData[] = [];
  for (const w of inventory?.workloads ?? []) {
    if (w.routedIp === null) continue;
    containers.push({
      address: w.routedIp, workload: `nyabase:${w.containerId}`, owner: users.get(w.ownerId) ?? null,
      sharedWith: w.sharedWith.map((id) => users.get(id)).filter((name): name is string => name !== undefined),
    });
  }
  return { containers, platform: [...networks.platformPeers], internal: [...networks.internalNetworks] };
}
