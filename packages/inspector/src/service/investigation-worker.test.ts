import { describe, expect, it } from 'vitest';
import { InvestigationWorker, type InvestigationWorkerDeps } from './investigation-worker.js';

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
});
