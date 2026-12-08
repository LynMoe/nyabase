import { describe, expect, it, vi } from 'vitest';
import { Module, ServiceUnavailableException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { INSPECTION_GATEWAY_MAX_REQUEST_BYTES, Role } from '@nyabase/common';
import { AuditService } from '../iam/audit.service.js';
import { InspectionGatewayController } from './inspection-gateway.controller.js';
import { InspectorGateway } from './inspector-gateway.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const actor = { userId: USER_ID, role: Role.Admin, authKind: 'jwt', authVersion: 0 } as never;
const user = { id: USER_ID, username: 'root' } as never;

function setup(result: unknown = { status: 200, body: { ok: true } }) {
  const request = vi.fn(async () => {
    if (result instanceof Error) throw result;
    return result;
  });
  const log = vi.fn(async () => undefined);
  const controller = new InspectionGatewayController({ request } as never, { log } as never);
  const response = { status: vi.fn() };
  const req = (url: string, body: unknown = undefined, query: Record<string, unknown> = {}) => ({
    originalUrl: url, query, body,
  });
  return { controller, request, log, response, req };
}

describe('InspectionGatewayController', () => {
  it('forwards a read with path, query and caller, and does not audit it', async () => {
    const { controller, request, log, response, req } = setup({ status: 200, body: { items: [] } });
    const body = await controller.get(
      req('/api/admin/inspection/findings?active=true', undefined, { active: 'true' }) as never,
      response as never, actor, user,
    );
    expect(body).toEqual({ items: [] });
    expect(request).toHaveBeenCalledWith({
      method: 'GET',
      path: '/findings',
      query: { active: 'true' },
      body: null,
      caller: { userId: USER_ID, username: 'root', role: Role.Admin, impersonatorId: null },
    });
    expect(response.status).toHaveBeenCalledWith(200);
    expect(log).not.toHaveBeenCalled();
  });

  it('relays the inspector status and audits a write with method, path and status', async () => {
    const { controller, log, response, req } = setup({ status: 202, body: { queued: true } });
    await controller.post(
      req('/api/admin/inspection/binaries/abc/investigate', {}) as never, response as never, actor, user,
    );
    expect(response.status).toHaveBeenCalledWith(202);
    expect(log).toHaveBeenCalledWith(USER_ID, 'inspection.gateway', null, null, {
      method: 'POST', path: '/binaries/abc/investigate', status: 202,
    });
  });

  it('audits a write that failed with the error status and the allow-listed body keys', async () => {
    const { controller, log, response, req } = setup(new ServiceUnavailableException({ code: 'INSPECTOR_UNAVAILABLE' }));
    await expect(controller.put(
      req('/api/admin/inspection/binaries/abc/verdict', { category: 'tunnel', family: 7, note: 'free text' }) as never,
      response as never, actor, user,
    )).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(log).toHaveBeenCalledWith(USER_ID, 'inspection.gateway', null, null, {
      method: 'PUT', path: '/binaries/abc/verdict', status: 503, category: 'tunnel',
    });
  });

  it('refuses dot segments, repeated query keys and oversized bodies without forwarding', async () => {
    const { controller, request, response, req } = setup();
    await expect(controller.get(req('/api/admin/inspection/a/../b') as never, response as never, actor, user))
      .rejects.toMatchObject({ status: 400 });
    await expect(controller.get(req('/api/admin/inspection/a/%2e%2e/b') as never, response as never, actor, user))
      .rejects.toMatchObject({ status: 400 });
    await expect(controller.get(
      req('/api/admin/inspection/a?x=1&x=2', undefined, { x: ['1', '2'] }) as never, response as never, actor, user,
    )).rejects.toMatchObject({ status: 400 });
    await expect(controller.post(
      req('/api/admin/inspection/a', { pad: 'x'.repeat(INSPECTION_GATEWAY_MAX_REQUEST_BYTES) }) as never,
      response as never, actor, user,
    )).rejects.toMatchObject({ status: 413 });
    expect(request).not.toHaveBeenCalled();
  });

  it('does not let a user_admin write (defence in depth next to RolesGuard)', async () => {
    const { controller, request, response, req } = setup();
    await expect(controller.post(
      req('/api/admin/inspection/a', {}) as never, response as never,
      { ...(actor as object), role: Role.UserAdmin } as never, user,
    )).rejects.toBeDefined();
    expect(request).not.toHaveBeenCalled();
  });
});

describe('InspectionGatewayController over HTTP', () => {
  it('matches nested paths, forwards query and body and relays the status', async () => {
    const calls: unknown[] = [];
    const gateway = {
      request: async (call: unknown) => {
        calls.push(call);
        return { status: 201, body: { echoed: true } };
      },
    };
    @Module({
      controllers: [InspectionGatewayController],
      providers: [
        { provide: InspectorGateway, useValue: gateway },
        { provide: AuditService, useValue: { log: async () => undefined } },
      ],
    })
    class TestModule {}
    const app = await NestFactory.create(TestModule, { logger: false });
    app.setGlobalPrefix('api');
    app.use((req: { actor?: unknown; user?: unknown }, _res: unknown, next: () => void) => {
      req.actor = actor;
      req.user = user;
      next();
    });
    await app.listen(0, '127.0.0.1');
    try {
      const base = await app.getUrl();
      const reply = await fetch(`${base}/api/admin/inspection/binaries/abc/verdict?x=1`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ verdict: 'allowed' }),
      });
      expect(reply.status).toBe(201);
      expect(await reply.json()).toEqual({ echoed: true });
      expect(calls).toEqual([expect.objectContaining({
        method: 'PUT', path: '/binaries/abc/verdict', query: { x: '1' }, body: { verdict: 'allowed' },
      })]);
    } finally {
      await app.close();
    }
  });
});
