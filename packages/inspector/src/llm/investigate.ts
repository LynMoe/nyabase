import type { KnowledgeBase } from '../kb/format.js';
import { resolveFamily } from '../kb/families.js';
import { BENIGN_CATEGORY, modelVerdict, type BinaryVerdict } from '../kb/verdicts.js';
import type { UndecidedGroup } from '../pipeline/groups.js';
import type { ChatClient, ChatMessage, ChatResult } from './client.js';
import { ChatError, extractLastJsonObject } from './client.js';
import {
  INVESTIGATION_MAX_SECONDS,
  INVESTIGATION_MAX_TOOL_CALLS,
  zInvestigationVerdict,
  type InvestigationVerdict,
} from './contract.js';
import {
  buildSystemPrompt, buildUserMessage, FINAL_ANSWER_REQUEST, repairMessage, verdictJsonSchema,
} from './prompt.js';
import { capBundle, prefetchBinaryEvidence, type EvidenceBundle } from './bundle.js';
import { executeTool, TOOL_DEFINITIONS, type InvestigationContext } from './tools.js';

/*
 * The investigation loop: system + bundle -> tool calls -> final verdict,
 * validated with zod, one repair attempt. Failures never throw: the result
 * carries `verdict: null` and the trace says why.
 */

export interface ToolTrace {
  name: string;
  arguments: string;
  resultBytes: number;
  error: string | null;
}

export interface InvestigationTrace {
  model: string;
  outcome: 'verdict' | 'invalid' | 'error' | 'timeout';
  toolCalls: ToolTrace[];
  requests: number;
  promptTokens: number;
  /** Part of promptTokens served from the gateway's prefix cache (absent in traces stored before p4). */
  cachedTokens?: number;
  completionTokens: number;
  reasoningTokens: number;
  /** Whole investigation wall time. */
  latencyMs: number;
  /** The first final answer already parsed and validated. */
  jsonValid: boolean;
  repaired: boolean;
  /** At least one request was accepted with response_format json_schema. */
  structured: boolean;
  errors: string[];
}

export interface InvestigationResult {
  verdict: InvestigationVerdict | null;
  trace: InvestigationTrace;
}

export interface InvestigateOptions {
  client: ChatClient;
  model: string;
  kb: KnowledgeBase;
  /** Output of `buildGroupBundle`, or a stored case bundle. */
  bundle: Record<string, unknown>;
  context: InvestigationContext;
  maxToolCalls?: number;
  maxSeconds?: number;
}

function parseVerdict(text: string | null): { verdict: InvestigationVerdict } | { problem: string } {
  if (text === null || text.trim() === '') return { problem: '空回复' };
  let raw: unknown;
  try {
    raw = extractLastJsonObject(text);
  } catch {
    return { problem: '没有找到 JSON 对象' };
  }
  const parsed = zInvestigationVerdict.safeParse(raw);
  if (parsed.success) return { verdict: parsed.data };
  const issue = parsed.error.issues[0];
  return { problem: `${issue?.path.join('.') || '根'}: ${issue?.message ?? '格式错误'}` };
}

/**
 * The bundle as sent: the subject's binary facts (summary + notable strings) are put in up front, so the model
 * does not spend a tool round on `binary_facts`. Works on a copy; bundles stored by older prompt versions are
 * brought up to date from the case's facts. Without facts for the subject's sha256 the bundle is sent as is.
 */
export function withPrefetch(bundle: Record<string, unknown>, context: InvestigationContext): EvidenceBundle {
  const copy = structuredClone(bundle) as unknown as EvidenceBundle;
  const sha = copy.trusted?.sha256;
  const facts = typeof sha === 'string' ? context.binaries[sha] : undefined;
  if (!facts || typeof copy.untrusted !== 'object' || copy.untrusted === null) return copy;
  return capBundle(prefetchBinaryEvidence(copy, facts));
}

export async function investigate(options: InvestigateOptions): Promise<InvestigationResult> {
  const started = Date.now();
  const maxCalls = options.maxToolCalls ?? INVESTIGATION_MAX_TOOL_CALLS;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), (options.maxSeconds ?? INVESTIGATION_MAX_SECONDS) * 1000);
  const trace: InvestigationTrace = {
    model: options.model, outcome: 'error', toolCalls: [], requests: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0,
    reasoningTokens: 0, latencyMs: 0, jsonValid: false, repaired: false, structured: false, errors: [],
  };
  const messages: ChatMessage[] = [
    { role: 'system', content: buildSystemPrompt(options.kb) },
    { role: 'user', content: buildUserMessage(withPrefetch(options.bundle, options.context)) },
  ];
  const schema = { name: 'investigation_verdict', schema: verdictJsonSchema() };
  const send = async (withTools: boolean): Promise<ChatResult | null> => {
    trace.requests++;
    try {
      const result = await options.client.chat({
        model: options.model, messages, signal: abort.signal,
        ...(withTools ? { tools: TOOL_DEFINITIONS } : { jsonSchema: schema }),
      });
      trace.promptTokens += result.usage.promptTokens;
      trace.cachedTokens = (trace.cachedTokens ?? 0) + result.usage.cachedTokens;
      trace.completionTokens += result.usage.completionTokens;
      trace.reasoningTokens += result.usage.reasoningTokens;
      trace.structured ||= result.structured;
      return result;
    } catch (error) {
      if (abort.signal.aborted) trace.outcome = 'timeout';
      trace.errors.push(error instanceof ChatError ? error.message : 'request failed');
      return null;
    }
  };

  let verdict: InvestigationVerdict | null = null;
  try {
    let answer: string | null = null;
    let answered = false;
    while (!answered) {
      const exhausted = trace.toolCalls.length >= maxCalls;
      if (exhausted) messages.push({ role: 'user', content: FINAL_ANSWER_REQUEST });
      const result = await send(!exhausted);
      if (!result) break;
      messages.push(result.message);
      const calls = result.message.tool_calls ?? [];
      if (calls.length === 0 || exhausted) {
        answer = result.message.content;
        answered = true;
        break;
      }
      for (const call of calls) {
        if (trace.toolCalls.length >= maxCalls) {
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ error: 'tool call budget exhausted' }) });
          continue;
        }
        const outcome = await executeTool(options.context, call.function.name, call.function.arguments);
        trace.toolCalls.push({
          name: call.function.name, arguments: call.function.arguments.slice(0, 300),
          resultBytes: Buffer.byteLength(outcome.content), error: outcome.error,
        });
        messages.push({ role: 'tool', tool_call_id: call.id, content: outcome.content });
      }
    }
    if (answered) {
      let parsed = parseVerdict(answer);
      trace.jsonValid = 'verdict' in parsed;
      if ('problem' in parsed) {
        trace.errors.push(`invalid verdict: ${parsed.problem}`);
        trace.repaired = true;
        messages.push({ role: 'user', content: repairMessage(parsed.problem) });
        const repair = await send(false);
        if (repair) parsed = parseVerdict(repair.message.content);
        if ('problem' in parsed) trace.errors.push(`repair failed: ${parsed.problem}`);
      }
      if ('verdict' in parsed) verdict = parsed.verdict;
    }
    if (verdict) trace.outcome = 'verdict';
    else if (trace.outcome !== 'timeout') trace.outcome = answered ? 'invalid' : 'error';
  } finally {
    clearTimeout(timer);
    trace.latencyMs = Date.now() - started;
  }
  return { verdict, trace };
}


/**
 * The model's answer as a verdict-store line (kb/verdicts.ts). `by` is always `model` (the
 * type has no way to say otherwise) and explainsProcess is false: a suggestion decides nothing.
 * Null when there is nothing to store: no hash (path groups), interpreter groups (a verdict is
 * per binary, and python3 says nothing about one script), or a category the KB lacks
 * ("unknown" included). The family is matched by id or alias within that category; one the KB
 * does not have is dropped (the note keeps the claim).
 */
export function verdictSuggestion(
  group: Pick<UndecidedGroup, 'sha256' | 'interpreter'>,
  verdict: InvestigationVerdict,
  model: string,
  kb: KnowledgeBase,
  at: string = new Date().toISOString(),
): BinaryVerdict | null {
  if (group.sha256 === null || group.interpreter) return null;
  if (verdict.category !== BENIGN_CATEGORY && !kb.categories.some((c) => c.id === verdict.category)) return null;
  const family = resolveFamily(kb, verdict.family, verdict.category);
  const claimed = verdict.family !== null && family === null ? ` [family claimed: ${verdict.family}]` : '';
  const rationale = verdict.rationale.split(/\s+/).join(' ').slice(0, 300);
  return modelVerdict({
    sha256: group.sha256,
    category: verdict.category,
    family,
    producer: model,
    explainsProcess: false,
    confidence: verdict.confidence,
    note: `${rationale} (confidence ${verdict.confidence})${claimed}`,
    at,
  });
}
