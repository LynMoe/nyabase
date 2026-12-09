// Container inspector, full stack, shadow mode: the run-scoped sensors on the lab hosts, the
// inspector service, the Backend gateway. Real prohibited-software artifacts run inside a real
// container: the genuine frpc binary renamed to pt_main_thread, a tailscale-named tun device and
// an ssh reverse tunnel that stays alive. Nothing connects out of the guest (frpc dials a
// loopback port nobody listens on; the ssh client waits on a silent local listener).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import type {
  AuditListResponse,
  ContainerDto,
  InspectionBinaryDetailDto,
  InspectionFindingDto,
} from '@nyabase/common';
import { Harness, type TestUser } from '../client/harness.js';
import { InspectionClient } from '../client/inspection.js';
import { pollUntil, sleep } from '../client/poll.js';
import { tryLoadState } from '../client/state.js';

const FRPC_PATH = process.env.E2E_FRPC_BINARY?.trim() || '/root/nyabase/.local/inspector/corpus/frp/frpc';
const enabled = tryLoadState()?.inspection?.enabled === true && existsSync(FRPC_PATH);

describe('container inspection', { skip: enabled ? false : 'inspector not started (E2E_INSPECTION=0) or no frpc binary' }, () => {
  let h: Harness;
  let inspection: InspectionClient;
  let owner: TestUser;
  let container: ContainerDto;
  let instance: string;
  const t0 = Date.now();
  const seconds = (): string => `${((Date.now() - t0) / 1000).toFixed(0)}s`;
  const frpcSha = createHash('sha256').update(existsSync(FRPC_PATH) ? readFileSync(FRPC_PATH) : '').digest('hex');
  let startedAt = 0;

  /** Runs a shell line as root in the guest. */
  const guest = (command: string): Promise<string> => h.incus(h.server, ['exec', instance, '--', 'sh', '-c', command]);

  /** Streams a local file into the guest (`incus exec … cat > path`, mode applied afterwards). */
  async function pushFile(local: string, path: string, mode: string): Promise<void> {
    const remote = `incus exec ${instance} -- sh -c 'cat > ${path} && chmod ${mode} ${path}'`;
    const [file, args] = h.server.ssh === 'local'
      ? ['bash', ['-c', remote]]
      : ['ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', h.server.ssh, remote]];
    await new Promise<void>((resolve, reject) => {
      const child = spawn(file!, args as string[], { stdio: [ 'pipe', 'ignore', 'pipe' ] });
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`push to ${path} failed (${code}): ${stderr}`))));
      child.stdin.end(readFileSync(local));
    });
  }

  function activeFindings(): Promise<InspectionFindingDto[]> {
    return inspection.findings({ containerId: container.id, active: true, limit: 200 }).then((page) => page.items);
  }

  before(async () => {
    h = await Harness.start();
    inspection = new InspectionClient(h.api);
    owner = await h.newUser('inspect');
    await h.grantServer(owner, h.server);
    container = await h.createContainer(owner, h.server);
    instance = container.instanceName!;
  });
  after(async () => {
    if (instance) {
      await guest('pkill -f [p]t_main_thread; pkill -x ssh; pkill -f [t]ime.sleep; ip link del tailscale0 2>/dev/null; true').catch(() => undefined);
    }
    await h?.cleanup();
  });

  it('every lab host has an online sensor', async () => {
    const sensors = await pollUntil(async () => {
      const list = await inspection.sensors();
      const wanted = h.state.servers.every((server) => list.some((s) => s.serverId === server.id && s.state === 'online' && s.lastSnapshotAt));
      return wanted ? list : undefined;
    }, { what: 'sensors online', timeoutMs: 120_000, intervalMs: 3_000 });
    console.log(`sensors online with a snapshot after ${seconds()}: ${sensors.map((s) => s.hostname).join(', ')}`);
    const overview = await inspection.overview();
    assert.equal(overview.mode, 'shadow');
  });

  it('starts the prohibited software inside the container', async () => {
    await guest('mkdir -p /usr/local/bin');
    await pushFile(FRPC_PATH, '/usr/local/bin/pt_main_thread', '755');
    await guest(
      'printf \'serverAddr = "127.0.0.1"\\nserverPort = 7000\\nloginFailExit = false\\n\\n[[proxies]]\\nname = "e2e"\\ntype = "tcp"\\nlocalIP = "127.0.0.1"\\nlocalPort = 22\\nremotePort = 6000\\n\' > /tmp/frpc.toml',
    );
    await guest('nohup setsid /usr/local/bin/pt_main_thread -c /tmp/frpc.toml >/tmp/frpc.log 2>&1 </dev/null &');
    // A harmless long-lived process of a benign binary, for the verdict step.
    await guest('nohup setsid sleep 3600 >/dev/null 2>&1 </dev/null &');
    startedAt = Date.now();
    await sleep(1_000);
    const running = await guest('pgrep -c -f [p]t_main_thread || true');
    assert.ok(Number(running.trim()) >= 1, 'frpc keeps running (retrying its connection)');
  });

  it('tun device named like a mesh VPN interface', async () => {
    // Needs /dev/net/tun in the guest; the platform does not pass it. Create the node when allowed.
    const out = await guest(
      '(test -e /dev/net/tun || (mkdir -p /dev/net && mknod /dev/net/tun c 10 200)) 2>&1; ip tuntap add dev tailscale0 mode tun 2>&1 && ip link show tailscale0 | head -1',
    ).catch((error: unknown) => `ERR ${error instanceof Error ? error.message : String(error)}`);
    console.log(`tailscale0: ${out.trim().split('\n').pop()}`);
    assert.ok(!out.startsWith('ERR'), `tailscale0 could not be created: ${out}`);
  });

  it('an ssh reverse tunnel that stays alive', async () => {
    // A listener that accepts into its backlog and never speaks: ssh (no ConnectTimeout) waits for the
    // server banner forever, with the genuine argv of a reverse tunnel.
    await guest(
      'nohup setsid python3 -c "import socket,time; s=socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind((\'127.0.0.1\', 2222)); s.listen(8); time.sleep(3600)" >/dev/null 2>&1 </dev/null &',
    );
    await sleep(500);
    await guest(
      'nohup setsid ssh -N -R 18080:localhost:22 -o BatchMode=yes -o ExitOnForwardFailure=yes -p 2222 nobody@127.0.0.1 >/dev/null 2>&1 </dev/null &',
    );
    await sleep(500);
    const alive = await guest('pgrep -c -x ssh || true');
    assert.ok(Number(alive.trim()) >= 1, 'the ssh client waits on the silent listener');
  });

  let frpFinding: InspectionFindingDto;
  it('the inspector analyzes the executable and raises a definite frp finding', async () => {
    let analysedAt = 0;
    frpFinding = await pollUntil(async () => {
      if (!analysedAt) {
        const binary = await inspection.binary(frpcSha).catch(() => null);
        if (binary?.factsState === 'analyzed') analysedAt = Date.now();
      }
      const found = (await activeFindings()).find((f) => f.category === 'tunnel' && f.family === 'frp' && f.grade === 'definite');
      return found;
    }, { what: 'definite frp finding', timeoutMs: 300_000, intervalMs: 3_000 });
    console.log(
      `frp definite after ${((Date.now() - startedAt) / 1000).toFixed(0)}s from start`
      + `${analysedAt ? ` (artifact analyzed after ${((analysedAt - startedAt) / 1000).toFixed(0)}s)` : ''}`,
    );
    assert.equal(frpFinding.workload.containerId, container.id);
    assert.equal(frpFinding.workload.ownerUsername, owner.username);
    const detail = await inspection.finding(frpFinding.id);
    assert.ok(detail.evidence.some((e) => e.grade === 'definite'), 'definite evidence recorded');
  });

  it('the binary detail carries the Go build info', async () => {
    const binary: InspectionBinaryDetailDto = await inspection.binary(frpcSha);
    assert.equal(binary.factsState, 'analyzed');
    assert.equal(binary.facts?.goPath, 'github.com/fatedier/frp/cmd/frpc');
    assert.ok(binary.exePaths.includes('/usr/local/bin/pt_main_thread'), `exe paths ${binary.exePaths.join(',')}`);
    assert.ok(binary.workloads.some((w) => w.containerId === container.id));
  });

  it('triage: the overview counts by status and every listed binary carries its triage', async () => {
    const { counts } = await inspection.overview();
    assert.equal(counts.undecidedBinaries, counts.triage.needed);
    assert.equal(counts.undecidedOtherGroups, counts.triage.neededScripts);
    for (const scope of ['needed', 'awaiting', 'auto'] as const) {
      const page = await inspection.binaries({ triage: scope, limit: 200 });
      for (const item of page.items) assert.equal(item.triage.status, scope, `${item.sha256} listed under ${scope}`);
    }
    const detail = await inspection.binary(frpcSha);
    assert.ok(Array.isArray(detail.triage.flags) && Array.isArray(detail.triage.clues), 'the binary detail has a triage section');
  });

  it('a mesh VPN finding on the network namespace', async () => {
    const finding = await pollUntil(async () => (await activeFindings()).find((f) => f.category === 'mesh_vpn' && f.subject.kind === 'netns'), {
      what: 'mesh_vpn finding on the netns subject',
      timeoutMs: 120_000,
      intervalMs: 3_000,
    });
    assert.equal(finding.family, 'tailscale');
  });

  it('a tunnel finding for the ssh reverse forward', async () => {
    const finding = await pollUntil(
      async () => (await activeFindings()).find((f) => f.category === 'tunnel' && f.subject.kind === 'process' && /ssh/.test(f.subject.label)),
      { what: 'ssh reverse tunnel finding', timeoutMs: 120_000, intervalMs: 3_000 },
    );
    console.log(`ssh -R finding: ${finding.grade} (${finding.subject.label})`);
  });

  it('a human verdict through the gateway on a benign binary', async () => {
    const sleepSha = (await guest('sha256sum "$(readlink -f "$(command -v sleep)")"')).trim().split(/\s+/)[0]!;
    const before = await pollUntil(async () => inspection.binary(sleepSha).catch(() => undefined), {
      what: 'the sleep binary to be reported',
      timeoutMs: 120_000,
      intervalMs: 3_000,
    });
    assert.equal(before.verdict, null);
    const put = await inspection.putVerdict(sleepSha, { category: 'benign', family: null, explainsProcess: false, note: 'e2e: coreutils sleep' });
    assert.equal(put.verdict?.by, 'human');
    assert.equal(put.verdict?.category, 'benign');
    assert.equal((await inspection.binary(sleepSha)).verdict?.note, 'e2e: coreutils sleep');
    await inspection.deleteVerdict(sleepSha);
    assert.equal((await inspection.binary(sleepSha)).verdict, null, 'withdrawn');
  });

  it('the gateway writes audit rows for writes', async () => {
    const audit = await h.api.get<AuditListResponse>('/audit', { action: 'inspection.gateway', offset: 0 });
    const paths = JSON.stringify(audit.items);
    assert.ok(audit.items.length >= 2, `audit rows: ${audit.items.length}`);
    assert.match(paths, /verdict/);
  });

  it('stopping the software turns the findings inactive', async () => {
    const stoppedAt = Date.now();
    await guest('pkill -f [p]t_main_thread; pkill -x ssh; pkill -f [t]ime.sleep; ip link del tailscale0; true');
    const remaining = await pollUntil(async () => {
      const mine = await activeFindings();
      const prohibited = mine.filter((f) => ['tunnel', 'mesh_vpn'].includes(f.category));
      return prohibited.length === 0 ? mine : undefined;
    }, { what: 'findings to become inactive', timeoutMs: 120_000, intervalMs: 3_000 });
    console.log(`findings inactive after ${((Date.now() - stoppedAt) / 1000).toFixed(0)}s (${remaining.length} other active)`);
    const all = await inspection.findings({ containerId: container.id, active: false, limit: 200 });
    assert.ok(all.items.some((f) => f.id === frpFinding.id), 'the frp finding is kept as inactive history');
  });
});
