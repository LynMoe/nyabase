import type { Db } from '../store/db.js';
import type { BinaryStore } from '../store/binaries.js';
import type { FindingStore } from '../store/findings.js';
import type { AdminLog, InventoryStore, InvestigationStore } from '../store/misc.js';
import type { ArtifactRequestStore } from '../store/requests.js';
import type { SensorStore } from '../store/sensors.js';
import type { VerdictStore } from '../store/verdicts.js';
import type { LoadedKb } from '../kb/load.js';
import type { ArtifactStore } from './artifact-store.js';
import type { Log } from './log.js';
import type { HostProcessor } from './processing.js';

export interface AdminDeps {
  db: Db;
  kb: LoadedKb;
  sensors: SensorStore;
  binaries: BinaryStore;
  findings: FindingStore;
  verdicts: VerdictStore;
  requests: ArtifactRequestStore;
  inventory: InventoryStore;
  investigations: InvestigationStore;
  adminLog: AdminLog;
  artifacts: ArtifactStore;
  /** The scan archive (its size for the overview); null / absent when archiving is off. */
  archive?: { stats(): Promise<{ totalBytes: number; oldestDay: string | null }> } | null;
  processor: HostProcessor;
  log: Log;
  /** A binary was queued for model investigation. */
  onInvestigationQueued?: () => void;
  /** A binary was queued for re-analysis (the analyzer worker wakes). */
  onReanalysisQueued?: () => void;
  /** Where sensors reach this service (the install command). */
  publicUrl: string;
  /** Sensor report interval, for the online / stale state. */
  intervalSeconds: number;
  /** The model that investigates by itself (model.enabled and model.autoInvestigate); null / absent: none. Decides what counts as "awaiting analysis". */
  autoModel?: string | null;
  now?: () => Date;
}
