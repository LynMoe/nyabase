import {
  ConflictException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { CreateExecSessionRequest, ExecSessionResponse } from '@nyabase/common';
import { PG_DATABASE } from '../platform/persistence-pg/tokens.js';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { isSharedWith } from '../platform/persistence-pg/container-shares.js';
import type { IncusClientPort, IncusExecWebSocketSession } from '../incus/index.js';
import { EphemeralStore } from '../platform/ephemeral-store.js';
import { SessionRevocationService } from '../iam/session-revocation.service.js';

const UNCLAIMED_TTL_MS = 60_000;
const CLAIMED_TTL_MS = 30 * 60_000;

export interface ConsoleSession {
  sessionId: string;
  actorId: string;
  authVersion: number;
  containerId: string;
  serverId: string;
  instanceName: string;
  command: string[];
  tty: boolean;
  cols: number;
  rows: number;
  /**
   * Opened by a user the container is shared with: the console checks the
   * share again once registered (`stillPermitted`), and unsharing closes it.
   */
  shared: boolean;
  /** `SessionRevocationService` generation of the actor when the session was created. */
  revocationGeneration: number;
  state: 'unclaimed' | 'claimed';
  expiresAt: string;
}

@Injectable()
export class ConsoleSessionService {
  constructor(
    @Inject(PG_DATABASE) private readonly database: Kysely<NyabaseDatabase>,
    private readonly ephemeral: EphemeralStore,
    private readonly revocations: SessionRevocationService,
  ) {}

  async create(
    actorId: string,
    authVersion: number,
    containerId: string,
    request: CreateExecSessionRequest,
    shared: boolean,
  ): Promise<ExecSessionResponse> {
    const row = await this.database
      .selectFrom('control.containers as container')
      .innerJoin('control.container_ssh_routes as route', 'route.container_id', 'container.id')
      .select([
        'container.id as container_id',
        'container.server_id',
        'container.lifecycle_phase',
        'route.instance_name',
        'route.instance_status',
      ])
      .where('container.id', '=', containerId)
      .executeTakeFirst();
    if (
      !row
      || row.lifecycle_phase !== 'active'
      || row.instance_status.toLowerCase() !== 'running'
    ) {
      throw new ConflictException({
        code: 'INSTANCE_BUSY',
        message: 'The container is not ready for an exec session',
      });
    }
    const sessionId = randomUUID();
    const expiresAt = new Date(Date.now() + UNCLAIMED_TTL_MS).toISOString();
    const session: ConsoleSession = {
      sessionId,
      actorId,
      authVersion,
      containerId: row.container_id,
      serverId: row.server_id,
      instanceName: row.instance_name,
      command: [...request.command],
      tty: request.tty,
      cols: request.cols,
      rows: request.rows,
      shared,
      revocationGeneration: this.revocations.generation(actorId),
      state: 'unclaimed',
      expiresAt,
    };
    if (!this.ephemeral.set(
      `console-session:${sessionId}`,
      JSON.stringify(session),
      UNCLAIMED_TTL_MS,
    )) {
      throw new ServiceUnavailableException({
        code: 'CONSOLE_SESSION_UNAVAILABLE',
        message: 'Console session storage is full',
      });
    }
    return {
      sessionId,
      consoleUrl: `/ws/console?sessionId=${encodeURIComponent(sessionId)}`,
      expiresAt,
    };
  }

  async claim(
    sessionId: string,
    actorId: string,
    authVersion: number,
  ): Promise<ConsoleSession | null> {
    const raw = this.ephemeral.get(`console-session:${sessionId}`);
    if (!raw) return null;
    let session: ConsoleSession;
    try {
      session = JSON.parse(raw) as ConsoleSession;
    } catch {
      this.release(sessionId);
      return null;
    }
    if (
      session.sessionId !== sessionId
      || session.actorId !== actorId
      || session.authVersion !== authVersion
      || this.isRevoked(session)
      || session.state !== 'unclaimed'
    ) return null;
    if (!this.ephemeral.set(
      `console-claim:${sessionId}`,
      actorId,
      CLAIMED_TTL_MS,
      true,
    )) return null;
    session.state = 'claimed';
    session.expiresAt = new Date(Date.now() + CLAIMED_TTL_MS).toISOString();
    if (!this.ephemeral.set(
      `console-session:${sessionId}`,
      JSON.stringify(session),
      CLAIMED_TTL_MS,
    )) {
      this.release(sessionId);
      return null;
    }
    const current = await this.database
      .selectFrom('control.containers as container')
      .innerJoin('control.container_ssh_routes as route', 'route.container_id', 'container.id')
      .select([
        'container.server_id',
        'container.instance_name',
        'container.lifecycle_phase',
        'route.instance_name',
        'route.instance_status',
      ])
      .where('container.id', '=', session.containerId)
      .executeTakeFirst();
    if (
      !current
      || current.server_id !== session.serverId
      || current.lifecycle_phase !== 'active'
      || current.instance_name !== session.instanceName
      || current.instance_status.toLowerCase() !== 'running'
    ) {
      this.release(sessionId);
      return null;
    }
    return session;
  }

  /**
   * Whether a console opened by a user the container is shared with may still
   * run: the share must still exist. Read after the console is registered, so
   * an unshare committing after this read reaches it through `closeForContainer`.
   */
  async stillPermitted(session: Pick<ConsoleSession, 'shared' | 'actorId' | 'containerId'>): Promise<boolean> {
    return !session.shared || isSharedWith(this.database, session.containerId, session.actorId);
  }

  /** The actor was disabled, deleted, re-roled or re-keyed since the session was created. */
  isRevoked(session: Pick<ConsoleSession, 'actorId' | 'revocationGeneration'>): boolean {
    return this.revocations.generation(session.actorId) !== session.revocationGeneration;
  }

  release(sessionId: string): void {
    this.ephemeral.delete(`console-session:${sessionId}`);
    this.ephemeral.delete(`console-claim:${sessionId}`);
  }

  /**
   * The Incus exec websocket bridge is the only supported console boundary;
   * reconciliation never opens console sessions directly.
   */
  openExec(
    client: IncusClientPort,
    instanceName: string,
    command: readonly string[],
    options: {
      readonly user?: number;
      readonly group?: number;
      readonly width?: number;
      readonly height?: number;
      readonly tty?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<IncusExecWebSocketSession> {
    return client.openExecWebSockets(
      instanceName,
      {
        command: [...command],
        interactive: options.tty ?? true,
        'wait-for-websocket': true,
        width: options?.width,
        height: options?.height,
        user: options?.user,
        group: options?.group,
      },
      {
        signal: options.signal,
        channels: options.tty === false ? ['0', '1', '2'] : ['0', 'control'],
      },
    );
  }
}
