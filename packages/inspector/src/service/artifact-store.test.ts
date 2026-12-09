import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ArtifactStore } from './artifact-store.js';
import { dockerRunArgs, stageYaraRules } from './analyzer-runner.js';
import { makeTar, sha256 } from './service.test-helper.js';
import { listTar } from './tar.js';

async function store(): Promise<ArtifactStore> {
  const s = new ArtifactStore(mkdtempSync(join(tmpdir(), 'artifacts-')));
  await s.init();
  return s;
}

describe('artifact ingestion', () => {
  it('keeps only requested entries whose content hashes to their name', async () => {
    const s = await store();
    const good = Buffer.from('good binary');
    const bad = Buffer.from('tampered');
    const unrequested = Buffer.from('unrequested');
    const tar = join(s.tmpDir, 'upload.tar');
    writeFileSync(tar, makeTar([
      { name: sha256(good), data: good },
      { name: sha256('claimed'), data: bad },
      { name: sha256(unrequested), data: unrequested },
      { name: '../escape', data: unrequested },
      { name: 'errors.json', data: Buffer.from('[{"pid":1,"error":"gone"}]') },
    ]));
    const result = await s.ingestTar(tar, new Set([sha256(good), sha256('claimed'), sha256('absent')]), 1024);
    expect(result.stored).toEqual([{ sha256: sha256(good), size: good.length, storedBytes: statSync(`${s.pathOf(sha256(good))}.zst`).size }]);
    expect(result.missing.sort()).toEqual([sha256('absent'), sha256('claimed')].sort());
    expect(result.errors).toEqual([{ pid: 1, error: 'gone' }]);
    // Stored compressed; reading goes through the decompressor.
    expect(existsSync(s.pathOf(sha256(good)))).toBe(false);
    expect((await s.readPrefix(sha256(good), 1000))?.buffer).toEqual(good);
    expect(statSync(`${s.pathOf(sha256(good))}.zst`).mode & 0o777).toBe(0o644);
    expect(await s.has(sha256(unrequested))).toBe(false);
    expect(await s.has(sha256('claimed'))).toBe(false);
  });

  it('skips entries over the per-entry cap and rejects a corrupt tar', async () => {
    const s = await store();
    const big = Buffer.alloc(100, 1);
    const tar = join(s.tmpDir, 'big.tar');
    writeFileSync(tar, makeTar([{ name: sha256(big), data: big }]));
    expect((await s.ingestTar(tar, new Set([sha256(big)]), 50)).stored).toEqual([]);
    const corrupt = join(s.tmpDir, 'corrupt.tar');
    const raw = makeTar([{ name: sha256(big), data: big }]);
    raw[10] = 0x41;
    writeFileSync(corrupt, raw);
    await expect(s.ingestTar(corrupt, new Set([sha256(big)]), 1000)).rejects.toThrow(/checksum/);
  });

  it('lists entries by offset', async () => {
    const s = await store();
    const tar = join(s.tmpDir, 'two.tar');
    writeFileSync(tar, makeTar([{ name: 'a', data: Buffer.from('xx') }, { name: 'b', data: Buffer.alloc(600, 7) }]));
    const entries: string[] = [];
    for await (const e of listTar(tar)) entries.push(`${e.name}:${e.size}`);
    expect(entries).toEqual(['a:2', 'b:600']);
  });
});

describe('analyzer docker flags', () => {
  it('uses the sandbox flags of tools/analyzer/README.md', () => {
    const args = dockerRunArgs('n', 'img:1', '/batch', '/kb/yara');
    expect(args).toEqual(expect.arrayContaining(['--network', 'none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--memory=2g', '--cpus=2']));
    expect(args).toContain('/batch:/artifacts:ro');
    expect(args).toContain('/kb/yara:/yara:ro');
    expect(args.at(-1)).toBe('img:1');
    expect(dockerRunArgs('n', 'img', '/b', null).join(' ')).not.toContain('/yara');
  });
});

describe('YARA rules for the analyzer', () => {
  it('are copied into the data directory, world-readable, replacing an older copy', () => {
    const root = mkdtempSync(join(tmpdir(), 'yara-stage-'));
    const kb = join(root, 'kb-yara');
    mkdirSync(kb);
    writeFileSync(join(kb, 'a.yar'), 'rule a { condition: true }');
    writeFileSync(join(kb, 'notes.txt'), 'not a rule');
    const data = join(root, 'data');
    mkdirSync(join(data, 'yara'), { recursive: true });
    writeFileSync(join(data, 'yara', 'stale.yar'), 'rule stale { condition: true }');

    const staged = stageYaraRules(kb, data);
    expect(staged).toBe(join(data, 'yara'));
    expect(readFileSync(join(data, 'yara', 'a.yar'), 'utf8')).toContain('rule a');
    expect(existsSync(join(data, 'yara', 'stale.yar'))).toBe(false);
    expect(existsSync(join(data, 'yara', 'notes.txt'))).toBe(false);
    expect(statSync(join(data, 'yara')).mode & 0o777).toBe(0o755);
    expect(statSync(join(data, 'yara', 'a.yar')).mode & 0o777).toBe(0o644);
    expect(stageYaraRules(join(root, 'missing'), data)).toBeNull();
  });
});
