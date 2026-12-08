import { describe, expect, it } from 'vitest';
import { Rng, goBinary, makeBinary, makeProcess, sha } from '../eval/synthetic-builders.js';
import { buildGroups, groupKeyOf, INCOMPLETE_FACTS_SCORE, OVERSIZED_UNHASHED_SCORE } from './groups.js';
import { SENSOR_HASH_CAP_BYTES, isInterpreter, isInvestigableGroup, scriptPathOf } from './extract.js';

const r = new Rng(7);
const input = (processes: ReturnType<typeof makeProcess>[], binaries = new Map<string, ReturnType<typeof makeBinary>>()) => ({
  processes, weakEvidenceOf: () => [], binaries, netns: [], isAllowed: () => false,
});

describe('undecided groups', () => {
  it('scores an executable over the hash cap to the top, ahead of busy processes', () => {
    const big = makeProcess(r, { comm: 'frpc', argv: ['frpc'], exeSha256: null, exeSize: SENSOR_HASH_CAP_BYTES + 1 });
    const busy = makeProcess(r, { comm: 'tool', argv: ['tool'], exeMemfd: true, exeDeleted: true, cpuSeconds: 99999, remotes: [{ protocol: 'tcp', address: '203.0.113.5', port: 443, state: 'ESTABLISHED' }] });
    const [first] = buildGroups(input([busy, big]));
    expect(first?.noHash).toBe(true);
    expect(first?.score).toBeGreaterThanOrEqual(OVERSIZED_UNHASHED_SCORE);
    expect(first?.reasons.join()).toMatch(/hash cap/);
    // unknown size or under the cap with no hash (unreadable) is not the signal
    const unreadable = makeProcess(r, { comm: 'x', argv: ['x'], exeSha256: null, exeSize: 100 });
    expect(buildGroups(input([unreadable]))[0]?.score).toBe(0);
  });

  it('raises the score of a binary with incomplete facts, without evidence', () => {
    const p = makeProcess(r, { comm: 'tool', argv: ['tool'] });
    const complete = makeBinary(p.exeSha256 as string);
    const cut = makeBinary(p.exeSha256 as string, { incomplete: ['strings', 'yara'] });
    expect(buildGroups(input([p], new Map([[complete.sha256, complete]])))[0]?.score).toBe(0);
    const group = buildGroups(input([p], new Map([[cut.sha256, cut]])))[0];
    expect(group?.score).toBe(INCOMPLETE_FACTS_SCORE);
    expect(group?.reasons.join()).toMatch(/incomplete: strings, yara/);
    expect(group?.weakEvidence).toEqual([]);
  });

  it('takes at most one representative per workload', () => {
    const exe = sha('shared');
    const loud = (workload: string, pid: number) => makeProcess(r, { comm: 'tool', argv: ['tool', `--crafted${pid}`], exeSha256: exe, workload, pid, exeMemfd: true });
    const mine = [1, 2, 3, 4].map((pid) => loud('nyabase:mallory', pid));
    const other = makeProcess(r, { comm: 'tool', argv: ['tool'], exeSha256: exe, workload: 'nyabase:alice', pid: 9 });
    const [group] = buildGroups(input([...mine, other]));
    expect(group?.representatives.map((p) => p.workload).sort()).toEqual(['nyabase:alice', 'nyabase:mallory']);
  });
});

describe('interpreter decided by name and facts', () => {
  const python = makeProcess(r, { comm: 'python3', argv: ['python3', 'x.py'], exePath: '/home/u/bin/python3', scriptPath: 'x.py' });
  it('treats a Go binary or a YARA hit named python3 as a plain binary', () => {
    const go = goBinary(python.exeSha256 as string, 'github.com/fatedier/frp/cmd/frpc', []);
    const yara = makeBinary(python.exeSha256 as string, { yara: ['frp_client'] });
    const plain = makeBinary(python.exeSha256 as string);
    for (const binary of [go, yara]) {
      expect(isInterpreter(python.exePath, python.argv, binary)).toBe(false);
      expect(scriptPathOf(python.exePath, python.argv, binary)).toBeNull();
      const group = groupKeyOf(python, binary);
      expect(group).toMatchObject({ key: python.exeSha256, interpreter: false });
      const [g] = buildGroups(input([python], new Map([[binary.sha256, binary]])));
      expect(isInvestigableGroup(g as NonNullable<typeof g>)).toBe(true);
    }
    expect(isInterpreter(python.exePath, python.argv, plain)).toBe(true);
    const [g] = buildGroups(input([python], new Map([[plain.sha256, plain]])));
    expect(isInvestigableGroup(g as NonNullable<typeof g>)).toBe(false);
  });

  it('knows more interpreters', () => {
    for (const exe of ['/bin/zsh', '/bin/busybox', '/usr/bin/bun', '/usr/bin/deno', '/usr/bin/php8.3', '/usr/bin/lua5.4', '/usr/bin/luajit', '/lib64/ld-linux-x86-64.so.2', '/usr/bin/ruby3.2']) {
      expect(isInterpreter(exe, [exe]), exe).toBe(true);
    }
    expect(isInterpreter('/usr/bin/frpc', ['frpc'])).toBe(false);
    expect(scriptPathOf('/lib64/ld-linux-x86-64.so.2', ['ld.so', '--library-path', '/x', '/tmp/payload', 'a'])).toBe('/tmp/payload');
  });
});
