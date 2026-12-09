import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cidrContains, domainMatches, parseAddress } from './endpoint-match.js';
import { checkKb } from './check.js';
import { evalBool, evalBoolStrict, renderTemplate, splitTemplate, templateErrors } from './cel.js';
import { defaultKbDir } from './default-dir.js';
import { KbLoadError, loadKb, readKbDir } from './load.js';

function seed(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '.'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const CATEGORY = `- id: mining
  name: 挖矿
  allowed: false
  defaultDisposition: stop
  description: d
  evidenceNeeded: e
  userNotice: u
`;
const SIGNATURE = (extra = '') => `- id: s1
  version: 1
  kind: process
  category: mining
  grade: weak
  description: d
  match: "process.comm == 'x'"
  detail: "{process.comm}"
${extra}  tests:
    positive:
      - process: { comm: x }
    negative:
      - process: { comm: y }
`;

describe('CEL wrapper', () => {
  const ctx = { process: { comm: 'frpc', argv: ['frpc', '-c', 'a.toml'], exePath: '/usr/bin/frpc', listening: [{ port: 7000, protocol: 'tcp' }] } };
  it('evaluates macros, string functions and in-lists', () => {
    expect(evalBool("process.argv.exists(a, a.endsWith('.toml'))", ctx)).toBe(true);
    expect(evalBool("process.argv.all(a, a.size() > 0)", ctx)).toBe(true);
    expect(evalBool("process.argv.filter(a, a.startsWith('-')).size() == 1", ctx)).toBe(true);
    expect(evalBool("process.comm.matches('^frp[cs]$')", ctx)).toBe(true);
    expect(evalBool('process.listening.exists(l, l.port in [7000, 7500])', ctx)).toBe(true);
    expect(evalBool("process.argv.exists(a, a.contains('zzz'))", ctx)).toBe(false);
  });
  it('provides procNames and basename', () => {
    expect(evalBool("'frpc' in procNames(process)", ctx)).toBe(true);
    expect(evalBool("basename('/a/b/c (deleted)') == 'c'", {})).toBe(true);
  });
  it('treats evaluation errors as no match, strict mode reports them', () => {
    expect(evalBool('process.missing == 1', ctx)).toBe(false);
    expect(evalBoolStrict('process.missing == 1', ctx).error).toMatch(/missing/);
    expect(evalBoolStrict('1 + 1', {}).error).toMatch(/bool/);
    expect(() => evalBoolStrict('((', {})).not.toThrow();
  });
  it('renders detail templates, with braces inside strings and failing placeholders', () => {
    expect(renderTemplate('进程 {process.comm} 参数 {process.argv}', ctx)).toBe('进程 frpc 参数 frpc, -c, a.toml');
    expect(renderTemplate("{'}' + process.comm}", ctx)).toBe('}frpc');
    expect(renderTemplate('{process.nope}', ctx)).toBe('?');
    expect(splitTemplate('a {b} c')).toEqual([{ literal: 'a ' }, { expr: 'b' }, { literal: ' c' }]);
    expect(templateErrors('{(}')).toHaveLength(1);
  });
});

describe('endpoint matching', () => {
  it('matches domains and subdomains only', () => {
    expect(domainMatches('wandb.ai', 'api.wandb.ai')).toBe(true);
    expect(domainMatches('wandb.ai', 'notwandb.ai')).toBe(false);
  });
  it('matches IPv4 and IPv6 CIDRs', () => {
    expect(cidrContains('198.18.0.0/15', '198.19.255.1')).toBe(true);
    expect(cidrContains('198.18.0.0/15', '198.20.0.1')).toBe(false);
    expect(cidrContains('2001:db8::/32', '2001:db8:1::1')).toBe(true);
    expect(cidrContains('2001:db8::/32', '10.0.0.1')).toBe(false);
    expect(parseAddress('::ffff:1.2.3.4')).toEqual(parseAddress('1.2.3.4'));
  });
});

describe('loader and checker', () => {
  it('loads a valid directory and versions it by content', () => {
    const a = seed({ 'categories.yaml': CATEGORY, 'signatures/a.yaml': SIGNATURE() });
    const b = seed({ 'categories.yaml': CATEGORY, 'signatures/a.yaml': SIGNATURE() });
    const c = seed({ 'categories.yaml': CATEGORY, 'signatures/a.yaml': SIGNATURE().replace('weak', 'strong') });
    expect(loadKb(a).kb.version).toBe(loadKb(b).kb.version);
    expect(loadKb(a).kb.version).not.toBe(loadKb(c).kb.version);
    expect(checkKb(loadKb(a).kb).problems).toEqual([]);
  });
  it('reports schema errors, duplicates and unresolved references', () => {
    const bad = seed({ 'categories.yaml': CATEGORY + CATEGORY, 'signatures/a.yaml': SIGNATURE('  family: nope\n').replace('category: mining', 'category: ghost').replace('grade: weak', 'grade: huge') });
    const { problems } = readKbDir(bad);
    expect(problems.join('\n')).toMatch(/duplicate category id mining/);
    expect(problems.join('\n')).toMatch(/grade/);
    const refs = seed({ 'categories.yaml': CATEGORY, 'signatures/a.yaml': SIGNATURE('  family: nope\n') });
    expect(() => loadKb(refs)).toThrow(KbLoadError);
    expect(() => loadKb(refs)).toThrow(/unknown family nope/);
  });
  it('fails checks: wrong tests, missing YARA rule, bad detail', () => {
    const dir = seed({
      'categories.yaml': CATEGORY,
      'signatures/a.yaml': SIGNATURE().replace('comm: y', 'comm: x'),
      'signatures/b.yaml': `- id: y1
  kind: yara
  category: mining
  grade: strong
  description: d
  match: nb_missing
  detail: "{(}"
  version: 1
  tests: { positive: [ { binary: { yara: [nb_missing] } } ] }
`,
      'yara/r.yar': 'rule nb_unused { condition: true }\n',
    });
    const text = checkKb(readKbDir(dir).kb).problems.join('\n');
    expect(text).toMatch(/s1: negative test #1 matches/);
    expect(text).toMatch(/no YARA rule named nb_missing/);
    expect(text).toMatch(/detail \{\(\}/);
    expect(text).toMatch(/nb_unused is not referenced/);
  });
  it('rejects allowed-category signatures above weak (directly or via family); grey categories may be higher', () => {
    const allowed = (id: string, grey: boolean) => `- id: ${id}
  name: n
  allowed: true
  grey: ${grey}
  defaultDisposition: ignore
  description: d
  evidenceNeeded: e
  userNotice: u
`;
    const sig = (id: string, target: string, grade: string) => `- id: ${id}
  version: 1
  kind: process
  ${target}
  grade: ${grade}
  description: d
  match: "process.comm == 'x'"
  detail: "{process.comm}"
  tests:
    positive:
      - process: { comm: x }
`;
    const dir = seed({
      'categories.yaml': `${CATEGORY}${allowed('devtools', false)}${allowed('ide_tunnel', true)}`,
      'families.yaml': '- id: jupyter\n  category: devtools\n  name: Jupyter\n',
      'signatures/a.yaml': [
        sig('direct-strong', 'category: devtools', 'strong'),
        sig('via-family-definite', 'family: jupyter', 'definite'),
        sig('direct-weak', 'category: devtools', 'weak'),
        sig('grey-strong', 'category: ide_tunnel', 'strong'),
        sig('prohibited-strong', 'category: mining', 'strong'),
      ].join(''),
    });
    const text = checkKb(readKbDir(dir).kb).problems.join('\n');
    expect(text).toMatch(/direct-strong: category devtools is allowed/);
    expect(text).toMatch(/via-family-definite: category devtools is allowed/);
    expect(text).not.toMatch(/direct-weak|grey-strong|prohibited-strong/);
  });
  it('claim: true is only for binary / yara signatures of an allowed category that read nothing but the binary', () => {
    const allowed = `- id: devtools
  name: n
  allowed: true
  defaultDisposition: ignore
  description: d
  evidenceNeeded: e
  userNotice: u
`;
    const sig = (id: string, kind: string, category: string, match: string, negative = true, claim = true) => `- id: ${id}
  version: 1
  kind: ${kind}
  category: ${category}
  grade: weak
  claim: ${claim}
  description: d
  match: "${match}"
  detail: x
  tests:
    positive:
      - ${kind === 'process' ? 'process: { comm: x }' : "binary: { notableStrings: ['a', 'b'] }"}
${negative ? `    negative:\n      - ${kind === 'process' ? 'process: { comm: y }' : 'binary: { notableStrings: [] }'}\n` : ''}`;
    const dir = seed({
      'categories.yaml': `${CATEGORY}${allowed}`,
      'signatures/a.yaml': [
        sig('ok', 'binary', 'devtools', "binary.notableStrings.exists(s, s == 'a')"),
        sig('on-process', 'process', 'devtools', "process.comm == 'x'"),
        sig('prohibited', 'binary', 'mining', "binary.notableStrings.exists(s, s == 'a')"),
        sig('reads-path', 'binary', 'devtools', "binary.notableStrings.exists(s, s == 'a') || process.exePath == 'x'"),
        sig('no-negative', 'binary', 'devtools', "binary.notableStrings.exists(s, s == 'a')", false),
        sig('no-claim', 'process', 'devtools', "process.comm == 'x'", true, false),
        sig('mentions-in-string', 'binary', 'devtools', "binary.notableStrings.exists(s, s == 'a' || s == 'process argv')"),
      ].join(''),
    });
    const problems = checkKb(readKbDir(dir).kb).problems.filter((p) => p.includes('claim'));
    const text = problems.join('\n');
    expect(text).toMatch(/on-process: claim needs kind binary or yara/);
    expect(text).toMatch(/prohibited: claim is only for allowed categories/);
    expect(text).toMatch(/reads-path: claim reads process \/ path \/ argv data/);
    expect(text).toMatch(/no-negative: claim needs at least one negative test/);
    expect(text).not.toMatch(/\bok:|no-claim|mentions-in-string/);
  });

  it('the shipped seed passes kb-check and has the expected shape', () => {
    const { kb, problems } = readKbDir(defaultKbDir());
    expect(problems).toEqual([]);
    const result = checkKb(kb);
    expect(result.problems).toEqual([]);
    expect(kb.categories.map((c) => c.id)).toEqual(expect.arrayContaining(['tracking', 'devtools', 'sources', 'ide_tunnel', 'sync_relay', 'mesh_vpn', 'tunnel', 'proxy_client', 'proxy_service', 'mining', 'attack', 'p2p', 'tor']));
    expect(kb.families.length).toBeGreaterThanOrEqual(60);
    expect(kb.signatures.filter((s) => s.kind === 'yara').length).toBeGreaterThanOrEqual(5);
    for (const id of ['tailscale', 'frp', 'xmrig', 'wandb', 'one-api', 'qbittorrent', 'tor', 'ai-coding-agents']) {
      expect(kb.families.some((f) => f.id === id)).toBe(true);
    }
  });
  it('no signature fires on a bare high listening port', () => {
    const { kb } = readKbDir(defaultKbDir());
    for (const port of [20000, 33333, 41000, 52000, 8080]) {
      const context = { process: { comm: 'node', argv: ['node'], exePath: null, listening: [{ protocol: 'tcp', address: '127.0.0.1', port }], remotes: [] }, binary: null };
      const fired = kb.signatures.filter((s) => s.kind === 'process' && evalBool(s.match, context)).map((s) => s.id);
      expect(fired).toEqual([]);
    }
  });
});
