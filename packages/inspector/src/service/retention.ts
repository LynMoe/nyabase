import type { BinaryStore } from '../store/binaries.js';
import type { ArtifactStore } from './artifact-store.js';
import type { Log } from './log.js';

/** Evicts stored artifacts, least recently seen first, until the total is within `maxBytes`. Binaries waiting for analysis are never evicted. */
export async function enforceArtifactCap(binaries: BinaryStore, artifacts: ArtifactStore, maxBytes: number, log: Log, analyzerVersion: string | null = null): Promise<number> {
  let total = await binaries.artifactBytes();
  if (total <= maxBytes) return 0;
  let evicted = 0;
  for (const candidate of await binaries.evictionCandidates(analyzerVersion)) {
    if (total <= maxBytes) break;
    await artifacts.remove(candidate.sha256);
    await binaries.clearArtifact(candidate.sha256);
    total -= candidate.size;
    evicted += 1;
  }
  if (evicted > 0) log(`artifact retention: evicted ${evicted} executables (cap ${maxBytes} bytes)`);
  return evicted;
}

/** Startup reconciliation: files nobody records are deleted; records whose file is gone are cleared. */
export async function reconcileArtifacts(binaries: BinaryStore, artifacts: ArtifactStore, log: Log): Promise<void> {
  const recorded = await binaries.artifactShas();
  const onDisk = new Set(await artifacts.listStored());
  for (const sha of onDisk) {
    if (!recorded.has(sha)) await artifacts.remove(sha);
  }
  for (const sha of recorded) {
    if (!onDisk.has(sha)) await binaries.clearArtifact(sha);
  }
  const orphans = [...onDisk].filter((sha) => !recorded.has(sha)).length;
  if (orphans > 0) log(`artifact store: removed ${orphans} unrecorded files`);
}
