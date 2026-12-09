import {
  zCreateSensorEnrollmentRequest, zPutInspectionVerdictRequest,
  type InspectionBinaryDto, type InspectionGatewayCaller, type InspectionReanalyzeResponse, type InspectionSensorEnrollmentDto,
} from '@nyabase/common';
import type { ZodType } from 'zod';
import { verdictProblems, type BinaryVerdict } from '../kb/verdicts.js';
import type { AdminDeps } from './admin-deps.js';
import { InventoryView } from './admin-dto.js';
import { binaryDtoOf, requireSha } from './admin-reads.js';
import { HttpError } from './http-util.js';

const UUID = /^[0-9a-f-]{36}$/;

function parseBody<T>(schema: ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new HttpError(400, 'INVALID_REQUEST', `${issue?.path.join('.') || '(body)'}: ${issue?.message ?? 'invalid'}`);
}

async function existing(deps: AdminDeps, sha256: string): Promise<void> {
  if (!(await deps.binaries.get(requireSha(sha256)))) throw new HttpError(404, 'NOT_FOUND', 'no such binary');
}

/** A human verdict: producer is the caller (the impersonator is recorded in the admin log). Re-evaluates the hosts running the binary. */
export async function putVerdict(deps: AdminDeps, caller: InspectionGatewayCaller, sha256: string, body: unknown): Promise<InspectionBinaryDto> {
  await existing(deps, sha256);
  const request = parseBody(zPutInspectionVerdictRequest, body);
  const verdict: BinaryVerdict = {
    sha256, category: request.category, family: request.family, by: 'human', producer: caller.username,
    explainsProcess: request.explainsProcess, note: request.note, at: (deps.now ?? (() => new Date()))().toISOString(),
  };
  const problems = verdictProblems([verdict], deps.kb.kb);
  if (problems.length > 0) throw new HttpError(400, 'INVALID_VERDICT', problems.map((p) => p.replace(/^verdict #1 \([0-9a-f]+\): /, '')).join('; '));
  await deps.verdicts.add(verdict);
  await deps.adminLog.record(caller, 'verdict.put', sha256, { category: verdict.category, family: verdict.family, explainsProcess: verdict.explainsProcess, note: verdict.note });
  await deps.processor.scheduleForBinaries([sha256]);
  return (await binaryDtoOf(deps, sha256)) as InspectionBinaryDto;
}

export async function deleteVerdict(deps: AdminDeps, caller: InspectionGatewayCaller, sha256: string): Promise<InspectionBinaryDto> {
  await existing(deps, sha256);
  const revoked = await deps.verdicts.revokeHuman(sha256, caller.username, (deps.now ?? (() => new Date()))());
  if (revoked === 0) throw new HttpError(404, 'NO_HUMAN_VERDICT', 'the binary has no human verdict');
  await deps.adminLog.record(caller, 'verdict.delete', sha256);
  await deps.processor.scheduleForBinaries([sha256]);
  return (await binaryDtoOf(deps, sha256)) as InspectionBinaryDto;
}

export async function investigate(deps: AdminDeps, caller: InspectionGatewayCaller, sha256: string): Promise<{ queued: true }> {
  await existing(deps, sha256);
  await deps.investigations.enqueue(sha256, caller.username);
  await deps.adminLog.record(caller, 'investigation.queue', sha256);
  deps.onInvestigationQueued?.();
  return { queued: true };
}

export async function createEnrollment(deps: AdminDeps, caller: InspectionGatewayCaller, body: unknown): Promise<InspectionSensorEnrollmentDto> {
  const { serverId } = parseBody(zCreateSensorEnrollmentRequest, body);
  const inventory = (await deps.inventory.load())?.inventory ?? null;
  if (inventory && !new InventoryView(inventory).hasServer(serverId)) throw new HttpError(404, 'SERVER_NOT_FOUND', 'no such server in the Backend inventory');
  const { token, expiresAt } = await deps.sensors.createEnrollment(serverId, caller.username, (deps.now ?? (() => new Date()))());
  await deps.adminLog.record(caller, 'sensor.enrollment', serverId);
  return { token, expiresAt: expiresAt.toISOString(), command: `./install.sh --inspector ${deps.publicUrl} --token ${token} --binary ./nyabase-sensor` };
}

export async function deleteSensor(deps: AdminDeps, caller: InspectionGatewayCaller, id: string): Promise<void> {
  if (!UUID.test(id) || !(await deps.sensors.revoke(id, (deps.now ?? (() => new Date()))()))) throw new HttpError(404, 'NOT_FOUND', 'no such sensor');
  await deps.adminLog.record(caller, 'sensor.revoke', id);
}

/**
 * Analyze this binary again. Executable on disk: queued for the analyzer. Otherwise, when it runs on a live host,
 * it is made fetchable again (the normal request path asks a sensor; the facts in use stay until new ones arrive).
 */
export async function reanalyze(deps: AdminDeps, caller: InspectionGatewayCaller, sha256: string): Promise<InspectionReanalyzeResponse> {
  const row = await deps.binaries.get(requireSha(sha256));
  if (!row) throw new HttpError(404, 'NOT_FOUND', 'no such binary');
  const onDisk = row.artifact_size !== null && await deps.artifacts.has(sha256);
  const hosts = onDisk ? [] : await deps.binaries.hostsRunning(sha256);
  if (!onDisk && hosts.length === 0) throw new HttpError(409, 'REANALYZE_UNAVAILABLE', 'the executable is not stored and the binary is not running on any live host, so there is nothing to analyze');
  if (row.facts_state === 'pending' || row.facts_state === 'fetching') {
    // Already on its way through the normal path (stored: analysis queue; otherwise: fetch request).
    if (onDisk) deps.onReanalysisQueued?.();
  } else {
    if (!onDisk) await deps.binaries.clearArtifact(sha256);
    await deps.binaries.requestReanalysis(sha256, !onDisk);
    if (onDisk) deps.onReanalysisQueued?.();
    else for (const host of hosts) deps.processor.schedule(host);
  }
  await deps.adminLog.record(caller, 'binary.reanalyze', sha256, { mode: onDisk ? 'analysis' : 'fetch' });
  return { queued: true, mode: onDisk ? 'analysis' : 'fetch' };
}
