import { describe, expect, it } from 'vitest';
import { DEFAULT_BINARY, DEFAULT_PROCESS } from '../kb/check.js';
import { defaultKbDir } from '../kb/default-dir.js';
import { loadKb } from '../kb/load.js';
import { endpointFactsOf } from './extract.js';
import type { Extraction } from './extract.js';
import { evaluateSignatures } from './evaluate.js';

const loaded = loadKb(defaultKbDir());
const empty: Extraction = { workloads: [], processes: [], netns: [], endpoints: [], binaries: new Map(), missingFacts: [], hostProcesses: 0 };
const at = '2026-12-08T00:00:00Z';

describe('evaluateSignatures', () => {
  it('turns process, binary, yara and netns facts into evidence with sources by kind', () => {
    const binary = { ...DEFAULT_BINARY, sha256: 'b'.repeat(64), yara: ['nb_frp'], goBuildInfo: { goVersion: 'go1.22', path: 'github.com/fatedier/frp/cmd/frpc', mainModule: 'github.com/fatedier/frp', deps: [], settings: {} } };
    const process = { ...DEFAULT_PROCESS, comm: 'frpc', argv: ['frpc', '-c', 'a.toml'], exePath: '/bin/frpc', exeSha256: binary.sha256 };
    const ex: Extraction = {
      ...empty, processes: [process], binaries: new Map([[binary.sha256, binary]]),
      netns: [{ workload: process.workload, inode: '1', interfaces: [], extraInterfaces: ['tailscale0'], listeningCount: 0, establishedCount: 0, inboundPeers: 0 }],
    };
    const evidence = evaluateSignatures(loaded, ex, at);
    const by = (producer: string) => evidence.find((e) => e.producer === producer);
    expect(by('frp-name-config')).toMatchObject({ source: 'signature', grade: 'strong', category: 'tunnel', family: 'frp' });
    expect(by('frp-go-main')).toMatchObject({ source: 'static', grade: 'definite', subject: { kind: 'binary' } });
    expect(by('frp-yara-frp')?.source).toBe('static');
    expect(by('tailscale-iface')).toMatchObject({ source: 'traffic', grade: 'definite', subject: { kind: 'netns' } });
    expect(by('frp-go-main')?.detail).toContain('github.com/fatedier/frp/cmd/frpc');
  });
  it('is stable: the same facts give the same evidence ids', () => {
    const ex: Extraction = { ...empty, processes: [{ ...DEFAULT_PROCESS, comm: 'xmrig', argv: ['xmrig'] }] };
    expect(evaluateSignatures(loaded, ex, at).map((e) => e.id)).toEqual(evaluateSignatures(loaded, ex, 'later').map((e) => e.id));
  });
  it('matches endpoint intelligence: listed domains are weak (a destination is not identity), the site fake-ip range is not listed', () => {
    const ex: Extraction = { ...empty, endpoints: [endpointFactsOf('203.0.113.1', 443, 'tcp', ['api.wandb.ai']), endpointFactsOf('198.18.3.4', 443, 'tcp'), endpointFactsOf('10.0.0.1', 443, 'tcp')] };
    const evidence = evaluateSignatures(loaded, ex, at);
    expect(evidence.find((e) => e.category === 'tracking')).toMatchObject({ grade: 'weak', source: 'kb', family: 'wandb' });
    expect(evidence).toHaveLength(1);
  });
});
