import { resolveFamily } from './families.js';
import { describe, expect, it } from 'vitest';
import { FIXTURE_KB } from '../llm/fixture-kb.test-helper.js';
import { explainsProcessByDefault, parseVerdictsJsonl, resolveVerdicts, serializeVerdict, verdictProblems, zBinaryVerdict } from './verdicts.js';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const line = (over: Record<string, unknown>) => JSON.stringify({
  sha256: A, category: 'benign', family: null, by: 'human', producer: 'alice', explainsProcess: true, note: '', at: '2026-12-08T00:00:00Z', ...over,
});

describe('verdict store', () => {
  it('explainsProcess defaults to false, family to null', () => {
    const v = zBinaryVerdict.parse({ sha256: A, category: 'benign', by: 'image', producer: 'ubuntu-24.04', at: '2026-12-08T00:00:00Z' });
    expect(v).toMatchObject({ explainsProcess: false, family: null, note: '' });
  });

  it('parses JSONL and names the offending line', () => {
    expect(parseVerdictsJsonl(`${line({})}\n\n${line({ sha256: B })}\n`)).toHaveLength(2);
    expect(() => parseVerdictsJsonl(`${line({})}\nnot json\n`, 'v.jsonl')).toThrow(/v.jsonl:2: not JSON/);
    expect(() => parseVerdictsJsonl(line({ by: 'robot' }))).toThrow(/verdicts:1: by/);
    expect(() => parseVerdictsJsonl(line({ sha256: 'abc' }))).toThrow(/sha256/);
    expect(() => parseVerdictsJsonl(line({ at: 'yesterday' }))).toThrow(/at/);
  });

  it('later lines override earlier ones; human beats image beats model regardless of order', () => {
    const list = parseVerdictsJsonl([
      line({ category: 'tunnel', by: 'model', producer: 'qwen' }),
      line({ category: 'devtools', by: 'image', producer: 'ubuntu' }),
      line({ category: 'tunnel', by: 'model', producer: 'qwen2' }),
      line({ sha256: B, category: 'benign', by: 'image', producer: 'ubuntu' }),
      line({ sha256: B, category: 'mining', by: 'image', producer: 'debian' }),
      line({ sha256: B, category: 'benign', by: 'human', producer: 'alice' }),
      line({ sha256: B, category: 'mining', by: 'model', producer: 'qwen' }),
    ].join('\n'));
    const resolved = resolveVerdicts(list);
    expect(resolved.get(A)).toMatchObject({ category: 'devtools', by: 'image' });
    expect(resolved.get(B)).toMatchObject({ category: 'benign', by: 'human', producer: 'alice' });
    // same rank: the later line wins
    expect(resolveVerdicts(parseVerdictsJsonl([line({ producer: 'x' }), line({ producer: 'y' })].join('\n'))).get(A)?.producer).toBe('y');
  });

  it('checks categories and families against the KB', () => {
    const list = parseVerdictsJsonl([
      line({ category: 'devtools', family: 'jupyter' }),
      line({ category: 'made-up' }),
      line({ category: 'tunnel', family: 'xmrig' }),
      line({ category: 'tunnel', family: 'nope' }),
    ].join('\n'));
    const problems = verdictProblems(list, FIXTURE_KB).join('\n');
    expect(problems).toMatch(/#2.*unknown category made-up/);
    expect(problems).toMatch(/#3.*xmrig belongs to mining/);
    expect(problems).toMatch(/#4.*unknown family nope/);
    expect(problems).not.toMatch(/#1/);
  });

  it('round-trips through serializeVerdict', () => {
    const [v] = parseVerdictsJsonl(line({ note: 'ok' }));
    expect(parseVerdictsJsonl(serializeVerdict(v!))).toEqual([v]);
  });
});

describe('resolveFamily', () => {
  const kb = { families: [
    { id: 'clash', category: 'proxy_client', name: 'Clash', aliases: ['mihomo', 'clash-meta'], domains: [], goModules: [], notes: '' },
    { id: 'frp', category: 'tunnel', name: 'frp', aliases: ['frpc', 'frps'], domains: [], goModules: [], notes: '' },
  ] };
  it('matches ids and aliases case-insensitively, within a category when given', () => {
    expect(resolveFamily(kb, 'Mihomo')).toBe('clash');
    expect(resolveFamily(kb, ' clash ')).toBe('clash');
    expect(resolveFamily(kb, 'frpc', 'tunnel')).toBe('frp');
    expect(resolveFamily(kb, 'frpc', 'proxy_client')).toBeNull();
    expect(resolveFamily(kb, 'sish')).toBeNull();
    expect(resolveFamily(kb, null)).toBeNull();
  });
});

describe('explainsProcess defaults', () => {
  it('excludes argv-driven forwarders and launchers', () => {
    for (const name of ['docker-proxy', 'systemd-socket-proxyd', 'systemd-run']) expect(explainsProcessByDefault(name), name).toBe(false);
    for (const name of ['systemd-journald', 'cron', 'sshd']) expect(explainsProcessByDefault(name), name).toBe(true);
  });
});
