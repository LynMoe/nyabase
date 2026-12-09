import { INSPECTION_REDACTED, zInspectionSnapshot } from '@nyabase/common';
import { describe, expect, it } from 'vitest';
import sensorSnapshot from '../__fixtures__/sensor-snapshot.json';

/*
 * __fixtures__/sensor-snapshot.json is the output of
 *   nyabase-sensor snapshot --proc tools/sensor/tests/fixtures/proc --clock-ticks 100
 * Regenerate it when the sensor's output shape changes (see tools/sensor/README.md).
 */
const fixture: unknown = sensorSnapshot;

describe('nyabase-sensor snapshot contract', () => {
  it('validates against zInspectionSnapshot', () => {
    const parsed = zInspectionSnapshot.safeParse(fixture);
    expect(parsed.error).toBeUndefined();
    expect(parsed.success).toBe(true);
  });

  it('lists only container processes and redacts secrets', () => {
    const snapshot = zInspectionSnapshot.parse(fixture);
    expect(snapshot.processes.map((p) => p.pid)).toEqual([100, 101, 102]);
    expect(snapshot.processes[0]?.argv).toContain(`--token=${INSPECTION_REDACTED}`);
    expect(JSON.stringify(snapshot)).not.toContain('hunter2');
  });

  it('carries kernel ids as decimal strings and attributes sockets', () => {
    const snapshot = zInspectionSnapshot.parse(fixture);
    expect(snapshot.processes[0]?.netns).toBe('4026532001');
    const listener = snapshot.netns[0]?.sockets.find((s) => s.inode === '5001');
    expect(listener?.pids).toEqual([100]);
    expect(listener?.state).toBe('LISTEN');
  });
});
