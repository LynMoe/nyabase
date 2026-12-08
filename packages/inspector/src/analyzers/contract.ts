import { z } from 'zod';

/*
 * Extractor contract for out-of-process analyzers. An extractor reads one
 * artifact and prints facts; it never executes the artifact and runs with no
 * network, a read-only root and the artifact directory mounted read-only
 * (the `nyabase-analyzer` image, run as `docker run --network none --read-only`).
 *
 * Batch form, one JSON document in, one out:
 *   stdin : AnalyzerBatchRequest
 *   stdout: AnalyzerBatchResponse (one result per request item, same order)
 * Exit status 0 even when single items fail; non-zero only when the batch
 * itself could not run.
 */

export const ELF_STATIC_EXTRACTOR = 'elf-static';

export const zAnalyzerBatchRequest = z.object({
  extractor: z.literal(ELF_STATIC_EXTRACTOR),
  /** Directory holding compiled YARA rule sources, read-only. */
  yaraDir: z.string().nullable(),
  items: z.array(z.object({
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    /** Path inside the container, e.g. /artifacts/<sha256>. */
    path: z.string(),
  })),
});
export type AnalyzerBatchRequest = z.infer<typeof zAnalyzerBatchRequest>;

export const zAnalyzerItemResult = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    sha256: z.string(),
    /** BinaryFacts (model/facts.ts); validated by zBinaryFacts in the inspector. */
    facts: z.record(z.string(), z.unknown()),
  }),
  z.object({ ok: z.literal(false), sha256: z.string(), error: z.string() }),
]);

export const zAnalyzerBatchResponse = z.object({
  extractor: z.literal(ELF_STATIC_EXTRACTOR),
  /** Bumped whenever the facts it extracts change; part of the cache key. */
  version: z.string(),
  results: z.array(zAnalyzerItemResult),
});
export type AnalyzerBatchResponse = z.infer<typeof zAnalyzerBatchResponse>;
