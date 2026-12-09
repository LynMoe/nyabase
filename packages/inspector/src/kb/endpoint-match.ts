import { isIP } from 'node:net';
import type { KbEndpoint } from './format.js';

/** Domain and CIDR matching for knowledge base endpoints. */

function ipv4ToBigInt(address: string): bigint | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    const n = Number(part);
    if (!/^\d{1,3}$/.test(part) || n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function ipv6ToBigInt(address: string): bigint | null {
  const zone = address.indexOf('%');
  const text = zone >= 0 ? address.slice(0, zone) : address;
  const embedded = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  let body = text;
  if (embedded) {
    const v4 = ipv4ToBigInt(embedded[2] as string);
    if (v4 === null) return null;
    body = `${embedded[1]}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const halves = body.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] === '' ? [] : (halves[0] as string).split(':');
  const tail = halves.length === 2 && halves[1] !== '' ? (halves[1] as string).split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    value = (value << 16n) | BigInt(parseInt(g, 16));
  }
  return value;
}

/** Address as a (version, number) pair; v4-mapped IPv6 counts as v4. */
export function parseAddress(address: string): { version: 4 | 6; value: bigint } | null {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const text = mapped ? (mapped[1] as string) : address;
  const version = isIP(text);
  if (version === 4) {
    const value = ipv4ToBigInt(text);
    return value === null ? null : { version: 4, value };
  }
  if (version === 6) {
    const value = ipv6ToBigInt(text);
    return value === null ? null : { version: 6, value };
  }
  return null;
}

export function cidrContains(cidr: string, address: string): boolean {
  const [base, bitsText] = cidr.split('/');
  const net = parseAddress(base ?? '');
  const ip = parseAddress(address);
  if (!net || !ip || net.version !== ip.version) return false;
  const width = net.version === 4 ? 32 : 128;
  const bits = bitsText === undefined ? width : Number(bitsText);
  if (!Number.isInteger(bits) || bits < 0 || bits > width) return false;
  const shift = BigInt(width - bits);
  return net.value >> shift === ip.value >> shift;
}

/** "example.com" matches example.com and its subdomains, case-insensitively. */
export function domainMatches(domain: string, name: string): boolean {
  const d = domain.toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
  const n = name.toLowerCase().replace(/\.$/, '');
  return n === d || n.endsWith(`.${d}`);
}

/** Knowledge base endpoints that match an address and/or names. */
export function matchingEndpoints(endpoints: readonly KbEndpoint[], address: string, names: readonly string[]): KbEndpoint[] {
  return endpoints.filter((e) => (e.kind === 'domain' ? names.some((n) => domainMatches(e.value, n)) : cidrContains(e.value, address)));
}
