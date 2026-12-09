import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { executeTool, type InvestigationContext } from '../llm/tools.js';
import type { BinaryStore } from '../store/binaries.js';
import { compressFile, readArtifactPrefix, stageArtifact } from '../store/artifact-files.js';
import { DockerAnalyzerRunner } from './analyzer-runner.js';
import { ArtifactCompactor } from './artifact-compactor.js';
import { ArtifactStore } from './artifact-store.js';
import { reconcileArtifacts } from './retention.js';
import { makeTar, sha256 } from './service.test-helper.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function store(): Promise<ArtifactStore> {
  const dir = mkdtempSync(join(tmpdir(), 'artifact-zst-'));
  dirs.push(dir);
  const s = new ArtifactStore(dir);
  await s.init();
  return s;
}
/** Compressible, ELF-like synthetic content. */
const content = (seed: string, repeat = 2000): Buffer => Buffer.from(`\x7fELF${seed}`.padEnd(64, '\0') + `${seed} some printable string\0`.repeat(repeat));

/** The slice of BinaryStore the reconciliation and the compactor use. */
function fakeBinaries(recorded: Map<string, number | null>): BinaryStore {
  return {
    artifactRecords: async () => new Map(recorded),
    setArtifactStoredBytes: async (sha: string, bytes: number | null) => { recorded.set(sha, bytes); },
    clearArtifact: async (sha: string) => { recorded.delete(sha); },
  } as unknown as BinaryStore;
}

describe('compressed artifacts', () => {
  it('ingests compressed after the hash check, and every reader sees the original bytes', async () => {
    const s = await store();
    const data = content('one');
    const tar = join(s.tmpDir, 'u.tar');
    writeFileSync(tar, makeTar([{ name: sha256(data), data }, { name: sha256('claimed'), data: Buffer.from('tampered') }]));
    const result = await s.ingestTar(tar, new Set([sha256(data), sha256('claimed')]), 1 << 20);
    expect(result.stored).toHaveLength(1);
    const stored = result.stored[0]!;
    expect(stored.storedBytes).toBe(statSync(join(s.artifactsDir, `${sha256(data)}.zst`)).size);
    expect(stored.storedBytes!).toBeLessThan(data.length / 5);
    expect(readdirSync(s.artifactsDir)).toEqual([`${sha256(data)}.zst`]);
    expect(readdirSync(s.tmpDir)).not.toContain('u.tar.tmp');
    expect(await s.has(sha256(data))).toBe(true);
    const prefix = await readArtifactPrefix(s.artifactsDir, sha256(data), data.length + 10);
    expect(prefix).toEqual({ buffer: data, truncated: false });
    const cut = await readArtifactPrefix(s.artifactsDir, sha256(data), 100);
    expect(cut?.buffer).toEqual(data.subarray(0, 100));
    expect(cut?.truncated).toBe(true);
    expect(await readArtifactPrefix(s.artifactsDir, sha256('absent'), 10)).toBeNull();
  });

  it('keeps an upload raw when the inline budget is spent, and compress() converts it crash-safely', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'artifact-zst-'));
    dirs.push(dir);
    const small = content('small', 100);
    const big = content('big', 10_000);
    const s = new ArtifactStore(dir, small.length + 10);
    await s.init();
    const tar = join(s.tmpDir, 'u.tar');
    writeFileSync(tar, makeTar([{ name: sha256(small), data: small }, { name: sha256(big), data: big }]));
    const result = await s.ingestTar(tar, new Set([sha256(big), sha256(small)]), 1 << 30);
    const byName = new Map(result.stored.map((e) => [e.sha256, e]));
    expect(byName.get(sha256(small))?.storedBytes).toBeGreaterThan(0);
    expect(byName.get(sha256(big))?.storedBytes).toBeNull();
    expect(readFileSync(s.pathOf(sha256(big)))).toEqual(big);
    expect(await s.compress(sha256(big))).toBeGreaterThan(0);
    expect(existsSync(s.pathOf(sha256(big)))).toBe(false);

    // A raw file (as stored before compression existed) is compressed in place, the record updated by the caller.
    const raw = content('legacy');
    writeFileSync(s.pathOf(sha256(raw)), raw);
    expect(await s.listStored()).toContainEqual({ sha256: sha256(raw), raw: true, compressed: false });
    const bytes = await s.compress(sha256(raw));
    expect(bytes).toBe(statSync(join(s.artifactsDir, `${sha256(raw)}.zst`)).size);
    expect(existsSync(s.pathOf(sha256(raw)))).toBe(false);
    expect((await s.readPrefix(sha256(raw), raw.length))?.buffer).toEqual(raw);
    expect(await s.compress(sha256(raw))).toBe(bytes);
    expect(await s.compress(sha256('absent'))).toBeNull();
  });

  it('compressFile leaves no staging file and no target when the source is missing', async () => {
    const s = await store();
    await expect(compressFile(join(s.tmpDir, 'missing'), join(s.artifactsDir, 'x.zst'), 10)).rejects.toThrow();
    expect(readdirSync(s.artifactsDir)).toEqual([]);
  });

  it('binary_strings reads through the decompressor, raw or compressed', async () => {
    const s = await store();
    const data = Buffer.from(`\x7fELF\0\0 needle-string-in-the-binary \0\0 ${'pad '.repeat(500)}`);
    const sha = sha256(data);
    writeFileSync(s.pathOf(sha), data);
    await s.compress(sha);
    const ctx = { artifactsDir: s.artifactsDir, processes: [], netns: [], binaries: {}, workload: 'w', kb: {} } as unknown as InvestigationContext;
    const out = JSON.parse((await executeTool(ctx, 'binary_strings', JSON.stringify({ sha256: sha, substring: 'needle-string' }))).content) as { found: boolean; matches: string[]; truncatedFile: boolean };
    expect(out.found).toBe(true);
    expect(out.matches[0]).toContain('needle-string-in-the-binary');
    expect(out.truncatedFile).toBe(false);
    const missing = JSON.parse((await executeTool(ctx, 'binary_strings', JSON.stringify({ sha256: sha256('nope'), substring: 'x' }))).content) as { found: boolean };
    expect(missing.found).toBe(false);
  });

  it('stage() gives the analyzer a plain copy of either form', async () => {
    const s = await store();
    const a = content('raw-form');
    const b = content('zst-form');
    writeFileSync(s.pathOf(sha256(a)), a);
    writeFileSync(s.pathOf(sha256(b)), b);
    await s.compress(sha256(b));
    await stageArtifact(s.artifactsDir, sha256(a), join(s.analyzeDir, 'a'));
    await s.stage(sha256(b), join(s.analyzeDir, 'b'));
    expect(readFileSync(join(s.analyzeDir, 'a'))).toEqual(a);
    expect(readFileSync(join(s.analyzeDir, 'b'))).toEqual(b);
    expect(statSync(join(s.analyzeDir, 'b')).mode & 0o777).toBe(0o644);
    await expect(s.stage(sha256('absent'), join(s.analyzeDir, 'c'))).rejects.toThrow(/not stored/);
  });
});

describe('analyzer batch copies', () => {
  it('are plain content under analyze-tmp, mounted instead of the artifacts directory, and deleted after the batch', async () => {
    const s = await store();
    const data = content('batch');
    const sha = sha256(data);
    writeFileSync(s.pathOf(sha), data);
    await s.compress(sha);
    const seen = join(s.dataDir, 'seen');
    const docker = join(s.dataDir, 'docker');
    // The fake docker records what the mounted batch directory holds, then fails.
    writeFileSync(docker, `#!/bin/sh\ncat >/dev/null\nfor a in "$@"; do case "$a" in *:/artifacts:ro) dir="\${a%%:/artifacts:ro}";; esac; done\nls "$dir" > '${seen}'\ncat "$dir"/${sha} | wc -c >> '${seen}'\necho "$dir" >> '${seen}'\nexit 1\n`);
    chmodSync(docker, 0o755);
    const runner = new DockerAnalyzerRunner({ docker, image: 'img', scratchDir: s.analyzeDir, yaraDir: null, timeoutMs: 10_000, stage: (item, target) => s.stage(item.sha256, target) });
    await expect(runner.run([{ sha256: sha, file: s.pathOf(sha) }])).rejects.toThrow(/analyzer exited/);
    const [listed, size, batchDir] = readFileSync(seen, 'utf8').trim().split('\n');
    expect(listed).toBe(sha);
    expect(Number(size)).toBe(data.length);
    expect(batchDir!.startsWith(s.analyzeDir)).toBe(true);
    expect(existsSync(batchDir!)).toBe(false);
    expect(readdirSync(s.analyzeDir)).toEqual([]);
  });

  it('are removed at startup when a crash left them behind', async () => {
    const s = await store();
    writeFileSync(join(s.analyzeDir, 'left-over'), 'x');
    writeFileSync(join(s.artifactsDir, `${sha256('t')}.zst.tmp`), 'partial');
    await s.init();
    expect(readdirSync(s.analyzeDir)).toEqual([]);
    expect(readdirSync(s.artifactsDir)).toEqual([]);
  });
});

describe('startup reconciliation with raw and compressed files', () => {
  it('settles every combination: raw only, compressed only, both (crash before the raw delete), orphans, missing files', async () => {
    const s = await store();
    const raw = content('only-raw');
    const zst = content('only-zst');
    const both = content('both');
    const orphan = content('orphan');
    writeFileSync(s.pathOf(sha256(raw)), raw);
    writeFileSync(s.pathOf(sha256(zst)), zst);
    await s.compress(sha256(zst));
    writeFileSync(s.pathOf(sha256(both)), both);
    const bothBytes = await compressFile(s.pathOf(sha256(both)), `${s.pathOf(sha256(both))}.zst`, both.length);
    writeFileSync(s.pathOf(sha256(orphan)), orphan);
    writeFileSync(`${s.pathOf(sha256(orphan))}.zst`, 'junk');
    const recorded = new Map<string, number | null>([
      [sha256(raw), 123], // recorded as compressed but the file is raw
      [sha256(zst), null], // recorded raw, file is compressed
      [sha256(both), null],
      [sha256('gone'), 55], // no file
    ]);
    const logs: string[] = [];
    await reconcileArtifacts(fakeBinaries(recorded), s, (m) => logs.push(m));
    expect(recorded.get(sha256(raw))).toBeNull();
    expect(recorded.get(sha256(zst))).toBe(statSync(join(s.artifactsDir, `${sha256(zst)}.zst`)).size);
    expect(recorded.get(sha256(both))).toBe(bothBytes);
    expect(recorded.has(sha256('gone'))).toBe(false);
    expect(existsSync(s.pathOf(sha256(both)))).toBe(false);
    expect(existsSync(s.pathOf(sha256(raw)))).toBe(true);
    expect(await s.has(sha256(orphan))).toBe(false);
    expect(readdirSync(s.artifactsDir).sort()).toEqual([sha256(raw), `${sha256(both)}.zst`, `${sha256(zst)}.zst`].sort());
    expect(logs).toEqual(['artifact store: removed 1 unrecorded files']);
  });
});

describe('ArtifactCompactor', () => {
  it('compresses raw artifacts one at a time, records their size, and waits while the analyzer is busy', async () => {
    const s = await store();
    const files = [content('a'), content('b'), content('c')];
    const recorded = new Map<string, number | null>();
    for (const f of files) {
      writeFileSync(s.pathOf(sha256(f)), f);
      recorded.set(sha256(f), null);
    }
    let busy = true;
    const compactor = new ArtifactCompactor({ artifacts: s, binaries: fakeBinaries(recorded), isBusy: () => busy, log: () => undefined, busyRetryMs: 20 });
    compactor.wake();
    await new Promise((r) => setTimeout(r, 80));
    expect(compactor.compressed).toBe(0);
    expect(files.every((f) => existsSync(s.pathOf(sha256(f))))).toBe(true);
    busy = false;
    const deadline = Date.now() + 5000;
    while (compactor.compressed < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    await compactor.stop();
    expect(compactor.compressed).toBe(3);
    for (const f of files) {
      expect(existsSync(s.pathOf(sha256(f)))).toBe(false);
      expect(recorded.get(sha256(f))).toBe(statSync(join(s.artifactsDir, `${sha256(f)}.zst`)).size);
      expect((await s.readPrefix(sha256(f), f.length))?.buffer).toEqual(f);
    }
    expect(await s.listStored().then((l) => l.filter((e) => e.raw))).toEqual([]);
  });

  it('does not compress an artifact whose record was cleared (evicted), and eviction waits for an in-flight compaction', async () => {
    const s = await store();
    const f = content('evicted');
    writeFileSync(s.pathOf(sha256(f)), f);
    const recorded = new Map<string, number | null>([[sha256(f), null]]);
    const binaries = fakeBinaries(recorded);
    const compactor = new ArtifactCompactor({ artifacts: s, binaries, isBusy: () => false, log: () => undefined });
    // Evicted between the compactor choosing the file and taking the lock.
    const choosing = binaries.artifactRecords;
    let calls = 0;
    (binaries as unknown as { artifactRecords: () => Promise<Map<string, number | null>> }).artifactRecords = async () => {
      calls += 1;
      if (calls === 2) recorded.delete(sha256(f));
      return choosing();
    };
    expect(await compactor.compactOne()).toBe(true);
    // The raw file is left for eviction's own removal; no compressed orphan appears.
    expect(readdirSync(s.artifactsDir)).toEqual([sha256(f)]);
    await s.remove(sha256(f));

    // exclusive() serializes: a remove queued behind a running compaction runs after it.
    const order: string[] = [];
    const slow = s.exclusive(async () => { await new Promise((r) => setTimeout(r, 30)); order.push('compaction'); });
    const removal = s.remove(sha256(f)).then(() => order.push('removal'));
    await Promise.all([slow, removal]);
    expect(order).toEqual(['compaction', 'removal']);
  });

  it('drops a raw re-upload when the compressed file already exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'artifact-zst-'));
    dirs.push(dir);
    const data = content('again', 1000);
    const first = new ArtifactStore(dir);
    await first.init();
    const tar = join(first.tmpDir, 'u.tar');
    writeFileSync(tar, makeTar([{ name: sha256(data), data }]));
    const stored = (await first.ingestTar(tar, new Set([sha256(data)]), 1 << 30)).stored[0]!;
    const noBudget = new ArtifactStore(dir, 0);
    const again = (await noBudget.ingestTar(tar, new Set([sha256(data)]), 1 << 30)).stored[0]!;
    expect(again.storedBytes).toBe(stored.storedBytes);
    expect(readdirSync(first.artifactsDir)).toEqual([`${sha256(data)}.zst`]);
  });
});

