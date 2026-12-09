import type { InspectionArtifactRequest } from '@nyabase/common';
import type { BinaryStore } from '../store/binaries.js';
import type { ArtifactRequestStore } from '../store/requests.js';
import type { VerdictStore } from '../store/verdicts.js';

/*
 * Artifact requests: executables with no facts and no deciding verdict are asked of the sensor (one open request per sensor), through
 * a live process only (the sensor re-reads /proc/<pid>/exe and checks the start time). This runs on every report against the
 * newest sample, not when the evaluation window closes: a short-lived binary is only fetchable while its process is alive.
 */

export interface ArtifactRequestDeps {
  binaries: BinaryStore;
  verdicts: VerdictStore;
  requests: ArtifactRequestStore;
  /** Executables above this size are not fetched. */
  maxArtifactBytes: number;
  /** Stop asking while the executables already stored and not yet analyzed exceed this. */
  maxStoredBytes?: number;
  retryAfterMs?: number;
}

/** A live (not exited) process of a workload with a hashed executable. */
export interface LiveExecutable {
  pid: number;
  startTicks: string;
  sha256: string;
  size: number;
}

export const MAX_REQUEST_ITEMS = 16;
/** One artifact upload may carry at most this many bytes of executables (the upload cap is larger). */
const MAX_REQUEST_BYTES = 700 * 1024 * 1024;
export const DEFAULT_RETRY_AFTER_MS = 6 * 60 * 60 * 1000;

/** Records the executables as seen (rows must exist before they can be requested) and asks the sensor for the ones that need it. */
export async function requestArtifacts(deps: ArtifactRequestDeps, serverId: string, sensorId: string, live: readonly LiveExecutable[], now: Date): Promise<void> {
  const byHash = new Map<string, LiveExecutable>();
  for (const p of live) if (!byHash.has(p.sha256)) byHash.set(p.sha256, p);
  const shas = [...byHash.keys()];
  if (shas.length > 0) await deps.binaries.touchSeen(shas.map((sha) => ({ sha256: sha, size: byHash.get(sha)?.size ?? null })), now);
  const analyzed = await deps.binaries.analyzedShas(shas);
  const missing = shas.filter((sha) => !analyzed.has(sha)).sort();
  const verdicts = await deps.verdicts.effective(missing);
  // Executables an admin asked to have analyzed again but that are gone from disk are fetched even when a verdict decides them.
  const wanted = [...new Set([
    ...missing.filter((sha) => {
      const verdict = verdicts.get(sha);
      return verdict === undefined || verdict.by === 'model';
    }),
    ...await deps.binaries.reanalysisWantedOn(serverId),
  ])];
  if (wanted.length === 0) return;
  const eligible = await deps.binaries.needingArtifact(wanted, now, deps.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS);
  const sizeOf = (sha: string): number => byHash.get(sha)?.size ?? 0;
  const tooLarge = [...eligible].filter((sha) => sizeOf(sha) > deps.maxArtifactBytes);
  if (tooLarge.length > 0) await deps.binaries.setStateKeepingFacts(tooLarge, 'unavailable', now, 'executable is larger than the analyzer limit');
  const candidates = [...eligible].filter((sha) => !tooLarge.includes(sha)).sort();
  if (candidates.length === 0 || await deps.requests.open(sensorId)) return;
  if (deps.maxStoredBytes !== undefined && await deps.binaries.pendingArtifactBytes() > deps.maxStoredBytes) return;

  const items: InspectionArtifactRequest[] = [];
  let bytes = 0;
  for (const sha of candidates) {
    const process = byHash.get(sha);
    if (!process) continue;
    const size = sizeOf(sha);
    if (items.length > 0 && bytes + size > MAX_REQUEST_BYTES) continue;
    items.push({ pid: process.pid, startTicks: process.startTicks, sha256: sha });
    bytes += size;
    if (items.length >= MAX_REQUEST_ITEMS) break;
  }
  if (items.length === 0) return;
  const created = await deps.requests.create(sensorId, items, now);
  if (created) {
    await deps.binaries.setStateKeepingFacts(items.map((i) => i.sha256), 'fetching', now);
    await deps.binaries.markFetchRequested(items.map((i) => i.sha256), now);
  }
}
