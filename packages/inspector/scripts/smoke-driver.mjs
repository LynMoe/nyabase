// Smoke driver for `inspector serve`: plays the Backend (control link server) and a sensor.
//   1. accepts the inspector's control connection and sends an inventory
//   2. asks the inspector (gateway) for an enrollment token, enrolls a fake sensor over HTTP
//   3. reports the fixture snapshot, waits until findings exist (through the gateway)
// Usage: node smoke-driver.mjs <backend-port> <inspector-url> <fixtures-dir>
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';

const [backendPort, inspectorUrl, fixtures] = [Number(process.argv[2]), process.argv[3], process.argv[4]];
const SERVER = '0a0a0a0a-0000-4000-8000-00000000000a';
const ALICE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const alice = '00000000-0000-4000-8000-0000000000a1';
const admin = { userId: randomUUID(), username: 'smoke-admin', role: 'admin', impersonatorId: null };

const inventory = {
  generatedAt: new Date().toISOString(), revision: 1,
  servers: [{ id: SERVER, name: 'smoke-1' }],
  users: [{ id: alice, username: 'alice', displayName: null, role: 'user', status: 'active' }],
  workloads: [{
    containerId: ALICE, name: 'alice-gpu1', instanceName: `nyc-${ALICE.replace(/-/g, '')}`, serverId: SERVER, ownerId: alice, sharedWith: [],
    routedIp: null, status: 'running', powerIntent: 'running', imageId: null, imageFingerprint: null,
  }],
};

const wss = new WebSocketServer({ port: backendPort, host: '127.0.0.1' });
const pending = new Map();
const socket = await new Promise((resolve) => {
  wss.on('connection', (s, req) => {
    if (req.headers.authorization !== 'Bearer smoke-token') {
      console.error('smoke: wrong control token');
      process.exit(1);
    }
    s.on('message', (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.kind === 'hello') console.log('smoke: hello', JSON.stringify(frame.payload));
      if (frame.kind === 'gateway.response') pending.get(frame.payload.id)?.(frame.payload);
    });
    s.send(JSON.stringify({ ts: Date.now(), kind: 'inventory', payload: inventory }));
    resolve(s);
  });
});

function gateway(method, path, query = {}, body = null) {
  const id = randomUUID();
  return new Promise((resolve) => {
    pending.set(id, resolve);
    socket.send(JSON.stringify({ ts: Date.now(), kind: 'gateway.request', payload: { id, method, path, query, body, caller: admin } }));
  });
}

const sensorPost = async (path, body, credential) => {
  const res = await fetch(`${inspectorUrl}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

const enrollment = await gateway('POST', '/sensor-enrollments', {}, { serverId: SERVER });
if (enrollment.status !== 201) throw new Error(`enrollment failed: ${JSON.stringify(enrollment)}`);
console.log('smoke: install command:', enrollment.body.command.replace(/nyie\.\S+/, 'nyie.<token>'));
const enrolled = await sensorPost('/api/sensor/enroll', { token: enrollment.body.token, hostname: 'smoke-1', bootId: 'b', sensorVersion: 'fake' });
if (enrolled.status !== 200) throw new Error(`enroll failed: ${JSON.stringify(enrolled)}`);

const snapshot = JSON.parse(readFileSync(join(fixtures, 'snapshot-small.json'), 'utf8'));
for (const p of snapshot.processes) p.cgroup = p.cgroup.replace('aaaaaaaabbbbccccddddeeeeeeeeeeee', 'aaaaaaaabbbb4ccc8dddeeeeeeeeeeee');
const hello = { protocolVersion: 1, sensorVersion: 'fake', hostname: 'smoke-1', bootId: 'b', capabilities: ['proc', 'artifact'] };
const report = await sensorPost('/api/sensor/report', { runId: randomUUID(), seq: 1, hello, dropped: 0, snapshot }, enrolled.body.credential);
if (report.status !== 200) throw new Error(`report failed: ${JSON.stringify(report)}`);
console.log('smoke: report accepted, next report in', report.body.nextReportInSeconds, 's');

const deadline = Date.now() + 30_000;
for (;;) {
  const findings = await gateway('GET', '/findings', { active: 'true', limit: '200' });
  if (findings.body.items?.length > 0) {
    const overview = await gateway('GET', '/overview');
    console.log(`smoke: ${findings.body.items.length} active findings; overview counts ${JSON.stringify(overview.body.counts)}`);
    console.log('smoke: OK');
    break;
  }
  if (Date.now() > deadline) throw new Error('no findings within 30 s');
  await new Promise((r) => setTimeout(r, 300));
}
socket.close();
wss.close();
process.exit(0);
