import type { BinaryFacts, EndpointFacts, NetnsFacts, ProcessFacts } from '../model/facts.js';
import { signatureMatchesStrict, templateErrors, compileCel, renderTemplate } from './cel.js';
import type { KbSignature, KnowledgeBase } from './format.js';
import { hostileTimingProblems } from './hostile.js';
import { referenceProblems } from './load.js';

/*
 * kb-check: every signature's positive tests must match and its negative
 * tests must not; every reference resolves; every YARA signature names a rule
 * that exists in kb/yara. Test contexts only list the fields that matter:
 * the rest is filled from neutral defaults (completeContext).
 */

export const DEFAULT_PROCESS: ProcessFacts = {
  workload: 'test:workload',
  pid: 100,
  startTicks: '1000',
  comm: 'proc',
  argv: ['proc'],
  exePath: null,
  exeSha256: null,
  exeDeleted: false,
  exeMemfd: false,
  scriptPath: null,
  libraries: [],
  ancestry: [],
  cpuSeconds: 0,
  rssBytes: 0,
  listening: [],
  remotes: [],
};

export const DEFAULT_BINARY: BinaryFacts = {
  sha256: '0'.repeat(64),
  size: 1024,
  magic: 'ELF 64-bit LSB executable',
  format: 'elf',
  elf: null,
  goBuildInfo: null,
  rustCrates: [],
  packer: { upx: false, entropy: 5, maxSectionEntropy: 6 },
  yara: [],
  tlsh: null,
  notableStrings: [],
};

export const DEFAULT_NETNS: NetnsFacts = {
  workload: 'test:workload',
  inode: '4026531992',
  interfaces: [],
  extraInterfaces: [],
  listeningCount: 0,
  establishedCount: 0,
  inboundPeers: 0,
};

export const DEFAULT_ENDPOINT: EndpointFacts = {
  address: '203.0.113.7',
  port: 443,
  protocol: 'tcp',
  names: [],
  private: false,
};

function merge<T extends object>(defaults: T, override: unknown): T {
  return { ...defaults, ...((override ?? {}) as object) };
}

/** Fills the parts of a test context the test did not spell out. */
export function completeContext(kind: KbSignature['kind'], context: Record<string, unknown>): Record<string, unknown> {
  switch (kind) {
    case 'process': {
      const binary = context['binary'];
      return { process: merge(DEFAULT_PROCESS, context['process']), binary: binary === undefined || binary === null ? null : merge(DEFAULT_BINARY, binary) };
    }
    case 'binary':
    case 'yara':
      return { binary: merge(DEFAULT_BINARY, context['binary']) };
    case 'netns':
      return { netns: merge(DEFAULT_NETNS, context['netns']) };
    case 'endpoint':
      return { endpoint: merge(DEFAULT_ENDPOINT, context['endpoint']) };
  }
}

export interface KbCheckResult {
  problems: string[];
  signatures: number;
  tests: number;
}

function yaraRuleNames(sources: Record<string, string>): Set<string> {
  const names = new Set<string>();
  for (const text of Object.values(sources)) {
    for (const m of text.matchAll(/^\s*(?:(?:private|global)\s+)*rule\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) names.add(m[1] as string);
  }
  return names;
}

function checkSignature(signature: KbSignature, rules: Set<string>, problems: string[]): number {
  const at = `signature ${signature.id}`;
  if (signature.kind === 'yara') {
    if (!rules.has(signature.match)) problems.push(`${at}: no YARA rule named ${signature.match} in kb/yara`);
  } else {
    try {
      compileCel(signature.match);
    } catch (error) {
      problems.push(`${at}: match does not parse: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
      return 0;
    }
  }
  for (const error of templateErrors(signature.detail)) problems.push(`${at}: detail ${error}`);
  let tests = 0;
  const run = (list: Array<Record<string, unknown>>, expected: boolean): void => {
    list.forEach((test, index) => {
      tests += 1;
      const context = completeContext(signature.kind, test);
      const { value, error } = signatureMatchesStrict(signature, context);
      const label = `${at}: ${expected ? 'positive' : 'negative'} test #${index + 1}`;
      if (error !== null) problems.push(`${label} failed to evaluate: ${error}`);
      else if (value !== expected) problems.push(`${label} ${expected ? 'does not match' : 'matches'}`);
      else if (expected && renderTemplate(signature.detail, context).includes('?')) {
        // A "?" is how a failing placeholder renders; a real "?" in a detail is not expected.
        problems.push(`${label}: detail has a placeholder that does not evaluate`);
      }
    });
  };
  run(signature.tests.positive, true);
  run(signature.tests.negative, false);
  return tests;
}

/**
 * Allowed explanations need identity, not names (see pipeline/fuse.ts): a signature reads names,
 * paths, argv, module paths or traffic, all chosen by the user, so for a plainly allowed
 * (non-grey) category it may only say `weak`. Strong / definite allowed evidence comes from
 * adjudicated sha256 verdicts (kb/verdicts.ts).
 */
function allowedGradeProblems(kb: KnowledgeBase): string[] {
  const categories = new Map(kb.categories.map((c) => [c.id, c]));
  const families = new Map(kb.families.map((f) => [f.id, f]));
  const problems: string[] = [];
  for (const s of kb.signatures) {
    const category = categories.get(s.category ?? families.get(s.family ?? '')?.category ?? '');
    if (category?.allowed && !category.grey && s.grade !== 'weak') {
      problems.push(`signature ${s.id}: category ${category.id} is allowed, so the grade can only be weak (got ${s.grade}); allowed explanations need content identity, not names`);
    }
  }
  return problems;
}

/**
 * A signature that names both a family and a category must agree with the family's own category
 * (as verdictProblems does for verdicts): a finding in category X carrying a family of category Y
 * shows the wrong software in the report and skews the family ranking of the finding.
 */
export function familyCategoryProblems(kb: KnowledgeBase): string[] {
  const families = new Map(kb.families.map((f) => [f.id, f]));
  const problems: string[] = [];
  for (const s of kb.signatures) {
    if (s.family === null || s.category === null) continue;
    const family = families.get(s.family);
    if (family && family.category !== s.category) {
      problems.push(`signature ${s.id}: family ${s.family} belongs to ${family.category}, not ${s.category}: give it a family of ${s.category} or no family`);
    }
  }
  return problems;
}

/** Accessors of process / path / argv data (chosen by the user): a content claim may not read them. */
const NON_CONTENT_ACCESSORS = /\b(process|procNames|sshOpts|autosshOpts|optTokens|exePath|exeSha256|scriptPath|argv|comm|ancestry|libraries|netns|endpoint|listening|remotes)\b/;

/**
 * `claim: true` makes a match count as triage's claim that the binary is a family of an allowed category (pipeline/triage.ts).
 * Names, paths and argv are the user's, so a claim may only come from the binary's own content: a `binary` / `yara` signature (its
 * subject is the binary and its context holds nothing else), of an allowed non-prohibited category, whose CEL does not name any
 * process / path / argv accessor, with at least one negative test (a claim that nothing contradicts is not checked).
 */
export function claimProblems(kb: KnowledgeBase): string[] {
  const categories = new Map(kb.categories.map((c) => [c.id, c]));
  const families = new Map(kb.families.map((f) => [f.id, f]));
  const problems: string[] = [];
  for (const s of kb.signatures) {
    if (!s.claim) continue;
    const at = `signature ${s.id}: claim`;
    if (s.kind !== 'binary' && s.kind !== 'yara') problems.push(`${at} needs kind binary or yara (the subject must be the binary), got ${s.kind}`);
    const categoryId = s.category ?? families.get(s.family ?? '')?.category ?? null;
    const category = categoryId === null ? undefined : categories.get(categoryId);
    if (!category?.allowed) problems.push(`${at} is only for allowed categories (got ${categoryId ?? 'none'})`);
    if (s.kind === 'binary' && NON_CONTENT_ACCESSORS.test(s.match.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, "''"))) {
      problems.push(`${at} reads process / path / argv data; only binary.* content may be read`);
    }
    if (s.tests.negative.length === 0) problems.push(`${at} needs at least one negative test`);
  }
  return problems;
}

export function checkKb(kb: KnowledgeBase): KbCheckResult {
  const problems = [...referenceProblems(kb), ...allowedGradeProblems(kb), ...claimProblems(kb), ...familyCategoryProblems(kb), ...hostileTimingProblems(kb.signatures, (process) => completeContext('process', { process, binary: null }))];
  const rules = yaraRuleNames(kb.yara);
  let tests = 0;
  for (const signature of kb.signatures) tests += checkSignature(signature, rules, problems);
  const used = new Set(kb.signatures.filter((s) => s.kind === 'yara').map((s) => s.match));
  for (const rule of rules) if (!used.has(rule)) problems.push(`YARA rule ${rule} is not referenced by any signature`);
  return { problems, signatures: kb.signatures.length, tests };
}
