import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  Logger,
  Patch,
  PayloadTooLargeException,
  Post,
  Put,
  Req,
  Res,
} from '@nestjs/common';
import {
  AuditAction,
  INSPECTION_GATEWAY_MAX_REQUEST_BYTES,
  inspectionGatewayMinimumRole,
  zInspectionGatewayRequest,
  type InspectionGatewayRequest,
} from '@nyabase/common';
import { hasRole, type Actor } from '../iam/actor.js';
import type { UserRecord } from '../iam/auth-persistence.js';
import { AuditService } from '../iam/audit.service.js';
import { CurrentActor, CurrentUser, RequireRole } from '../iam/decorators.js';
import { InspectorGateway } from './inspector-gateway.js';

type Method = InspectionGatewayRequest['method'];

/** The parts of the Express request and response the gateway uses. */
interface GatewayRequest {
  originalUrl: string;
  query: Record<string, unknown>;
  body?: unknown;
}
interface GatewayResponse {
  status(code: number): unknown;
}

/** Not in the shared `AuditAction` enum (packages/common); the value is the audit row's action. */
const INSPECTION_GATEWAY_AUDIT_ACTION = 'inspection.gateway' as AuditAction;
const ROUTE_PREFIX = '/admin/inspection';

/**
 * `/api/admin/inspection/*` is forwarded to the container inspector over its
 * control link; the Backend does not interpret the paths or bodies. Reads need
 * user_admin, everything else admin (`inspectionGatewayMinimumRole`, so the
 * decorators below and the check in `forward` cannot drift apart). Writes are
 * audited with method, path and the status that was answered; reads are not.
 *
 * An administrator acting as someone (`X-Nyabase-Act-As`) executes as that
 * plain user, whose role is below every route here, so impersonated requests
 * are refused by `RolesGuard` (403) like any other `/admin/*` route; the
 * caller's `impersonatorId` is still forwarded should that ever change.
 */
@Controller('admin/inspection')
export class InspectionGatewayController {
  private readonly logger = new Logger(InspectionGatewayController.name);

  constructor(
    private readonly gateway: InspectorGateway,
    private readonly audit: AuditService,
  ) {}

  @Get('*path')
  @RequireRole(inspectionGatewayMinimumRole('GET'))
  get(@Req() request: GatewayRequest, @Res({ passthrough: true }) response: GatewayResponse, @CurrentActor() actor: Actor, @CurrentUser() user: UserRecord) {
    return this.forward('GET', request, response, actor, user);
  }

  @Post('*path')
  @RequireRole(inspectionGatewayMinimumRole('POST'))
  post(@Req() request: GatewayRequest, @Res({ passthrough: true }) response: GatewayResponse, @CurrentActor() actor: Actor, @CurrentUser() user: UserRecord) {
    return this.forward('POST', request, response, actor, user);
  }

  @Put('*path')
  @RequireRole(inspectionGatewayMinimumRole('PUT'))
  put(@Req() request: GatewayRequest, @Res({ passthrough: true }) response: GatewayResponse, @CurrentActor() actor: Actor, @CurrentUser() user: UserRecord) {
    return this.forward('PUT', request, response, actor, user);
  }

  @Patch('*path')
  @RequireRole(inspectionGatewayMinimumRole('PATCH'))
  patch(@Req() request: GatewayRequest, @Res({ passthrough: true }) response: GatewayResponse, @CurrentActor() actor: Actor, @CurrentUser() user: UserRecord) {
    return this.forward('PATCH', request, response, actor, user);
  }

  @Delete('*path')
  @RequireRole(inspectionGatewayMinimumRole('DELETE'))
  delete(@Req() request: GatewayRequest, @Res({ passthrough: true }) response: GatewayResponse, @CurrentActor() actor: Actor, @CurrentUser() user: UserRecord) {
    return this.forward('DELETE', request, response, actor, user);
  }

  private async forward(
    method: Method,
    request: GatewayRequest,
    response: GatewayResponse,
    actor: Actor,
    user: UserRecord,
  ): Promise<unknown> {
    if (!hasRole(actor, inspectionGatewayMinimumRole(method)) || actor.userId === null) {
      throw new BadRequestException('Not an inspection gateway caller');
    }
    const call = this.buildCall(method, request, actor, user);
    let status: number | null = null;
    try {
      const result = await this.gateway.request(call);
      status = result.status;
      response.status(result.status);
      return result.body ?? undefined;
    } catch (error) {
      status = (error as { getStatus?: () => number }).getStatus?.() ?? 500;
      throw error;
    } finally {
      if (method !== 'GET') await this.record(actor.userId, call, status);
    }
  }

  private buildCall(
    method: Method,
    request: GatewayRequest,
    actor: Actor,
    user: UserRecord,
  ): Omit<InspectionGatewayRequest, 'id'> {
    const [rawPath = ''] = request.originalUrl.split('?');
    const path = rawPath.slice(rawPath.indexOf(ROUTE_PREFIX) + ROUTE_PREFIX.length);
    const query: Record<string, string> = {};
    for (const [key, value] of Object.entries(request.query)) {
      if (typeof value !== 'string') throw new BadRequestException(`Query parameter ${key} must be a single value`);
      query[key] = value;
    }
    const body = request.body && typeof request.body === 'object' && Object.keys(request.body).length > 0
      ? request.body as unknown
      : null;
    if (body !== null && Buffer.byteLength(JSON.stringify(body)) > INSPECTION_GATEWAY_MAX_REQUEST_BYTES) {
      throw new PayloadTooLargeException({
        code: 'INSPECTION_REQUEST_TOO_LARGE',
        message: 'The request body exceeds the inspection gateway limit',
      });
    }
    const parsed = zInspectionGatewayRequest.omit({ id: true }).safeParse({
      method,
      path,
      query,
      body,
      caller: {
        userId: actor.userId,
        username: user.username,
        role: actor.role,
        impersonatorId: 'impersonatorId' in actor ? actor.impersonatorId ?? null : null,
      },
    });
    if (!parsed.success || hasDotSegment(path)) {
      throw new BadRequestException({ code: 'INVALID_INPUT', message: 'Invalid inspection path or query' });
    }
    return parsed.data;
  }

  private async record(userId: string, call: Omit<InspectionGatewayRequest, 'id'>, status: number | null): Promise<void> {
    try {
      await this.audit.log(userId, INSPECTION_GATEWAY_AUDIT_ACTION, null, null, {
        method: call.method,
        path: call.path,
        status,
      });
    } catch (error) {
      this.logger.warn(`Audit of ${call.method} ${call.path} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function hasDotSegment(path: string): boolean {
  return path.split('/').some((segment) => /^(%2e|\.){1,2}$/i.test(segment));
}
