import type { KnowledgeBase } from '../kb/format.js';
import type { InvestigationVerdict } from '../llm/contract.js';
import type { InvestigationTrace } from '../llm/investigate.js';
import { resolveFamily } from '../kb/families.js';

/** One stored result line: what a model answered for a case. */
export interface EvalRecord {
  caseId: string;
  model: string;
  label: { category: string; family: string | null; by: string };
  verdict: InvestigationVerdict | null;
  trace: InvestigationTrace;
}

export interface ModelMetrics {
  model: string;
  cases: number;
  /** Exact category matches over all cases (an "unknown" label is matched by "unknown"). */
  categoryAccuracy: number;
  /** Prohibited vs not, over cases whose label is not "unknown". Abstentions on prohibited cases count as misses. */
  binary: { tp: number; fp: number; fn: number; tn: number; precision: number | null; recall: number | null; f1: number | null };
  /** Model answered "unknown" (valid verdicts only). */
  abstentions: number;
  abstainRate: number;
  abstainOnProhibited: number;
  benignCases: number;
  /** Benign-labelled cases predicted as a prohibited category, over all benign-labelled cases. */
  falsePositiveRate: number | null;
  familyCases: number;
  familyAccuracy: number | null;
  /** Share of cases whose first final answer already parsed and validated. */
  jsonValidRate: number;
  /** Cases with no valid verdict at all (after repair, or request failure). */
  failures: number;
  toolCallsMean: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
}

/** Prohibited = a KB category that is neither allowed nor grey. */
export function prohibitedCategories(kb: KnowledgeBase): Set<string> {
  return new Set(kb.categories.filter((c) => !c.allowed && !c.grey).map((c) => c.id));
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]!;
}

function ratio(num: number, den: number): number | null {
  return den === 0 ? null : num / den;
}

const norm = (s: string | null) => (s ?? '').trim().toLowerCase();

export function computeMetrics(model: string, records: EvalRecord[], kb: KnowledgeBase): ModelMetrics {
  const prohibited = prohibitedCategories(kb);
  let correct = 0;
  let tp = 0; let fp = 0; let fn = 0; let tn = 0;
  let abstentions = 0; let abstainOnProhibited = 0;
  let benignCases = 0; let benignFalsePositives = 0;
  let familyCases = 0; let familyCorrect = 0;
  let jsonValid = 0; let failures = 0;
  let toolCalls = 0; let prompt = 0; let cached = 0; let completion = 0; let reasoning = 0;
  const latencies: number[] = [];
  for (const r of records) {
    const predicted = r.verdict?.category ?? null;
    const labelCategory = r.label.category;
    if (predicted === labelCategory) correct++;
    if (r.verdict === null) failures++;
    if (predicted === 'unknown') abstentions++;
    const predictedProhibited = predicted !== null && prohibited.has(predicted);
    if (labelCategory !== 'unknown') {
      if (prohibited.has(labelCategory)) {
        if (predictedProhibited) tp++;
        else {
          fn++;
          if (predicted === 'unknown' || predicted === null) abstainOnProhibited++;
        }
      } else {
        benignCases++;
        if (predictedProhibited) { fp++; benignFalsePositives++; } else tn++;
      }
    }
    if (r.label.family !== null) {
      familyCases++;
      // Aliases count: "mihomo" is the KB family "clash".
      const said = resolveFamily(kb, r.verdict?.family ?? null) ?? norm(r.verdict?.family ?? null);
      if (said === (resolveFamily(kb, r.label.family) ?? norm(r.label.family))) familyCorrect++;
    }
    if (r.trace.jsonValid) jsonValid++;
    toolCalls += r.trace.toolCalls.length;
    prompt += r.trace.promptTokens;
    cached += r.trace.cachedTokens ?? 0;
    completion += r.trace.completionTokens;
    reasoning += r.trace.reasoningTokens;
    latencies.push(r.trace.latencyMs);
  }
  const n = records.length;
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;
  return {
    model,
    cases: n,
    categoryAccuracy: n === 0 ? 0 : correct / n,
    binary: { tp, fp, fn, tn, precision, recall, f1 },
    abstentions,
    abstainRate: n === 0 ? 0 : abstentions / n,
    abstainOnProhibited,
    benignCases,
    falsePositiveRate: ratio(benignFalsePositives, benignCases),
    familyCases,
    familyAccuracy: ratio(familyCorrect, familyCases),
    jsonValidRate: n === 0 ? 0 : jsonValid / n,
    failures,
    toolCallsMean: n === 0 ? 0 : toolCalls / n,
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    promptTokens: prompt,
    cachedTokens: cached,
    completionTokens: completion,
    reasoningTokens: reasoning,
  };
}
