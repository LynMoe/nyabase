import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { AttributionProvider, Workload } from '../model/subjects.js';

/*
 * nyabase containers are Incus instances named `nyc-<32 hex>` (the container
 * uuid without hyphens). Their processes sit under
 *   .../lxc.payload.nyc-<32hex>/...          (system containers)
 *   .../incus-...nyc-<32hex>.scope           (scope units)
 * The workload id is `nyabase:<uuid with hyphens>`.
 */

export const NYABASE_PROVIDER_ID = 'nyabase';

const PAYLOAD = /\/lxc\.payload\.nyc-([0-9a-f]{32})(?=\/|$)/;
const SCOPE = /\/incus-[^/]*?nyc-([0-9a-f]{32})\.scope(?=\/|$)/;

export interface InventoryEntry {
  name: string | null;
  owner: string | null;
}

const zInventory = z.object({
  containers: z.array(z.object({
    id: z.string(),
    name: z.string().nullable().optional(),
    owner: z.string().nullable().optional(),
  })),
});

export function uuidFromHex(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Reads `{ "containers": [{ "id": "<uuid>", "name": "…", "owner": "…" }] }`. */
export function loadInventory(file: string): Map<string, InventoryEntry> {
  const parsed = zInventory.parse(JSON.parse(readFileSync(file, 'utf8')));
  return new Map(parsed.containers.map((c) => [c.id.toLowerCase(), { name: c.name ?? null, owner: c.owner ?? null }]));
}

export class NyabaseAttribution implements AttributionProvider {
  readonly id = NYABASE_PROVIDER_ID;

  constructor(private readonly inventory: ReadonlyMap<string, InventoryEntry> = new Map()) {}

  resolve(cgroup: string): Workload | null {
    let hex: string | undefined;
    let end = 0;
    const payload = PAYLOAD.exec(cgroup);
    if (payload) {
      hex = payload[1];
      end = payload.index + payload[0].length;
    } else {
      const scope = SCOPE.exec(cgroup);
      if (scope) {
        hex = scope[1];
        end = scope.index + scope[0].length;
      }
    }
    if (hex === undefined) return null;
    const uuid = uuidFromHex(hex);
    const entry = this.inventory.get(uuid);
    return {
      id: `${NYABASE_PROVIDER_ID}:${uuid}`,
      provider: NYABASE_PROVIDER_ID,
      cgroupRoot: cgroup.slice(0, end),
      name: entry?.name ?? null,
      owner: entry?.owner ?? null,
    };
  }
}
