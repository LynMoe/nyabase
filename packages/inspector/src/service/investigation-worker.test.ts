import { describe, expect, it } from 'vitest';
import { InvestigationWorker, isTransientFailure, type InvestigationWorkerDeps } from './investigation-worker.js';

describe('investigation worker', () => {
  it('survives database errors in the queue: logs, backs off and carries on', async () => {
    const logs: string[] = [];
    let finishedCalls = 0;
    let claims = 0;
    const deps = {
      investigations: {
        finishedSince: async () => {
          finishedCalls += 1;
          if (finishedCalls === 1) throw new Error('connection terminated');
          return 0;
        },
        claim: async () => {
          claims += 1;
          return null;
        },
      },
      model: 'm', maxPerHour: 10, errorRetryMs: 10, log: (m: string) => logs.push(m),
    } as unknown as InvestigationWorkerDeps;
    const worker = new InvestigationWorker(deps);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      worker.wake();
      const deadline = Date.now() + 2000;
      while (claims === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      await worker.stop();
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(claims).toBeGreaterThan(0);
    expect(logs.some((l) => l.includes('connection terminated'))).toBe(true);
    expect(unhandled).toEqual([]);
  });

  it('classifies "the model never answered" as transient, a wrong answer as a real failure', () => {
    expect(isTransientFailure({ verdict: null, trace: { outcome: 'error' } })).toBe(true);
    expect(isTransientFailure({ verdict: null, trace: { outcome: 'timeout' } })).toBe(true);
    expect(isTransientFailure({ verdict: null, trace: { outcome: 'invalid' } })).toBe(false);
    expect(isTransientFailure({ verdict: {}, trace: { outcome: 'verdict' } })).toBe(false);
  });

  it('drops a stale automatic investigation at claim time without calling the model', async () => {
    const finished: { id: number; state: string; trace: unknown }[] = [];
    let claims = 0;
    const chat = { calls: 0 };
    const deps = {
      investigations: {
        finishedSince: async () => 0,
        claim: async () => (claims++ === 0 ? { id: 7, sha256: 'a'.repeat(64), requestedBy: 'auto' } : null),
        autoCandidates: async () => [],
        finish: async (id: number, state: string, _verdict: unknown, trace: unknown) => void finished.push({ id, state, trace }),
      },
      client: { chat: async () => void (chat.calls += 1) },
      model: 'm', maxPerHour: 10, log: () => undefined,
    } as unknown as InvestigationWorkerDeps;
    const worker = new InvestigationWorker(deps);
    worker.wake();
    await worker.idle();
    await worker.stop();
    expect(finished).toEqual([{ id: 7, state: 'failed', trace: { error: 'no longer wanted', quiet: true } }]);
    expect(chat.calls).toBe(0);
  });
});
