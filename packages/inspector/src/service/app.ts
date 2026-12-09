import { join } from 'node:path';
import type { InspectionInventory } from '@nyabase/common';
import type { Pool } from 'pg';
import { loadKb, type LoadedKb } from '../kb/load.js';
import { ChatClient } from '../llm/client.js';
import { loadGatewayEnv } from '../llm/env.js';
import { BinaryStore } from '../store/binaries.js';
import { createDb, createPool, type Db } from '../store/db.js';
import { FindingStore } from '../store/findings.js';
import { AdminLog, InventoryStore, InvestigationStore } from '../store/misc.js';
import { runMigrations } from '../store/migrator.js';
import { ArtifactRequestStore } from '../store/requests.js';
import { SensorStore, liveSnapshots } from '../store/sensors.js';
import { pruneOld } from '../store/prune.js';
import { VerdictStore } from '../store/verdicts.js';
import { AdminApi } from './admin-api.js';
import { AutoInvestigator } from './auto-investigation.js';
import { AnalysisWorker } from './analysis-worker.js';
import { DockerAnalyzerRunner, stageYaraRules, type AnalyzerRunner } from './analyzer-runner.js';
import { ArtifactStore } from './artifact-store.js';
import { requirePublicUrl, type InspectorConfig, type ServiceSecrets } from './config.js';
import { ControlLink, type ControlLinkOptions } from './control-link.js';
import { InvestigationWorker } from './investigation-worker.js';
import { errorText, type Log } from './log.js';
import { HostProcessor } from './processing.js';
import { enforceArtifactCap, reconcileArtifacts } from './retention.js';
import { SensorApi } from './sensor-api.js';

export const INSPECTOR_VERSION = '0.1.0';
const STALE_REQUEST_MS = 10 * 60 * 1000;
const HOUSEKEEPING_MS = 5 * 60 * 1000;

export interface AppOverrides {
  /** Tests inject a fake analyzer. */
  analyzer?: AnalyzerRunner;
  chatClient?: ChatClient;
  now?: () => Date;
  /** Tests: smaller body caps. */
  sensorLimits?: { reportMaxBytes?: number; uploadMaxBytes?: number };
  /** Tests: faster heartbeat / reconnect. */
  linkOptions?: Partial<ControlLinkOptions>;
}

/** Everything `inspector serve` runs, wired once; `start` / `stop` are the whole lifecycle. */
export class InspectorApp {
  readonly pool: Pool;
  readonly db: Db;
  readonly kb: LoadedKb;
  readonly sensors: SensorStore;
  readonly binaries: BinaryStore;
  readonly findings: FindingStore;
  readonly verdicts: VerdictStore;
  readonly requests: ArtifactRequestStore;
  readonly inventory: InventoryStore;
  readonly investigations: InvestigationStore;
  readonly artifacts: ArtifactStore;
  readonly processor: HostProcessor;
  readonly analysis: AnalysisWorker;
  private readonly runner: AnalyzerRunner;
  readonly sensorApi: SensorApi;
  readonly admin: AdminApi;
  readonly link: ControlLink | null;
  readonly investigationWorker: InvestigationWorker | null;
  private housekeeping: NodeJS.Timeout | null = null;
  private housekeepingRun: Promise<void> = Promise.resolve();

  constructor(readonly config: InspectorConfig, secrets: ServiceSecrets | null, readonly log: Log, overrides: AppOverrides = {}) {
    const publicUrl = requirePublicUrl(config);
    this.pool = createPool(config.databaseUrl, (error) => log(`database pool: ${errorText(error)}`));
    this.db = createDb(this.pool);
    this.kb = loadKb(config.kbDir);
    this.sensors = new SensorStore(this.db);
    this.binaries = new BinaryStore(this.db);
    this.findings = new FindingStore(this.db);
    this.verdicts = new VerdictStore(this.db);
    this.requests = new ArtifactRequestStore(this.db);
    this.inventory = new InventoryStore(this.db);
    this.investigations = new InvestigationStore(this.db);
    this.artifacts = new ArtifactStore(config.dataDir);
    const adminLog = new AdminLog(this.db);
    const now = overrides.now;

    this.processor = new HostProcessor({
      db: this.db, kb: this.kb, binaries: this.binaries, findings: this.findings, verdicts: this.verdicts, requests: this.requests, inventory: this.inventory,
      log, maxArtifactBytes: config.analyzer.maxArtifactBytes, maxStoredBytes: config.artifacts.maxBytes, triage: config.triage, ...(now ? { now } : {}),
    });
    this.runner = overrides.analyzer ?? new DockerAnalyzerRunner({
      docker: config.analyzer.docker, image: config.analyzer.image, scratchDir: this.artifacts.tmpDir,
      yaraDir: stageYaraRules(join(config.kbDir, 'yara'), config.dataDir),
      timeoutMs: config.analyzer.batchTimeoutSeconds * 1000,
    });
    this.analysis = new AnalysisWorker({
      binaries: this.binaries, artifacts: this.artifacts, runner: this.runner, log, ...(now ? { now } : {}),
      onFacts: (shas) => this.processor.scheduleForBinaries(shas),
    });

    this.investigationWorker = this.makeInvestigationWorker(overrides.chatClient);
    const { model } = config;
    if (this.investigationWorker && model.autoInvestigate && model.name) {
      const auto = new AutoInvestigator({ investigations: this.investigations, model: model.name, log, onQueued: () => this.investigationWorker?.wake() });
      this.processor.setUndecidedListener((groups) => auto.consider(groups));
    }
    this.admin = new AdminApi({
      db: this.db, kb: this.kb, sensors: this.sensors, binaries: this.binaries, findings: this.findings, verdicts: this.verdicts, requests: this.requests,
      inventory: this.inventory, investigations: this.investigations, adminLog, artifacts: this.artifacts, processor: this.processor, log, publicUrl,
      onReanalysisQueued: () => this.analysis.wake(),
      autoModel: this.investigationWorker && model.autoInvestigate && model.name ? model.name : null,
      intervalSeconds: config.sensor.intervalSeconds, onInvestigationQueued: () => this.investigationWorker?.wake(), ...(now ? { now } : {}),
    });
    this.sensorApi = new SensorApi({
      sensors: this.sensors, requests: this.requests, binaries: this.binaries, artifacts: this.artifacts, log,
      intervalSeconds: config.sensor.intervalSeconds, pendingIntervalSeconds: config.sensor.pendingIntervalSeconds, maxArtifactBytes: config.analyzer.maxArtifactBytes,
      onSnapshot: (serverId) => this.processor.schedule(serverId),
      onArtifacts: () => {
        this.analysis.wake();
        this.queueHousekeeping();
      },
      ...overrides.sensorLimits,
      ...(now ? { now } : {}),
    });
    this.link = secrets ? new ControlLink({
      url: config.backend.url, token: secrets.inspectorToken, inspectorVersion: INSPECTOR_VERSION, log,
      onInventory: (inventory) => this.applyInventory(inventory),
      onGateway: (request) => this.admin.handle(request),
      ...overrides.linkOptions,
    }) : null;
  }

  private makeInvestigationWorker(injected: ChatClient | undefined): InvestigationWorker | null {
    const { model } = this.config;
    if (!model.enabled) return null;
    if (!model.name) throw new Error('model.enabled needs model.name');
    let client = injected;
    if (!client) {
      if (!model.envFile) throw new Error('model.enabled needs model.envFile');
      const env = loadGatewayEnv(model.envFile);
      client = new ChatClient({ baseUrl: env.baseUrl, apiKey: env.apiKey });
    }
    return new InvestigationWorker({
      db: this.db, kb: this.kb, investigations: this.investigations, binaries: this.binaries, verdicts: this.verdicts, inventory: this.inventory,
      processor: this.processor, client, model: model.name, triage: this.config.triage, maxPerHour: model.maxInvestigationsPerHour, artifactsDir: this.artifacts.artifactsDir, log: this.log,
    });
  }

  /** A new inventory changes owners and names: re-evaluate every host. */
  private async applyInventory(inventory: InspectionInventory): Promise<void> {
    if (!(await this.inventory.save(inventory, new Date()))) return;
    const rows = await liveSnapshots(this.db).select('host_snapshots.server_id').execute();
    for (const row of rows) this.processor.schedule(row.server_id);
  }

  /** Expires unanswered artifact requests, enforces the artifact cap, prunes old rows. Never throws. */
  private queueHousekeeping(): void {
    this.housekeepingRun = this.housekeepingRun.then(async () => {
      try {
        const now = new Date();
        const stale = await this.requests.expireStale(new Date(now.getTime() - STALE_REQUEST_MS), now);
        for (const request of stale) await this.binaries.fetchFailed(request.items.map((i) => i.sha256), 'the sensor did not answer the request', now);
        await enforceArtifactCap(this.binaries, this.artifacts, this.config.artifacts.maxBytes, this.log, this.analysis.analyzerVersion);
        await this.sensors.pruneReceipts(now);
        await this.findings.pruneInactive(now);
        const pruned = await pruneOld(this.db, now);
        for (const sha of pruned.binariesWithArtifact) await this.artifacts.remove(sha);
      } catch (error) {
        this.log(`housekeeping failed: ${errorText(error)}`);
      }
    });
  }

  async idle(): Promise<void> {
    await this.processor.idle();
    await this.analysis.idle();
    await this.processor.idle();
    await this.housekeepingRun;
  }

  /** Migrates, recovers, starts the sensor API and the control link; returns the sensor API port. */
  async start(): Promise<number> {
    await this.artifacts.init();
    await runMigrations(this.pool);
    // A previous process killed mid-batch leaves its analyzer container running; nothing else owns those names.
    await this.runner.removeLeftovers?.().catch((error: unknown) => this.log(`analyzer cleanup failed: ${errorText(error)}`));
    await reconcileArtifacts(this.binaries, this.artifacts, this.log);
    // Learn the analyzer's version (an empty batch with its own short timeout) in the background: a changed analyzer queues re-analysis; the sensor API does not wait for it.
    void this.analysis.probeVersion();
    await this.investigations.requeueRunning();
    const address = await this.sensorApi.listen(this.config.listen.port, this.config.listen.address);
    this.log(`sensor API listening on ${address.address}:${address.port} (plain HTTP; terminate TLS in front)`);
    // Snapshots stored but not evaluated (a crash between the two) and artifacts stored but not analyzed.
    for (const row of await liveSnapshots(this.db).select('host_snapshots.server_id').where('host_snapshots.evaluated_at', 'is', null).execute()) this.processor.schedule(row.server_id);
    this.analysis.wake();
    this.investigationWorker?.wake();
    this.link?.start();
    this.housekeeping = setInterval(() => this.queueHousekeeping(), HOUSEKEEPING_MS);
    this.housekeeping.unref();
    this.queueHousekeeping();
    return address.port;
  }

  /** Stops accepting, finishes in-flight work, closes the database. */
  async stop(): Promise<void> {
    if (this.housekeeping) clearInterval(this.housekeeping);
    await this.link?.stop();
    await this.sensorApi.close();
    await this.processor.stop();
    await this.analysis.stop();
    await this.investigationWorker?.stop();
    await this.housekeepingRun;
    await this.db.destroy();
  }
}
