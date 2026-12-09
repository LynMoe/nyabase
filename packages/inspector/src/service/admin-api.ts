import { inspectionGatewayMinimumRole, roleAtLeast, type InspectionGatewayRequest, type InspectionGatewayResponse } from '@nyabase/common';
import type { AdminDeps } from './admin-deps.js';
import { binaryDetail, findingDetail, knowledgeBase, listBinaries, listFindings, listSensors, overview, requireSha } from './admin-reads.js';
import { createEnrollment, deleteSensor, deleteVerdict, investigate, putVerdict, reanalyze } from './admin-writes.js';
import { stats } from './admin-stats.js';
import { HttpError } from './http-util.js';
import { errorText } from './log.js';

/*
 * The admin API behind the Backend gateway (common/src/protocol/inspection-admin.ts). The Backend has
 * already checked the caller's role; it is checked again here (reads user_admin, writes admin), so a
 * bug or a spoofed frame on the control link cannot widen access.
 */

type Handler = (deps: AdminDeps, request: InspectionGatewayRequest, params: string[]) => Promise<{ status: number; body: unknown }>;

const ok = (body: unknown) => ({ status: 200, body });

interface Route {
  method: InspectionGatewayRequest['method'];
  pattern: RegExp;
  handle: Handler;
}

const ROUTES: Route[] = [
  { method: 'GET', pattern: /^\/overview$/, handle: async (d) => ok(await overview(d)) },
  { method: 'GET', pattern: /^\/findings$/, handle: async (d, r) => ok(await listFindings(d, r.query)) },
  { method: 'GET', pattern: /^\/findings\/([^/]+)$/, handle: async (d, _r, p) => ok(await findingDetail(d, p[0] as string)) },
  { method: 'GET', pattern: /^\/binaries$/, handle: async (d, r) => ok(await listBinaries(d, r.query)) },
  { method: 'GET', pattern: /^\/binaries\/([^/]+)$/, handle: async (d, _r, p) => ok(await binaryDetail(d, p[0] as string)) },
  { method: 'PUT', pattern: /^\/binaries\/([^/]+)\/verdict$/, handle: async (d, r, p) => ok(await putVerdict(d, r.caller, requireSha(p[0] as string), r.body)) },
  { method: 'DELETE', pattern: /^\/binaries\/([^/]+)\/verdict$/, handle: async (d, r, p) => ok(await deleteVerdict(d, r.caller, requireSha(p[0] as string))) },
  { method: 'POST', pattern: /^\/binaries\/([^/]+)\/investigate$/, handle: async (d, r, p) => ({ status: 202, body: await investigate(d, r.caller, requireSha(p[0] as string)) }) },
  { method: 'POST', pattern: /^\/binaries\/([^/]+)\/reanalyze$/, handle: async (d, r, p) => ({ status: 202, body: await reanalyze(d, r.caller, requireSha(p[0] as string)) }) },
  { method: 'GET', pattern: /^\/stats$/, handle: async (d, r) => ok(await stats(d, r.query)) },
  { method: 'GET', pattern: /^\/knowledge-base$/, handle: async (d) => ok(knowledgeBase(d)) },
  { method: 'GET', pattern: /^\/sensors$/, handle: async (d) => ok(await listSensors(d)) },
  { method: 'POST', pattern: /^\/sensor-enrollments$/, handle: async (d, r) => ({ status: 201, body: await createEnrollment(d, r.caller, r.body) }) },
  { method: 'DELETE', pattern: /^\/sensors\/([^/]+)$/, handle: async (d, r, p) => { await deleteSensor(d, r.caller, p[0] as string); return { status: 204, body: null }; } },
];

function error(request: InspectionGatewayRequest, status: number, code: string, message: string): InspectionGatewayResponse {
  return { id: request.id, status, body: { code, message } };
}

export class AdminApi {
  constructor(private readonly deps: AdminDeps) {}

  async handle(request: InspectionGatewayRequest): Promise<InspectionGatewayResponse> {
    const minimum = inspectionGatewayMinimumRole(request.method);
    if (!roleAtLeast(request.caller.role, minimum)) return error(request, 403, 'PERMISSION_DENIED', `requires role ${minimum}`);
    const segments = request.path.split('/');
    let path: string;
    try {
      path = segments.map((s) => decodeURIComponent(s)).join('/');
    } catch {
      return error(request, 400, 'INVALID_REQUEST', 'malformed path');
    }
    const candidates = ROUTES.filter((r) => r.pattern.test(path));
    if (candidates.length === 0) return error(request, 404, 'NOT_FOUND', 'no such endpoint');
    const route = candidates.find((r) => r.method === request.method);
    if (!route) return error(request, 405, 'METHOD_NOT_ALLOWED', `${request.method} is not allowed here`);
    try {
      const match = route.pattern.exec(path) as RegExpExecArray;
      const { status, body } = await route.handle(this.deps, request, match.slice(1));
      return { id: request.id, status, body };
    } catch (caught) {
      if (caught instanceof HttpError) return error(request, caught.status, caught.code, caught.message);
      this.deps.log(`admin ${request.method} ${request.path}: ${errorText(caught)}`);
      return error(request, 500, 'INTERNAL', 'internal error');
    }
  }
}
