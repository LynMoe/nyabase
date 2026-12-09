import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NyabaseAttribution, loadInventory } from './nyabase.js';

const HEX = '0123456789abcdef0123456789abcdef';
const UUID = '01234567-89ab-cdef-0123-456789abcdef';

describe('NyabaseAttribution', () => {
  const provider = new NyabaseAttribution(new Map([[UUID, { name: 'gpu', owner: 'bob' }]]));
  it('resolves lxc.payload cgroups', () => {
    expect(provider.resolve(`/lxc.payload.nyc-${HEX}/system.slice/ssh.service`)).toEqual({
      id: `nyabase:${UUID}`, provider: 'nyabase', cgroupRoot: `/lxc.payload.nyc-${HEX}`, name: 'gpu', owner: 'bob',
    });
    expect(provider.resolve(`/machine.slice/lxc.payload.nyc-${HEX}`)?.cgroupRoot).toBe(`/machine.slice/lxc.payload.nyc-${HEX}`);
  });
  it('resolves incus scopes', () => {
    const w = provider.resolve(`/machine.slice/incus-nyc-${HEX}.scope/payload`);
    expect(w?.id).toBe(`nyabase:${UUID}`);
    expect(w?.cgroupRoot).toBe(`/machine.slice/incus-nyc-${HEX}.scope`);
  });
  it('ignores host processes and malformed ids', () => {
    expect(provider.resolve('/system.slice/ssh.service')).toBeNull();
    expect(provider.resolve('/lxc.payload.nyc-abc/x')).toBeNull();
    expect(provider.resolve(`/lxc.monitor.nyc-${HEX}/x`)).toBeNull();
    expect(provider.resolve(`/lxc.payload.nyc-${HEX}0/x`)).toBeNull();
  });
  it('has no name or owner without inventory, and loads the inventory format', () => {
    expect(new NyabaseAttribution().resolve(`/lxc.payload.nyc-${HEX}`)).toMatchObject({ name: null, owner: null });
    const file = join(mkdtempSync(join(tmpdir(), 'inv-')), 'inv.json');
    writeFileSync(file, JSON.stringify({ containers: [{ id: UUID.toUpperCase(), name: 'n', owner: 'o' }] }));
    expect(loadInventory(file).get(UUID)).toEqual({ name: 'n', owner: 'o' });
  });
});
