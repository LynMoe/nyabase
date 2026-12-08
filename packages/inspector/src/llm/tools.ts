import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isIP } from 'node:net';
import type { KnowledgeBase } from '../kb/format.js';
import type { BinaryFacts, NetnsFacts, ProcessFacts } from '../model/facts.js';
import { InvestigationTool } from './contract.js';
import type { ToolDefinition } from './client.js';
import { clip } from './bundle.js';

/*
 * Read-only investigation tools over an in-memory snapshot. The model never
 * touches a host: everything here reads facts the inspector already holds
 * (plus, for binary_strings, an artifact file under a directory we control).
 * Results are JSON, capped in size; every workload-controlled string is clipped.
 */

export interface InvestigationContext {
  workload: string;
  processes: ProcessFacts[];
  netns: NetnsFacts[];
  /** BinaryFacts by sha256. */
  binaries: Record<string, BinaryFacts>;
  kb: KnowledgeBase;
  /** Directory holding `<sha256>` files for binary_strings. */
  artifactsDir?: string;
}

export const MAX_TOOL_RESULT_BYTES = 6000;
export const MAX_REGEX_LENGTH = 200;
export const MAX_STRING_MATCHES = 40;
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MIN_STRING_LENGTH = 6;
const MAX_STRING_LENGTH = 300;
const STRINGS_BUDGET_MS = 1500;

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  tool(InvestigationTool.KbSearch, '在知识库里按关键词搜索类别、软件家族与端点情报（域名/网段）。', {
    query: { type: 'string', description: '关键词，如 "frp"、"stratum"、"tailscale"' },
  }, ['query']),
  tool(InvestigationTool.BinaryFacts, '按 sha256 取一个二进制的静态事实（格式、Go buildinfo、依赖库、YARA 命中、显著字符串等）。', {
    sha256: { type: 'string', description: '64 位十六进制 sha256' },
  }, ['sha256']),
  tool(InvestigationTool.BinaryStrings, '在二进制的可打印字符串里用正则搜索，返回至多 40 条匹配。', {
    sha256: { type: 'string' },
    pattern: { type: 'string', description: `JavaScript 正则（不超过 ${MAX_REGEX_LENGTH} 字符，不支持反向引用与嵌套量词），如 "stratum\\+tcp"` },
  }, ['sha256', 'pattern']),
  tool(InvestigationTool.ProcessDetail, '同一工作负载里一个进程的详情：命令行、套接字、祖先。', {
    pid: { type: 'integer' },
  }, ['pid']),
  tool(InvestigationTool.NetnsDetail, '该工作负载的网络命名空间：网卡与套接字摘要。', {}, []),
  tool(InvestigationTool.EndpointLookup, '查一个远端地址或域名：知识库端点情报，以及该工作负载里谁连了它。', {
    address: { type: 'string', description: 'IP 或域名' },
  }, ['address']),
];

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[]): ToolDefinition {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } };
}

export interface ToolOutcome {
  /** JSON text sent back to the model. */
  content: string;
  error: string | null;
}

export async function executeTool(ctx: InvestigationContext, name: string, rawArguments: string): Promise<ToolOutcome> {
  let args: Record<string, unknown>;
  try {
    const parsed: unknown = rawArguments.trim() === '' ? {} : JSON.parse(rawArguments);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
    args = parsed as Record<string, unknown>;
  } catch {
    return fail('arguments are not a JSON object');
  }
  try {
    switch (name) {
      case InvestigationTool.KbSearch: return ok(kbSearch(ctx, str(args.query)));
      case InvestigationTool.BinaryFacts: return ok(binaryFacts(ctx, str(args.sha256)));
      case InvestigationTool.BinaryStrings: return ok(binaryStrings(ctx, str(args.sha256), str(args.pattern)));
      case InvestigationTool.ProcessDetail: return ok(processDetail(ctx, Number(args.pid)));
      case InvestigationTool.NetnsDetail: return ok(netnsDetail(ctx));
      case InvestigationTool.EndpointLookup: return ok(endpointLookup(ctx, str(args.address)));
      default: return fail(`unknown tool ${clip(name, 40)}`);
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'tool failed');
  }
}

function str(value: unknown): string {
  if (typeof value !== 'string' || value === '') throw new Error('missing string argument');
  return value;
}

function fail(message: string): ToolOutcome {
  return { content: JSON.stringify({ error: message }), error: message };
}

function ok(value: unknown): ToolOutcome {
  let text = JSON.stringify(value);
  if (Buffer.byteLength(text) > MAX_TOOL_RESULT_BYTES) {
    text = JSON.stringify({ truncated: true, partial: text.slice(0, MAX_TOOL_RESULT_BYTES - 200) });
  }
  return { content: text, error: null };
}

function kbSearch(ctx: InvestigationContext, query: string): unknown {
  const q = query.toLowerCase();
  const has = (...fields: Array<string | string[]>) => fields.flat().some((f) => f.toLowerCase().includes(q));
  return {
    categories: ctx.kb.categories.filter((c) => has(c.id, c.name, c.description)).slice(0, 8)
      .map((c) => ({ id: c.id, name: c.name, allowed: c.allowed, grey: c.grey, evidenceNeeded: c.evidenceNeeded })),
    families: ctx.kb.families.filter((f) => has(f.id, f.name, f.aliases, f.domains, f.goModules, f.notes)).slice(0, 8)
      .map((f) => ({ id: f.id, category: f.category, name: f.name, domains: f.domains.slice(0, 6), goModules: f.goModules.slice(0, 6), notes: clip(f.notes, 200) })),
    endpoints: ctx.kb.endpoints.filter((e) => has(e.value, e.note)).slice(0, 8)
      .map((e) => ({ kind: e.kind, value: e.value, family: e.family, category: e.category })),
  };
}

function binaryFacts(ctx: InvestigationContext, sha: string): unknown {
  const facts = ctx.binaries[sha.toLowerCase()];
  if (!facts) return { found: false };
  return {
    found: true,
    sha256: facts.sha256,
    size: facts.size,
    magic: clip(facts.magic),
    format: facts.format,
    elf: facts.elf && {
      machine: facts.elf.machine, static: facts.elf.static, stripped: facts.elf.stripped,
      interpreter: facts.elf.interpreter, needed: facts.elf.needed.slice(0, 30).map((s) => clip(s, 100)),
    },
    goBuildInfo: facts.goBuildInfo && {
      goVersion: facts.goBuildInfo.goVersion,
      path: clip(facts.goBuildInfo.path),
      mainModule: clip(facts.goBuildInfo.mainModule),
      deps: facts.goBuildInfo.deps.slice(0, 40).map((s) => clip(s, 120)),
    },
    rustCrates: facts.rustCrates.slice(0, 30).map((s) => clip(s, 80)),
    packer: facts.packer,
    yara: facts.yara.slice(0, 20),
    notableStrings: facts.notableStrings.slice(0, 40).map((s) => clip(s, 200)),
  };
}

function processDetail(ctx: InvestigationContext, pid: number): unknown {
  const p = ctx.processes.find((x) => x.pid === pid);
  if (!p) return { found: false };
  return {
    found: true,
    pid: p.pid, comm: clip(p.comm), argv: p.argv.slice(0, 40).map((s) => clip(s)),
    exePath: p.exePath && clip(p.exePath), exeSha256: p.exeSha256, exeDeleted: p.exeDeleted, exeMemfd: p.exeMemfd,
    scriptPath: p.scriptPath && clip(p.scriptPath),
    libraries: p.libraries.slice(0, 30).map((s) => clip(s)),
    ancestry: p.ancestry.slice(0, 12).map((s) => clip(s, 60)),
    cpuSeconds: p.cpuSeconds, rssBytes: p.rssBytes,
    listening: p.listening.slice(0, 30), remotes: p.remotes.slice(0, 40),
  };
}

function netnsDetail(ctx: InvestigationContext): unknown {
  return {
    namespaces: ctx.netns.slice(0, 8).map((n) => ({
      inode: n.inode,
      interfaces: n.interfaces.slice(0, 20).map((i) => ({ name: clip(i.name, 40), rxBytes: i.rxBytes, txBytes: i.txBytes })),
      extraInterfaces: n.extraInterfaces.slice(0, 20).map((s) => clip(s, 40)),
      listeningCount: n.listeningCount, establishedCount: n.establishedCount, inboundPeers: n.inboundPeers,
    })),
  };
}

function endpointLookup(ctx: InvestigationContext, address: string): unknown {
  const target = address.toLowerCase();
  const matches: Array<Record<string, unknown>> = [];
  for (const e of ctx.kb.endpoints) {
    const hit = e.kind === 'domain'
      ? target === e.value.toLowerCase() || target.endsWith(`.${e.value.toLowerCase()}`)
      : cidrContains(e.value, address);
    if (hit) matches.push({ kind: e.kind, value: e.value, family: e.family, category: e.category, note: clip(e.note, 150) });
  }
  const families = ctx.kb.families
    .filter((f) => f.domains.some((d) => target === d.toLowerCase() || target.endsWith(`.${d.toLowerCase()}`)))
    .map((f) => ({ id: f.id, category: f.category }));
  const connectedBy = ctx.processes
    .filter((p) => p.remotes.some((r) => r.address.toLowerCase() === target))
    .slice(0, 10).map((p) => ({ pid: p.pid, comm: clip(p.comm, 60) }));
  return { address: clip(address, 100), isIp: isIP(address) !== 0, kbEndpoints: matches.slice(0, 10), families, connectedBy };
}

/** Parses an IPv4 / IPv6 literal into a bit width and integer value. */
function ipToBig(text: string): { bits: 32 | 128; value: bigint } | null {
  const family = isIP(text);
  if (family === 4) {
    return { bits: 32, value: text.split('.').reduce((acc, part) => (acc << 8n) | BigInt(part), 0n) };
  }
  if (family !== 6) return null;
  let address = text.split('%')[0]!;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (v4) {
    const n = ipToBig(v4[1]!)!.value;
    address = address.slice(0, address.length - v4[1]!.length) + `${(n >> 16n).toString(16)}:${(n & 0xffffn).toString(16)}`;
  }
  const [head, tail] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail === undefined ? [] : tail ? tail.split(':') : [];
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array<string>(Math.max(0, fill)).fill('0'), ...right];
  if (groups.length !== 8) return null;
  return { bits: 128, value: groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g || '0', 16)), 0n) };
}

export function cidrContains(cidr: string, address: string): boolean {
  const [net, lengthText] = cidr.split('/');
  const a = ipToBig(address);
  const n = ipToBig(net ?? '');
  if (!a || !n || a.bits !== n.bits) return false;
  const length = lengthText === undefined ? n.bits : Number(lengthText);
  if (!Number.isInteger(length) || length < 0 || length > n.bits) return false;
  const shift = BigInt(n.bits - length);
  return a.value >> shift === n.value >> shift;
}

/** Heuristic refusal of patterns prone to catastrophic backtracking. */
export function checkRegexSafe(pattern: string): void {
  if (pattern.length > MAX_REGEX_LENGTH) throw new Error(`pattern longer than ${MAX_REGEX_LENGTH} characters`);
  if (/\\[1-9]|\\k</.test(pattern)) throw new Error('backreferences are not allowed');
  if (/\(\?<?[=!]/.test(pattern)) throw new Error('lookaround is not allowed');
  // a quantified group that itself contains a quantifier or an alternation: (a+)+  (a|b)*  (.*)*
  const groups = /\(([^()]*)\)\s*([*+]|\{\d*,\d*\})/g;
  for (let m = groups.exec(pattern); m !== null; m = groups.exec(pattern)) {
    if (/[*+]|\{\d*,\d*\}|\|/.test(m[1]!)) throw new Error('nested quantifiers are not allowed');
  }
  if (/\(.*\(.*\).*[*+].*\)\s*[*+{]/.test(pattern)) throw new Error('nested quantifiers are not allowed');
}

function compileRegex(pattern: string): RegExp {
  checkRegexSafe(pattern);
  try {
    return new RegExp(pattern, 'i');
  } catch {
    throw new Error('invalid regular expression');
  }
}

/** Printable ASCII runs of at least MIN_STRING_LENGTH, each capped. */
export function* printableStrings(buffer: Buffer): Generator<string> {
  let start = -1;
  for (let i = 0; i <= buffer.length; i++) {
    const c = i < buffer.length ? buffer[i]! : 0;
    const printable = c >= 0x20 && c < 0x7f;
    if (printable && start === -1) start = i;
    if ((!printable || i - start >= MAX_STRING_LENGTH) && start !== -1) {
      if (i - start >= MIN_STRING_LENGTH) yield buffer.toString('latin1', start, i);
      start = printable ? i : -1;
    }
  }
}

function binaryStrings(ctx: InvestigationContext, sha: string, pattern: string): unknown {
  if (!/^[0-9a-f]{64}$/i.test(sha)) throw new Error('sha256 must be 64 hex characters');
  if (!ctx.artifactsDir) return { found: false, reason: 'no artifacts available' };
  const regex = compileRegex(pattern);
  const path = join(ctx.artifactsDir, sha.toLowerCase());
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return { found: false, reason: 'artifact not present' };
  }
  const length = Math.min(size, MAX_ARTIFACT_BYTES);
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buffer, 0, length, 0);
  } finally {
    closeSync(fd);
  }
  const deadline = Date.now() + STRINGS_BUDGET_MS;
  const matches: string[] = [];
  let scanned = 0;
  let timedOut = false;
  for (const s of printableStrings(buffer)) {
    scanned++;
    if (regex.test(s)) {
      matches.push(clip(s, 200));
      if (matches.length >= MAX_STRING_MATCHES) break;
    }
    if ((scanned & 255) === 0 && Date.now() > deadline) { timedOut = true; break; }
  }
  return { found: true, scannedStrings: scanned, matches, capped: matches.length >= MAX_STRING_MATCHES, timedOut, truncatedFile: size > length };
}
