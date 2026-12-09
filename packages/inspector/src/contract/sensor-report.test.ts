import { INSPECTION_SENSOR_PROTOCOL_VERSION, zSensorReport, zSensorReportResponse } from '@nyabase/common';
import { describe, expect, it } from 'vitest';
import sensorReport from '../__fixtures__/sensor-report.json';

/*
 * __fixtures__/sensor-report.json is the first report `nyabase-sensor run` posted to a mock inspector
 * (fixture /proc tree). Regenerate it when the report shape changes (see tools/sensor/README.md).
 */
const fixture: unknown = sensorReport;

describe('nyabase-sensor report contract', () => {
  it('validates against zSensorReport', () => {
    const parsed = zSensorReport.safeParse(fixture);
    expect(parsed.error).toBeUndefined();
    expect(parsed.success).toBe(true);
  });

  it('is the first report of a run with a snapshot and the proc + artifact capabilities', () => {
    const report = zSensorReport.parse(fixture);
    expect(report.seq).toBe(1);
    expect(report.hello.protocolVersion).toBe(INSPECTION_SENSOR_PROTOCOL_VERSION);
    expect(report.hello.capabilities).toEqual(['proc', 'artifact']);
    expect(report.snapshot?.processes.map((p) => p.pid)).toEqual([100, 101, 102]);
  });

  it('accepts a heartbeat (null snapshot) and enforces the response bounds', () => {
    expect(zSensorReport.safeParse({ ...(fixture as object), seq: 2, snapshot: null }).success).toBe(true);
    expect(zSensorReportResponse.safeParse({ requests: [], nextReportInSeconds: 5 }).success).toBe(false);
  });
});
