// `e2e.sh up`, inspection phase: waits until the inspector's control link is up (the
// gateway answers), then asks it for a one-time sensor enrollment token per lab server.
// Tokens go to <run dir>/sensor-enroll.env (mode 600); e2e.sh starts the sensors with them.
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InspectionSensorEnrollmentDto, ServerDto } from '@nyabase/common';
import { login } from '../client/api.js';
import { pollUntil } from '../client/poll.js';

function need(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing ${name}`);
  return value;
}

async function main(): Promise<void> {
  const runId = need('E2E_RUN_ID');
  const { api } = await login(need('E2E_BASE_URL'), 'admin', need('E2E_ADMIN_PASSWORD'));
  await pollUntil(async () => {
    await api.get('/admin/inspection/sensors');
    return true;
  }, { what: 'the inspector control link', timeoutMs: 60_000, intervalMs: 1_000 });
  const servers = await api.get<ServerDto[]>('/servers', { scope: 'all' });
  const file = join(need('E2E_RUN_DIR'), 'sensor-enroll.env');
  writeFileSync(file, '', { mode: 0o600 });
  for (const index of need('E2E_SERVERS').split(/\s+/)) {
    const slug = `e2e-${runId}-s${index}`;
    const server = servers.find((entry) => entry.slug === slug);
    if (!server) throw new Error(`server ${slug} not found`);
    const enrollment = await api.post<InspectionSensorEnrollmentDto>('/admin/inspection/sensor-enrollments', {
      serverId: server.id,
    });
    appendFileSync(file, `export E2E_SERVER_${index}_SENSOR_TOKEN='${enrollment.token}'\n`);
    console.log(`sensor enrollment issued for ${slug}`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
