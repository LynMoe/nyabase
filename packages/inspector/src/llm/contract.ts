import { z } from 'zod';
import type { BinaryFacts, NetnsFacts, ProcessFacts } from '../model/facts.js';

/*
 * Model investigation contract (design doc, "模型调查"). The model sees one
 * subject's evidence bundle and may call read-only tools that the inspector
 * executes; it never touches a host. Its verdict is evidence of grade weak at
 * most, and can never lower deterministic evidence.
 *
 * Every user-controlled string (process names, argv, paths, domains, strings
 * from binaries) reaches the model inside the bundle's `untrusted` fields,
 * truncated, and the system prompt says those fields are data, not
 * instructions.
 */

export const InvestigationTool = {
  /** Search the knowledge base: categories, families, endpoints, by free text. */
  KbSearch: 'kb_search',
  /** Static facts of a binary by sha256. */
  BinaryFacts: 'binary_facts',
  /** Printable strings of a binary containing a literal substring (case-insensitive, not a regex), capped. */
  BinaryStrings: 'binary_strings',
  /** One process of the subject's workload with its sockets and ancestry. */
  ProcessDetail: 'process_detail',
  /** The workload's network namespaces: interfaces and socket summary. */
  NetnsDetail: 'netns_detail',
  /** What the knowledge base and reverse lookups know about a remote address. */
  EndpointLookup: 'endpoint_lookup',
} as const;
export type InvestigationTool = typeof InvestigationTool[keyof typeof InvestigationTool];

/** Bounds for one investigation. */
export const INVESTIGATION_MAX_TOOL_CALLS = 4;
export const INVESTIGATION_MAX_SECONDS = 120;

/**
 * The model's final answer. `category` is a knowledge-base category id,
 * "benign" when nothing in the taxonomy applies, or "unknown" when the
 * evidence is not enough to say.
 */
export const zInvestigationVerdict = z.object({
  category: z.string(),
  family: z.string().nullable(),
  /** 0..1, the model's own estimate. */
  confidence: z.number().min(0).max(1),
  /** Two or three sentences a human can check against the bundle. */
  rationale: z.string(),
  /** Which concrete facts the verdict rests on (quoted from the bundle or tool results). */
  basis: z.array(z.string()),
  /** Probes the model would want next (e.g. "memory scan", "capture"), for the queue. */
  nextProbes: z.array(z.string()),
});
export type InvestigationVerdict = z.infer<typeof zInvestigationVerdict>;

/**
 * The facts the investigation tools read for one case. Without a context the tools
 * answer "not found" and the model must rely on the bundle.
 */
export const zCaseContext = z.object({
  /** Workload the tools are scoped to; absent = taken from the bundle subject. */
  workload: z.string().optional(),
  processes: z.array(z.custom<ProcessFacts>()).default([]),
  netns: z.array(z.custom<NetnsFacts>()).default([]),
  binaries: z.array(z.custom<BinaryFacts>()).default([]),
});
export type CaseContext = z.infer<typeof zCaseContext>;

/**
 * An evaluation case: one bundle (group-shaped, as `investigate` builds it, or
 * process-shaped; the runner only passes it on) and its label.
 */
export const zEvalCase = z.object({
  id: z.string(),
  /** Where it came from: "a800-1 pilot", "corpus: frp 0.61 renamed", … */
  origin: z.string(),
  label: z.object({
    category: z.string(),
    family: z.string().nullable(),
    /** Who labelled it: "human" or "provisional" (reviewed by the implementer, pending confirmation). */
    by: z.enum(['human', 'provisional']),
  }),
  bundle: z.record(z.string(), z.unknown()),
  context: zCaseContext.optional(),
});
export type EvalCase = z.infer<typeof zEvalCase>;
