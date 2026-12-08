import { describe, expect, it } from 'vitest';
import { goBinary, makeProcess, Rng } from '../eval/synthetic-builders.js';
import { evaluateSignatures } from '../pipeline/evaluate.js';
import { defaultKbDir } from './default-dir.js';
import { loadKb } from './load.js';
import { familyCategoryProblems } from './check.js';

const loaded = loadKb(defaultKbDir());
const r = new Rng(3);

function evidenceOf(comm: string, argv: string[], binary: ReturnType<typeof goBinary> | null, over: Record<string, unknown> = {}) {
  const process = makeProcess(r, { comm, argv, ...(binary ? { exeSha256: binary.sha256 } : {}), ...over });
  const extraction = { workloads: [], processes: [process], netns: [], endpoints: [], binaries: new Map(binary ? [[binary.sha256, binary]] : []), missingFacts: [], hostProcesses: 0 };
  return evaluateSignatures(loaded, extraction as never, '2026-12-08T00:00:00Z');
}
const strongIn = (list: ReturnType<typeof evidenceOf>, category: string) => list.filter((e) => e.category === category && e.grade !== 'weak').map((e) => e.producer);

describe('false-positive regressions (strong / definite)', () => {
  it('a Go proxy / tunnel that links wireguard is not a mesh VPN', () => {
    const frpc = goBinary('f'.repeat(64), 'github.com/fatedier/frp/cmd/frpc', ['golang.zx2c4.com/wireguard', 'golang.zx2c4.com/wireguard/wgctrl']);
    const found = evidenceOf('frpc', ['frpc', '-c', 'frpc.toml'], frpc);
    expect(strongIn(found, 'mesh_vpn')).toEqual([]);
    expect(strongIn(found, 'tunnel')).toContain('frp-go-main');
  });

  it('tailscale strings alone (mihomo, sing-box embed the library) are weak; tailscaled stays definite by its main module', () => {
    const mihomo = goBinary('a'.repeat(64), 'github.com/metacubex/mihomo', [], ['https://controlplane.tailscale.comno']);
    expect(strongIn(evidenceOf('mihomo', ['mihomo'], mihomo), 'mesh_vpn')).toEqual([]);
    const tailscaled = goBinary('b'.repeat(64), 'tailscale.com/cmd/tailscaled', [], ['https://controlplane.tailscale.comno']);
    expect(strongIn(evidenceOf('tailscaled', ['tailscaled'], tailscaled), 'mesh_vpn')).toContain('tailscale-go-main');
  });

  it('brook (cfargotunnel.com) is not cloudflared', () => {
    const brook = goBinary('c'.repeat(64), 'github.com/txthinking/brook/cli/brook', [], ['ocsp_revoked.cfargotunnel.combad key']);
    expect(strongIn(evidenceOf('brook', ['brook'], brook), 'tunnel')).toEqual([]);
  });

  it('one-api / new-api only counts when it listens beyond loopback', () => {
    const newApi = goBinary('d'.repeat(64), 'github.com/Calcium-Ion/new-api', []);
    const local = evidenceOf('new-api', ['new-api'], newApi, { listening: [{ protocol: 'tcp', address: '127.0.0.1', port: 3000 }] });
    expect(strongIn(local, 'proxy_service')).toEqual([]);
    expect(local.some((e) => e.producer === 'one-api-go-binary' && e.grade === 'weak')).toBe(true);
    const exposed = evidenceOf('new-api', ['new-api'], newApi, { listening: [{ protocol: 'tcp', address: '0.0.0.0', port: 3000 }] });
    expect(strongIn(exposed, 'proxy_service').sort()).toEqual(['one-api-go-main', 'one-api-name']);
  });

  it('shared names: Ory Hydra, the AWS X-Ray daemon, `vim sqlmap.py`, `pip install sshuttle`, autossh -L', () => {
    const none = (comm: string, argv: string[], extra: Record<string, unknown> = {}) => expect(evidenceOf(comm, argv, null, extra).filter((e) => e.grade !== 'weak').map((e) => e.producer), argv.join(' ')).toEqual([]);
    none('hydra', ['hydra', 'serve', 'all', '--dsn', 'postgres://u@db/h']);
    none('xray', ['/usr/bin/xray', '-o', '-n', 'us-east-1']);
    none('vim', ['vim', 'sqlmap.py']);
    none('pip', ['pip', 'install', 'sshuttle']);
    none('autossh', ['autossh', '-M', '0', '-N', '-L', '6006:localhost:6006', 'me@lab']);
  });

  it('the real shapes still hit strong', () => {
    const strong = (comm: string, argv: string[], extra: Record<string, unknown> = {}) => evidenceOf(comm, argv, null, extra).filter((e) => e.grade === 'strong').map((e) => e.producer);
    expect(strong('hydra', ['hydra', '-l', 'root', '-P', 'p.txt', 'ssh://203.0.113.9'])).toContain('hydra-name');
    expect(strong('xray', ['xray', 'run', '-c', 'c.json'])).toContain('xray-name');
    expect(strong('python3', ['python3', '/opt/sqlmap/sqlmap.py', '-u', 'http://t'], { scriptPath: '/opt/sqlmap/sqlmap.py' })).toContain('pentest-sqlmap');
    expect(strong('autossh', ['autossh', '-M', '0', '-N', '-R', '2222:localhost:22', 'u@203.0.113.9'])).toContain('autossh-name');
  });

  it('every signature agrees with its family on the category', () => {
    expect(familyCategoryProblems(loaded.kb)).toEqual([]);
  });

  it('the family / category check catches a mismatch', () => {
    const bad = { ...loaded.kb, signatures: loaded.kb.signatures.map((sig) => (sig.id === 'hysteria-server' ? { ...sig, family: 'hysteria' } : sig)) };
    expect(familyCategoryProblems(bad)).toEqual([expect.stringMatching(/hysteria-server: family hysteria belongs to proxy_client, not proxy_service/)]);
  });
});
