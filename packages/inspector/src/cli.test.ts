import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArgs } from './cli-args.js';
import { COMMANDS, main } from './cli.js';
import { scriptPathOf } from './pipeline/extract.js';

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t) } };
}

describe('cli', () => {
  it('parses options in both forms and rejects unknown ones', () => {
    const args = parseArgs(['--a', '1', '--b=2', '--flag', 'pos'], { a: 'string', b: 'string', flag: 'boolean' });
    expect(args.options.get('a')).toBe('1');
    expect(args.options.get('b')).toBe('2');
    expect(args.options.get('flag')).toBe(true);
    expect(args.positional).toEqual(['pos']);
    expect(() => parseArgs(['--x'], {})).toThrow(/unknown option/);
    expect(() => parseArgs(['--a'], { a: 'string' })).toThrow(/needs a value/);
  });
  it('kb-check passes on the seed', async () => {
    const { io: i, out } = io();
    expect(await main(['kb-check'], i)).toBe(0);
    expect(out[0]).toMatch(/ok:/);
  });
  it('analyze writes the report files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'analyze-'));
    const fx = join(__dirname, '__fixtures__');
    const { io: i, out } = io();
    const code = await main(['analyze', '--snapshot', join(fx, 'snapshot-small.json'), '--facts-dir', join(fx, 'facts'), '--inventory', join(fx, 'inventory.json'), '--out', dir], i);
    expect(code).toBe(0);
    for (const f of ['report.json', 'report.md', 'findings.json', 'evidence.json']) expect(existsSync(join(dir, f))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')).counts.workloads).toBe(3);
    expect(out[0]).toMatch(/3 workloads/);
  });
  it('reports usage errors and unknown commands', async () => {
    const a = io();
    expect(await main(['analyze'], a.io)).toBe(2);
    expect(a.err.join('\n')).toMatch(/missing --snapshot/);
    expect(await main(['nope'], io().io)).toBe(2);
    expect(Object.keys(COMMANDS)).toEqual(['analyze', 'kb-check', 'investigate', 'eval', 'eval-cases', 'serve', 'archive', 'image-verdicts']);
  });
});

describe('interpreter detection', () => {
  it('finds the script of common interpreters', () => {
    expect(scriptPathOf('/usr/bin/python3.11', ['python3', '-u', 'train.py', '--x'])).toBe('train.py');
    expect(scriptPathOf('/usr/bin/python3', ['python3', '-m', 'http.server'])).toBeNull();
    expect(scriptPathOf('/usr/bin/python3', ['python3', '-c', 'print(1)'])).toBeNull();
    expect(scriptPathOf('/usr/bin/node', ['node', '--require', 'x.js', 'app.js'])).toBe('app.js');
    expect(scriptPathOf('/usr/bin/bash', ['bash', '/opt/run.sh'])).toBe('/opt/run.sh');
    expect(scriptPathOf('/usr/bin/java', ['java', '-Xmx1g', '-jar', 'app.jar'])).toBe('app.jar');
    expect(scriptPathOf('/usr/local/bin/frpc', ['frpc', '-c', 'x.toml'])).toBeNull();
    expect(scriptPathOf(null, ['perl', 'x.pl'])).toBe('x.pl');
  });
});
