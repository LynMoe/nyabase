import type { UndecidedGroup } from '../pipeline/groups.js';
import { isInvestigableGroup } from '../pipeline/extract.js';
import { AUTO_REQUESTER, type InvestigationStore } from '../store/misc.js';
import { errorText, type Log } from './log.js';

/*
 * Automatic model investigation: the model handles what rules and static analysis left undecided. After a host
 * evaluation, each investigable undecided group (a plain binary, not a script or a hash-less process) is queued
 * as `requested_by = 'auto'` when its facts have settled and nothing else already covers it (see
 * `InvestigationStore.autoCandidates`: no deciding verdict, no suggestion or finished investigation by the configured
 * model, not queued, fewer than two failed automatic tries). One batched query per evaluation, no per-binary
 * lookups. The worker claims admin requests first and the hourly cap bounds everything, so this only fills the queue.
 * Nothing new goes to the model: the investigation builds the same bundle an admin request would.
 */

export class AutoInvestigator {
  constructor(private readonly deps: { investigations: InvestigationStore; model: string; log: Log; onQueued: () => void }) {}

  /** Queues what qualifies among the undecided groups of one evaluation. Never throws. Returns how many were queued. */
  async consider(groups: readonly Pick<UndecidedGroup, 'key' | 'sha256' | 'interpreter' | 'noHash'>[]): Promise<number> {
    try {
      const shas = [...new Set(groups.filter(isInvestigableGroup).map((g) => g.key))];
      let queued = 0;
      for (const sha of await this.deps.investigations.autoCandidates(shas, this.deps.model)) {
        if (await this.deps.investigations.enqueue(sha, AUTO_REQUESTER)) queued += 1;
      }
      if (queued > 0) this.deps.onQueued();
      return queued;
    } catch (error) {
      this.deps.log(`automatic investigation could not queue: ${errorText(error)}`);
      return 0;
    }
  }
}
