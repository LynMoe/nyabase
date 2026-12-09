import { z } from 'zod';
import { ContainerStatus, Role, UserStatus } from '../enums.js';
import { MAX_CONTAINER_SHARES } from '../constants.js';

/*
 * Inspector ↔ Backend control link (design doc, 接口契约 / 清单 + 管理网关).
 * The inspector connects out to the Backend, like the SSH and HTTP proxies:
 *   wss://<backend>/ws/inspector   header `Authorization: Bearer <INSPECTOR_TOKEN>`
 * Frames are JSON `{ ts, kind, payload }` (`ts`: sender's clock, epoch milliseconds as a
 * number; informational only), at most INSPECTION_CONTROL_MAX_FRAME_BYTES.
 * Liveness uses WebSocket ping/pong on both ends.
 *
 * inspector → Backend
 *   hello             InspectionControlHello; first frame. A different `version`
 *                     is closed with 4426 (and logged), like the agent hello.
 *   gateway.response  the answer to one gateway.request
 * Backend → inspector
 *   inventory         the whole InspectionInventory: right after hello, then
 *                     again after every commit that changes it (coalesced; the
 *                     inventory is small, so there are no deltas). The inspector
 *                     never polls and never reads the nyabase database.
 *   gateway.request   one admin API call (`/admin/inspection/*`) for the inspector
 *                     to answer. The Backend has already checked the caller's role
 *                     (GET user_admin, anything else admin) and writes the audit
 *                     row; it answers 503 when no inspector is connected and 504
 *                     after INSPECTION_GATEWAY_TIMEOUT_MS.
 * Holds (P2) will be added as new frame kinds; an old Backend refuses kinds it
 * does not know instead of dropping them silently.
 */

export const INSPECTION_CONTROL_VERSION = 1;
export const INSPECTION_CONTROL_PATH = '/ws/inspector';
export const INSPECTION_CONTROL_MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const INSPECTION_GATEWAY_TIMEOUT_MS = 30_000;
/** Gateway request bodies (after JSON encoding). */
export const INSPECTION_GATEWAY_MAX_REQUEST_BYTES = 256 * 1024;
/** Gateway response bodies (after JSON encoding). */
export const INSPECTION_GATEWAY_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** Gateway error codes the Backend answers with itself (body `{ code, message }`). */
export const INSPECTOR_UNAVAILABLE_CODE = 'INSPECTOR_UNAVAILABLE';
export const INSPECTOR_TIMEOUT_CODE = 'INSPECTOR_TIMEOUT';

export const zInspectionControlHello = z.object({
  version: z.number().int().positive(),
  inspectorVersion: z.string().min(1).max(128),
  /** shadow: decisions are recorded only (P0/P1). */
  mode: z.enum(['shadow']),
}).strict();
export type InspectionControlHello = z.infer<typeof zInspectionControlHello>;

const zId = z.string().uuid();

export const zInspectionInventoryServer = z.object({
  id: zId,
  name: z.string().min(1).max(128),
}).strict();

export const zInspectionInventoryUser = z.object({
  id: zId,
  username: z.string().min(1).max(64),
  displayName: z.string().max(128).nullable(),
  role: z.nativeEnum(Role),
  status: z.nativeEnum(UserStatus),
}).strict();
export type InspectionInventoryUser = z.infer<typeof zInspectionInventoryUser>;

export const zInspectionInventoryWorkload = z.object({
  /** nyabase container id; the inspector's workload id is `nyabase:<containerId>`. */
  containerId: zId,
  name: z.string().min(1).max(64),
  /** Incus instance name `nyc-<32 hex>`; the cgroup is `lxc.payload.<instanceName>`. */
  instanceName: z.string().regex(/^nyc-[0-9a-f]{32}$/),
  serverId: zId,
  ownerId: zId,
  /** Active users it is shared with (they are root inside too). */
  sharedWith: z.array(zId).max(MAX_CONTAINER_SHARES),
  routedIp: z.string().max(15).nullable(),
  status: z.nativeEnum(ContainerStatus),
  powerIntent: z.enum(['running', 'stopped']),
  imageId: zId.nullable(),
  /** The image version the container was created from; links to image hash manifests. */
  imageFingerprint: z.string().max(128).nullable(),
}).strict();
export type InspectionInventoryWorkload = z.infer<typeof zInspectionInventoryWorkload>;

/**
 * P0 (shadow mode) reads only what attribution and the admin views need: each
 * workload's containerId, name, serverId and ownerId, server names and
 * usernames. The rest (sharees, routedIp, status, powerIntent, image) is for the
 * disposition phase of the design (who to notify, which address to restrict,
 * whether a stop is meaningful) and is not otherwise used yet.
 */
export const zInspectionInventory = z.object({
  generatedAt: z.string().datetime(),
  /** Grows with every inventory this Backend process sends; the inspector keeps the newest. */
  revision: z.number().int().nonnegative(),
  servers: z.array(zInspectionInventoryServer),
  /** Owners and share targets of the listed workloads, deduplicated. */
  users: z.array(zInspectionInventoryUser),
  /** Every container that is not deleted (all phases). */
  workloads: z.array(zInspectionInventoryWorkload),
}).strict();
export type InspectionInventory = z.infer<typeof zInspectionInventory>;

export const zInspectionGatewayCaller = z.object({
  userId: zId,
  username: z.string().min(1).max(64),
  role: z.nativeEnum(Role),
  /** The admin acting as `userId` (X-Nyabase-Act-As), or null. */
  impersonatorId: zId.nullable(),
}).strict();
export type InspectionGatewayCaller = z.infer<typeof zInspectionGatewayCaller>;

export const zInspectionGatewayRequest = z.object({
  id: zId,
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  /** The path below /admin/inspection, starting with "/", without the query. */
  path: z.string().regex(/^\/[A-Za-z0-9._~\-/%]*$/).max(512),
  query: z.record(z.string(), z.string().max(1024)),
  body: z.unknown().nullable(),
  caller: zInspectionGatewayCaller,
}).strict();
export type InspectionGatewayRequest = z.infer<typeof zInspectionGatewayRequest>;

export const zInspectionGatewayResponse = z.object({
  id: zId,
  status: z.number().int().min(200).max(599),
  /** JSON body; errors use the Backend's error shape `{ code, message, details? }`. */
  body: z.unknown().nullable(),
}).strict();
export type InspectionGatewayResponse = z.infer<typeof zInspectionGatewayResponse>;

/** Minimum role for a gateway call: reads are user_admin, every write is admin. */
export function inspectionGatewayMinimumRole(method: InspectionGatewayRequest['method']): Role {
  return method === 'GET' ? Role.UserAdmin : Role.Admin;
}
