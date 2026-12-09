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

/**
 * Startup reconciliation: files nobody records are deleted; records whose file is gone are cleared; a raw file next to its compressed
 * twin (a crash between the rename and the removal) is dropped; recorded sizes are brought in line with what is on disk.
 */
export async function reconcileArtifacts(binaries: BinaryStore, artifacts: ArtifactStore, log: Log): Promise<void> {
  const recorded = await binaries.artifactRecords();
  const onDisk = await artifacts.listStored();
  const present = new Set(onDisk.map((f) => f.sha256));
  let orphans = 0;
  for (const file of onDisk) {
    if (!recorded.has(file.sha256)) {
      await artifacts.remove(file.sha256);
      orphans += 1;
    } else if (file.compressed) {
      const bytes = await artifacts.compress(file.sha256);
      if (bytes !== null && recorded.get(file.sha256) !== bytes) await binaries.setArtifactStoredBytes(file.sha256, bytes);
    } else if (recorded.get(file.sha256) !== null) {
      await binaries.setArtifactStoredBytes(file.sha256, null);
    }
  }
  for (const sha of recorded.keys()) {
    if (!present.has(sha)) await binaries.clearArtifact(sha);
  }
  if (orphans > 0) log(`artifact store: removed ${orphans} unrecorded files`);
}
