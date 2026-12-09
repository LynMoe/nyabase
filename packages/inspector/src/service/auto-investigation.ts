import type { UndecidedGroup } from '../pipeline/groups.js';
import { isInvestigableGroup } from '../pipeline/extract.js';
import { TriageStatus } from '../pipeline/triage-types.js';
import { AUTO_REQUESTER, type InvestigationStore } from '../store/misc.js';
import { errorText, type Log } from './log.js';

/*
 * Automatic model investigation: the model handles what triage could not settle. After a host evaluation, each
 * investigable undecided group (a plain binary, not a script or a hash-less process) is queued as
 * `requested_by = 'auto'` in two cases, both only when its facts have settled:
 *   - `unclaimed` (a networked native binary and nothing says what it is): reason `undecided`, see
 *     `InvestigationStore.autoCandidates` (no deciding verdict, no suggestion or finished investigation by the
 *     configured model, not queued, fewer than two failed automatic tries);
 *   - `flagged` (a red flag on some workload): reason `flagged`, once per flag episode, see
 *     `InvestigationStore.flaggedCandidates`; the model judges whether this use is normal for what the program is.
 * Quiet and already-claimed groups (`auto`) never go to the model. One batched query per case per evaluation, no
 * per-binary lookups. The worker claims admin requests first and the hourly cap bounds everything, so this only fills the queue.
 * Nothing new goes to the model: the investigation builds the same bundle an admin request would.
 */

export class AutoInvestigator {
  constructor(private readonly deps: { investigations: InvestigationStore; model: string; log: Log; onQueued: () => void }) {}

  /** Queues what qualifies among the undecided groups of one evaluation. Never throws. Returns how many were queued. */
  async consider(groups: readonly Pick<UndecidedGroup, 'key' | 'sha256' | 'interpreter' | 'noHash' | 'triage'>[]): Promise<number> {
    try {
      const plain = groups.filter(isInvestigableGroup);
      const unclaimed = [...new Set(plain.filter((g) => g.triage.status === TriageStatus.Unclaimed).map((g) => g.key))];
      const flagged = [...new Set(plain.filter((g) => g.triage.status === TriageStatus.Flagged).map((g) => g.key))];
      let queued = 0;
      const now = new Date();
      for (const sha of await this.deps.investigations.flaggedCandidates(flagged, now)) {
        if (await this.deps.investigations.enqueue(sha, AUTO_REQUESTER, 'flagged')) queued += 1;
      }
      for (const sha of await this.deps.investigations.autoCandidates(unclaimed, this.deps.model, now)) {
        if (await this.deps.investigations.enqueue(sha, AUTO_REQUESTER, 'undecided')) queued += 1;
      }
      if (queued > 0) this.deps.onQueued();
      return queued;
    } catch (error) {
      this.deps.log(`automatic investigation could not queue: ${errorText(error)}`);
      return 0;
    }
  }
}
