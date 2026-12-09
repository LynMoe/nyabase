import type { InspectionSnapshot } from '@nyabase/common';
import type { HostEvaluation } from '../store/db.js';

/*
 * Where the processing pipeline hands what it saw and what it concluded, to be kept compressed (see archive.ts and the README,
 * "Archive"). Implementations never throw and never block report handling for long: failures are logged and counted.
 */

export interface ArchivedWindow {
  /** RFC 3339: the first and the last sample merged into the evaluated window. */
  from: string;
  to: string;
  samples: number;
}

export interface ScanArchiveSink {
  /** Every sensor report that carried a snapshot, as received (before it is merged into a window). */
  sample(entry: { serverId: string; sensorId: string; receivedAt: Date; snapshot: InspectionSnapshot }): Promise<void>;
  /** Every evaluation, after its result is stored. */
  evaluation(entry: { serverId: string; sensorId: string; at: Date; window: ArchivedWindow; evaluation: HostEvaluation }): Promise<void>;
}

/** Keeps nothing (tests, `archive.enabled: false`). */
export const NO_ARCHIVE: ScanArchiveSink = {
  sample: async () => undefined,
  evaluation: async () => undefined,
};
