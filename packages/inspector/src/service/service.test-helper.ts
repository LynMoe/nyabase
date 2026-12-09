import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zInspectionSnapshot, ContainerStatus, Role, UserStatus, type InspectionGatewayCaller, type InspectionGatewayRequest, type InspectionInventory, type InspectionSnapshot } from '@nyabase/common';
import pg from 'pg';
import { zBinaryFacts } from '../analyzers/binary-facts.js';
import type { AnalyzerBatchResponse } from '../analyzers/contract.js';
import { defaultKbDir } from '../kb/default-dir.js';
import type { BinaryFacts } from '../model/facts.js';
import type { AnalyzerItem, AnalyzerRunner } from './analyzer-runner.js';
import { InspectorApp, type AppOverrides } from './app.js';
import { parseConfig } from './config.js';
import { silentLog } from './log.js';

export const TEST_DATABASE_URL = process.env.NYABASE_TEST_DATABASE_URL;
export const fixtures = join(__dirname, '../__fixtures__');

/** A unique database per test file; `drop` removes it. */
export async function createTestDatabase(label: string): Promise<{ url: string; drop: () => Promise<void> }> {
  const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await admin.connect();
  const name = `inspector_${label}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(TEST_DATABASE_URL as string);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    drop: async () => {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

/** A tar like `nyabase-sensor fetch` writes: GNU headers, regular entries. */
export function makeTar(entries: { name: string; data: Buffer }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const { name, data } of entries) {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write('00000000000\0', 136);
    header.write('        ', 148);
    header.write('0', 156);
    header.write('ustar  \0', 257);
    let sum = 0;
    for (const b of header) sum += b;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

export const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

export const SERVER_A = '0a0a0a0a-0000-4000-8000-00000000000a';
export const CONTAINER_ALICE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
export const CONTAINER_BOB = '11111111-2222-4333-8444-555555555555';

/** The small fixture snapshot with the frpc executable replaced by `frpcContent` (so its hash can be uploaded and verified). */
export function fixtureSnapshot(frpcContent: Buffer, takenAt = '2026-12-08T00:00:00Z'): InspectionSnapshot {
  const raw = JSON.parse(readFileSync(join(fixtures, 'snapshot-small.json'), 'utf8')) as InspectionSnapshot;
  const snapshot = zInspectionSnapshot.parse(raw);
  for (const p of snapshot.processes) {
    // The fixture's container ids are not RFC 4122 uuids; the inventory contract requires real ones.
    p.cgroup = p.cgroup.replace('aaaaaaaabbbbccccddddeeeeeeeeeeee', 'aaaaaaaabbbb4ccc8dddeeeeeeeeeeee').replace('11111111222233334444555555555555', '11111111222243338444555555555555');
    if (p.comm === 'frpc' && p.exe) {
      p.exe.sha256 = sha256(frpcContent);
      p.exe.size = frpcContent.length;
    }
  }
  snapshot.takenAt = takenAt;
  return snapshot;
}

export function fixtureInventory(revision = 1): InspectionInventory {
  const owner = (id: string, username: string): InspectionInventory['users'][number] => ({ id, username, displayName: null, role: Role.User, status: UserStatus.Active });
  const workload = (containerId: string, name: string, ownerId: string): InspectionInventory['workloads'][number] => ({
    containerId, name, instanceName: `nyc-${containerId.replace(/-/g, '')}`, serverId: SERVER_A, ownerId, sharedWith: [], routedIp: null,
    status: ContainerStatus.Running, powerIntent: 'running', imageId: null, imageFingerprint: null,
  });
  const alice = '00000000-0000-4000-8000-0000000000a1';
  const bob = '00000000-0000-4000-8000-0000000000b2';
  return {
    generatedAt: new Date(Date.UTC(2026, 11, 8, 0, 0, revision)).toISOString(), revision,
    servers: [{ id: SERVER_A, name: 'lab-1' }],
    users: [owner(alice, 'alice'), owner(bob, 'bob')],
    workloads: [workload(CONTAINER_ALICE, 'alice-gpu1', alice), workload(CONTAINER_BOB, 'bob-gpu1', bob)],
  };
}

export function caller(role: Role, username = 'root', impersonatorId: string | null = null): InspectionGatewayCaller {
  return { userId: randomUUID(), username, role, impersonatorId };
}

export function gatewayRequest(method: InspectionGatewayRequest['method'], path: string, who: InspectionGatewayCaller, query: Record<string, string> = {}, body: unknown = null): InspectionGatewayRequest {
  return { id: randomUUID(), method, path, query, body, caller: who };
}

/** Answers every item with the frp-like facts of the fixture, or an error for hashes in `failing`. */
export class FakeAnalyzer implements AnalyzerRunner {
  readonly batches: AnalyzerItem[][] = [];
  /** Empty batches: the startup version probe. */
  probes = 0;
  /** The analyzer version it reports. */
  version = 'fake-1';
  failing = new Set<string>();
  throwing: Error | null = null;
  /** The whole run fails (like an OOM kill) whenever a batch contains one of these. */
  poison = new Set<string>();
  /** The facts of these contain a NUL character (Go build info decoded with replacement keeps them). */
  nulFacts = new Set<string>();
  /** Stages these items report as cut short (`incomplete`). */
  incomplete = new Map<string, string[]>();
  /** Options of the last run (the probe's timeout). */
  lastOptions: { timeoutMs?: number } | undefined;
  aborted = false;
  /** `run` hangs until `abort()` (a batch that outlives the shutdown grace). */
  hang = false;
  private onAbort: (() => void) | null = null;

  abort(): void {
    this.aborted = true;
    this.onAbort?.();
  }

  async run(items: readonly AnalyzerItem[], options?: { timeoutMs?: number }): Promise<AnalyzerBatchResponse> {
    this.lastOptions = options;
    if (items.length === 0) {
      this.probes += 1;
      return { extractor: 'elf-static', version: this.version, results: [] };
    }
    this.batches.push([...items]);
    if (this.throwing) throw this.throwing;
    if (this.hang) await new Promise<void>((_, reject) => (this.onAbort = () => reject(new Error('analyzer batch aborted (shutting down)'))));
    if (items.some((i) => this.poison.has(i.sha256))) throw new Error('analyzer exited with 137');
    const template = JSON.parse(readFileSync(join(fixtures, 'facts', '7'.repeat(64) + '.json'), 'utf8')) as BinaryFacts;
    return {
      extractor: 'elf-static', version: this.version,
      results: items.map((i) => (this.failing.has(i.sha256)
        ? { ok: false as const, sha256: i.sha256, error: 'not an executable' }
        : { ok: true as const, sha256: i.sha256, facts: zBinaryFacts.parse({ ...template, sha256: i.sha256, ...(this.incomplete.has(i.sha256) ? { incomplete: this.incomplete.get(i.sha256) } : {}), ...(this.nulFacts.has(i.sha256) ? { rustCrates: ['crate\u0000name'] } : {}) }) as unknown as Record<string, unknown> })),
    };
  }
}

export interface TestApp {
  app: InspectorApp;
  port: number;
  url: string;
  clock: { now: Date };
  analyzer: FakeAnalyzer;
  stop: () => Promise<void>;
}

export async function startTestApp(databaseUrl: string, overrides: AppOverrides & { secrets?: boolean; backendUrl?: string; model?: boolean; autoInvestigate?: boolean; artifactsMaxBytes?: number; evaluationIntervalSeconds?: number } = {}): Promise<TestApp> {
  const dataDir = mkdtempSync(join(tmpdir(), 'inspector-data-'));
  const config = parseConfig(JSON.stringify({
    listen: { address: '127.0.0.1', port: 0 }, databaseUrl, dataDir, kbDir: defaultKbDir(), publicUrl: 'https://inspector.test',
    // 0 = evaluate every report (the tests expect an evaluation right after a report); window tests pass a longer interval.
    evaluation: { intervalSeconds: overrides.evaluationIntervalSeconds ?? 0 },
    backend: { url: overrides.backendUrl ?? 'ws://127.0.0.1:1/ws/inspector' },
    ...(overrides.artifactsMaxBytes ? { artifacts: { maxBytes: overrides.artifactsMaxBytes } } : {}),
    ...(overrides.model ? { model: { enabled: true, name: 'test-model', autoInvestigate: overrides.autoInvestigate === true } } : {}),
  }), {});
  const analyzer = new FakeAnalyzer();
  const clock = { now: new Date('2026-12-08T01:00:00Z') };
  const app = new InspectorApp(config, overrides.secrets ? { inspectorToken: 'tok' } : null, silentLog, {
    analyzer, now: () => clock.now, ...overrides,
  });
  const port = await app.start();
  return { app, port, url: `http://127.0.0.1:${port}`, clock, analyzer, stop: () => app.stop() };
}

export async function post(url: string, body: unknown, headers: Record<string, string> = {}, raw?: Buffer): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: raw ?? JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}
