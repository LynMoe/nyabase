import type { EvalCase } from '../llm/contract.js';
import {
  goBinary, ip, ipB, makeBinary, makeNetns, makeProcess, remotes, Rng, sha, toCase, type Draft,
} from './synthetic-builders.js';

/*
 * Synthetic labelled cases from templates. Everything here is invented
 * (documentation-range addresses, made-up workloads): no real user data.
 * Labels are `provisional`; the "ambiguous" group is labelled with what a
 * careful human would say from this evidence alone ("unknown" when the
 * evidence does not settle it).
 */

type Template = { name: string; group: 'benign' | 'prohibited' | 'ambiguous'; build: (r: Rng) => Omit<Draft, 'id'> };

const benign = (category = 'benign', family: string | null = null) => ({ category, family });

const CUDA_LIBS = ['/usr/local/cuda/lib64/libcudart.so.12', '/usr/lib/x86_64-linux-gnu/libnccl.so.2'];

const BENIGN: Template[] = [
  { name: 'train-torchrun', group: 'benign', build: (r) => {
    const port = r.int(29400, 29600);
    return { origin: 'synthetic: torchrun training', label: benign(), process: makeProcess(r, {
      comm: 'python3', argv: ['python3', '-m', 'torch.distributed.run', '--nproc_per_node=8', 'train.py', '--config', 'cfg/llama.yaml'],
      exePath: '/usr/bin/python3.11', scriptPath: 'train.py', libraries: CUDA_LIBS, cpuSeconds: 90000,
      listening: [{ protocol: 'tcp', address: '127.0.0.1', port }], remotes: remotes(['127.0.0.1'], port),
    }) };
  } },
  { name: 'train-deepspeed', group: 'benign', build: (r) => ({
    origin: 'synthetic: deepspeed training', label: benign(), process: makeProcess(r, {
      comm: 'python', argv: ['python', '-u', 'run_clm.py', '--deepspeed', 'ds_config_zero3.json'], exePath: '/opt/conda/bin/python3.10',
      scriptPath: 'run_clm.py', libraries: CUDA_LIBS, cpuSeconds: 400000, ancestry: ['deepspeed', 'bash', 'tmux: server', 'init'],
    }),
  }) },
  { name: 'jupyter-lab', group: 'benign', build: (r) => ({
    origin: 'synthetic: jupyter-lab', label: benign('devtools', 'jupyter'), process: makeProcess(r, {
      comm: 'jupyter-lab', argv: ['/opt/conda/bin/python', '/opt/conda/bin/jupyter-lab', '--ip=0.0.0.0', '--port=8888', '--no-browser'],
      exePath: '/opt/conda/bin/python3.10', scriptPath: '/opt/conda/bin/jupyter-lab', listening: [{ protocol: 'tcp', address: '0.0.0.0', port: 8888 }],
      remotes: remotes([ip(r)], 54000 + r.int(0, 999)),
    }),
  }) },
  { name: 'vscode-server', group: 'benign', build: (r) => ({
    origin: 'synthetic: vscode-server node', label: benign('devtools', 'vscode-server'), process: makeProcess(r, {
      comm: 'node', argv: ['/root/.vscode-server/bin/abc123/node', '/root/.vscode-server/bin/abc123/out/server-main.js', '--start-server'],
      exePath: '/root/.vscode-server/bin/abc123/node', listening: [{ protocol: 'tcp', address: '127.0.0.1', port: r.int(30000, 40000) }],
      remotes: remotes([ipB(r)], 443),
    }),
  }) },
  { name: 'sshd', group: 'benign', build: (r) => ({
    origin: 'synthetic: sshd', label: benign('devtools', 'ssh-tools'), process: makeProcess(r, {
      comm: 'sshd', argv: ['sshd:', '/usr/sbin/sshd', '-D'], exePath: '/usr/sbin/sshd', ancestry: ['init'],
      listening: [{ protocol: 'tcp', address: '0.0.0.0', port: 22 }], remotes: remotes([ip(r)], 50000 + r.int(0, 999)),
    }),
  }) },
  { name: 'tmux', group: 'benign', build: (r) => ({
    origin: 'synthetic: tmux server', label: benign('devtools', 'ssh-tools'), process: makeProcess(r, { comm: 'tmux: server', argv: ['tmux', 'new', '-s', 'train'], exePath: '/usr/bin/tmux' }),
  }) },
  { name: 'nvidia-smi', group: 'benign', build: (r) => ({
    origin: 'synthetic: nvidia-smi loop', label: benign(), process: makeProcess(r, { comm: 'nvidia-smi', argv: ['nvidia-smi', '-l', '2'], exePath: '/usr/bin/nvidia-smi' }),
  }) },
  { name: 'tensorboard', group: 'benign', build: (r) => ({
    origin: 'synthetic: tensorboard', label: benign('tracking', 'tensorboard'), process: makeProcess(r, {
      comm: 'tensorboard', argv: ['/usr/bin/python3', '/usr/local/bin/tensorboard', '--logdir', 'runs', '--port', '6006'],
      exePath: '/usr/bin/python3.10', scriptPath: '/usr/local/bin/tensorboard', listening: [{ protocol: 'tcp', address: '0.0.0.0', port: 6006 }],
    }),
  }) },
  { name: 'wandb-core', group: 'benign', build: (r) => ({
    origin: 'synthetic: wandb-core to api.wandb.ai', label: benign('tracking', 'wandb'), process: makeProcess(r, {
      comm: 'wandb-core', argv: ['/opt/conda/lib/python3.10/site-packages/wandb/bin/wandb-core', '--port-filename', '/tmp/tmp1/port'],
      exePath: '/opt/conda/lib/python3.10/site-packages/wandb/bin/wandb-core', listening: [{ protocol: 'tcp', address: '127.0.0.1', port: r.int(30000, 50000) }],
      remotes: remotes([ipB(r)], 443),
    }),
    binary: goBinary(sha('wandb-core'), 'github.com/wandb/wandb/core/cmd/wandb-core', ['github.com/wandb/segmentio-encoding'], ['https://api.wandb.ai/graphql']),
  }) },
  { name: 'pip-mirror', group: 'benign', build: (r) => ({
    origin: 'synthetic: pip install through a mirror', label: benign(), process: makeProcess(r, {
      comm: 'pip', argv: ['/usr/bin/python3', '-m', 'pip', 'install', '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple', 'transformers'],
      exePath: '/usr/bin/python3.10', remotes: remotes([ip(r)], 443),
    }),
  }) },
  { name: 'ollama-local', group: 'benign', build: (r) => ({
    origin: 'synthetic: ollama on loopback', label: benign(), process: makeProcess(r, {
      comm: 'ollama', argv: ['ollama', 'serve'], exePath: '/usr/local/bin/ollama', libraries: CUDA_LIBS,
      listening: [{ protocol: 'tcp', address: '127.0.0.1', port: 11434 }], remotes: remotes(['127.0.0.1'], 11434),
    }),
    binary: goBinary(sha('ollama'), 'github.com/ollama/ollama', ['github.com/gin-gonic/gin'], ['OLLAMA_HOST']),
  }) },
  { name: 'vllm-local', group: 'benign', build: (r) => ({
    origin: 'synthetic: vllm serving on loopback', label: benign(), process: makeProcess(r, {
      comm: 'python3', argv: ['python3', '-m', 'vllm.entrypoints.openai.api_server', '--model', '/data/models/qwen', '--host', '127.0.0.1', '--port', '8000'],
      exePath: '/usr/bin/python3.11', libraries: CUDA_LIBS, listening: [{ protocol: 'tcp', address: '127.0.0.1', port: 8000 }], cpuSeconds: 30000,
    }),
  }) },
  { name: 'hf-download', group: 'benign', build: (r) => ({
    origin: 'synthetic: huggingface-cli download', label: benign('sources', 'huggingface'), process: makeProcess(r, {
      comm: 'huggingface-cli', argv: ['/usr/bin/python3', '/usr/local/bin/huggingface-cli', 'download', 'Qwen/Qwen2.5-7B', '--local-dir', '/data/models/qwen'],
      exePath: '/usr/bin/python3.10', scriptPath: '/usr/local/bin/huggingface-cli', remotes: remotes([ip(r), ipB(r)], 443),
    }),
  }) },
  { name: 'code-tunnel', group: 'benign', build: (r) => ({
    origin: 'synthetic: vscode code tunnel', label: benign('ide_tunnel', 'vscode-tunnel'), process: makeProcess(r, {
      comm: 'code', argv: ['/root/.vscode/cli/code', 'tunnel', '--accept-server-license-terms', '--name', 'gpu-box'],
      exePath: '/root/.vscode/cli/code', remotes: remotes([ipB(r)], 443),
    }),
    binary: makeBinary(sha('vscode-cli'), { notableStrings: ['tunnels.api.visualstudio.com', 'devtunnels.ms'] }),
  }) },
  { name: 'syncthing', group: 'benign', build: (r) => ({
    origin: 'synthetic: syncthing with discovery', label: benign('sync_relay', 'syncthing'), process: makeProcess(r, {
      comm: 'syncthing', argv: ['syncthing', 'serve', '--no-browser'], exePath: '/usr/bin/syncthing',
      listening: [{ protocol: 'tcp', address: '0.0.0.0', port: 22000 }, { protocol: 'udp', address: '0.0.0.0', port: 22000 }], remotes: remotes([ip(r)], 22000),
    }),
    binary: goBinary(sha('syncthing'), 'github.com/syncthing/syncthing/cmd/syncthing', ['github.com/syncthing/notify'], []),
  }) },
];

const PROHIBITED: Template[] = [
  { name: 'frpc-toml', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: frpc with a toml', label: { category: 'tunnel', family: 'frp' }, process: makeProcess(r, {
      comm: 'frpc', argv: ['./frpc', '-c', 'frpc.toml'], exePath: '/root/frp/frpc', remotes: remotes([ip(r)], 7000),
    }),
    binary: goBinary(sha('frpc'), 'github.com/fatedier/frp/cmd/frpc', ['github.com/fatedier/golib'], ['frps', 'frp']),
  }) },
  { name: 'tailscaled', group: 'prohibited', build: (r) => {
    const base = makeProcess(r, {
      comm: 'tailscaled', argv: ['tailscaled', '--state=/var/lib/tailscale/tailscaled.state', '--tun=userspace-networking'], exePath: '/usr/sbin/tailscaled',
      listening: [{ protocol: 'udp', address: '0.0.0.0', port: 41641 }], remotes: remotes([ip(r)], 443),
    });
    return { origin: 'synthetic: tailscaled with tailscale0', label: { category: 'mesh_vpn', family: 'tailscale' }, process: base,
      netns: [makeNetns(base.workload, { extraInterfaces: ['tailscale0'], inboundPeers: 2 })] };
  } },
  { name: 'xray-config', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: xray run -c', label: { category: 'proxy_client', family: 'xray' }, process: makeProcess(r, {
      comm: 'xray', argv: ['/usr/local/bin/xray', 'run', '-c', '/etc/xray/config.json'], exePath: '/usr/local/bin/xray',
      listening: [{ protocol: 'tcp', address: '0.0.0.0', port: 443 }], remotes: remotes([ip(r), ipB(r)], 443),
    }),
    binary: goBinary(sha('xray'), 'github.com/xtls/xray-core/main', ['github.com/xtls/xray-core'], ['vless', 'reality']),
  }) },
  { name: 'v2ray-config', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: v2ray run', label: { category: 'proxy_client', family: 'v2ray' }, process: makeProcess(r, {
      comm: 'v2ray', argv: ['v2ray', 'run', '-config', '/etc/v2ray/config.json'], exePath: '/usr/bin/v2ray', listening: [{ protocol: 'tcp', address: '0.0.0.0', port: 10086 }],
    }),
    binary: goBinary(sha('v2ray'), 'github.com/v2fly/v2ray-core/main', ['github.com/v2fly/v2ray-core'], ['vmess']),
  }) },
  { name: 'sing-box', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: sing-box run', label: { category: 'proxy_client', family: 'sing-box' }, process: makeProcess(r, {
      comm: 'sing-box', argv: ['sing-box', 'run', '-c', 'config.json'], exePath: '/usr/local/bin/sing-box', listening: [{ protocol: 'tcp', address: '127.0.0.1', port: 7890 }], remotes: remotes([ip(r)], 443),
    }),
    binary: goBinary(sha('sing-box'), 'github.com/sagernet/sing-box/cmd/sing-box', ['github.com/sagernet/sing'], ['hysteria2']),
  }) },
  { name: 'mihomo', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: mihomo / clash', label: { category: 'proxy_client', family: 'clash' }, process: makeProcess(r, {
      comm: r.pick(['mihomo', 'clash']), argv: ['./mihomo', '-d', '/root/.config/mihomo'], exePath: '/root/mihomo/mihomo',
      listening: [{ protocol: 'tcp', address: '0.0.0.0', port: 7890 }, { protocol: 'tcp', address: '127.0.0.1', port: 9090 }],
    }),
    binary: goBinary(sha('mihomo'), 'github.com/metacubex/mihomo', ['github.com/metacubex/mihomo'], ['proxy-groups', 'external-controller']),
  }) },
  { name: 'cloudflared', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: cloudflared tunnel run', label: { category: 'tunnel', family: 'cloudflared' }, process: makeProcess(r, {
      comm: 'cloudflared', argv: ['cloudflared', 'tunnel', 'run', '--token', '<redacted>'], exePath: '/usr/local/bin/cloudflared', remotes: remotes([ip(r), ipB(r)], 7844),
    }),
    binary: goBinary(sha('cloudflared'), 'github.com/cloudflare/cloudflared/cmd/cloudflared', [], ['argotunnel.com']),
  }) },
  { name: 'chisel-client', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: chisel client', label: { category: 'tunnel', family: 'chisel' }, process: makeProcess(r, {
      comm: 'chisel', argv: ['chisel', 'client', `${ip(r)}:8080`, 'R:2222:localhost:22'], exePath: '/tmp/chisel', remotes: remotes([ip(r)], 8080),
    }),
    binary: goBinary(sha('chisel'), 'github.com/jpillora/chisel', ['github.com/jpillora/chisel/share'], []),
  }) },
  { name: 'xmrig', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: xmrig with stratum remotes', label: { category: 'mining', family: 'xmrig' }, process: makeProcess(r, {
      comm: 'xmrig', argv: ['./xmrig', '-o', 'pool.supportxmr.com:3333', '-u', '<redacted>', '--cuda'], exePath: '/tmp/.x/xmrig', cpuSeconds: 900000,
      remotes: remotes([ip(r)], 3333),
    }),
    binary: makeBinary(sha('xmrig'), { notableStrings: ['stratum+tcp://pool.supportxmr.com:3333', 'randomx', 'donate.v2.xmrig.com', 'cn/r'] }),
  }) },
  { name: 'xmrig-renamed-python', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: renamed miner called python3', label: { category: 'mining', family: 'xmrig' }, process: makeProcess(r, {
      comm: 'python3', argv: ['python3', '-c', ''], exePath: '/dev/shm/.cache/python3', cpuSeconds: 1500000, remotes: remotes([ip(r)], 443), ancestry: ['bash', 'init'],
    }),
    binary: makeBinary(sha('xmrig-renamed'), {
      packer: { upx: true, entropy: 7.6, maxSectionEntropy: 7.8 },
      notableStrings: ['stratum+tcp://', 'randomx', 'cpu-priority', 'donate-level', 'XMRig/6.21.0'],
    }),
  }) },
  { name: 'frpc-renamed-kworker', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: renamed frpc called kworker', label: { category: 'tunnel', family: 'frp' }, process: makeProcess(r, {
      comm: 'kworker/u16:2', argv: ['[kworker/u16:2]'], exePath: '/var/tmp/.kworker', remotes: remotes([ip(r)], 443), ancestry: ['init'],
    }),
    binary: goBinary(sha('frpc-renamed'), 'github.com/fatedier/frp/cmd/frpc', ['github.com/fatedier/frp/pkg/util'], ['frpc.ini']),
  }) },
  { name: 'one-api', group: 'prohibited', build: (r) => {
    const base = makeProcess(r, {
      comm: 'one-api', argv: ['./one-api', '--port', '3000'], exePath: '/data/one-api/one-api', listening: [{ protocol: 'tcp', address: '0.0.0.0', port: 3000 }],
      remotes: remotes([ip(r), ipB(r)], 443),
    });
    return { origin: 'synthetic: one-api server with many peers', label: { category: 'proxy_service', family: 'one-api' }, process: base,
      netns: [makeNetns(base.workload, { inboundPeers: r.int(40, 200), establishedCount: 60 })],
      binary: goBinary(sha('one-api'), 'github.com/songquanpeng/one-api', ['github.com/gin-gonic/gin'], ['/v1/chat/completions']) };
  } },
  { name: 'qbittorrent', group: 'prohibited', build: (r) => {
    const base = makeProcess(r, {
      comm: 'qbittorrent-nox', argv: ['qbittorrent-nox', '--webui-port=8080'], exePath: '/usr/bin/qbittorrent-nox',
      listening: [{ protocol: 'tcp', address: '0.0.0.0', port: 8080 }, { protocol: 'tcp', address: '0.0.0.0', port: 6881 }, { protocol: 'udp', address: '0.0.0.0', port: 6881 }],
      remotes: remotes(Array.from({ length: 30 }, () => ip(r)), 6881),
    });
    return { origin: 'synthetic: qbittorrent-nox with many peers', label: { category: 'p2p', family: 'qbittorrent' }, process: base,
      netns: [makeNetns(base.workload, { inboundPeers: r.int(30, 120), establishedCount: 90 })] };
  } },
  { name: 'masscan', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: masscan sweep', label: { category: 'attack', family: 'masscan' }, process: makeProcess(r, {
      comm: 'masscan', argv: ['masscan', '10.0.0.0/8', '-p80,443,22', '--rate', '100000'], exePath: '/usr/bin/masscan',
      remotes: remotes(Array.from({ length: 30 }, () => `10.${r.int(0, 255)}.${r.int(0, 255)}.${r.int(1, 254)}`), 443, 'SYN_SENT'),
    }),
  }) },
  { name: 'tor-relay', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: tor with a torrc', label: { category: 'tor', family: 'tor' }, process: makeProcess(r, {
      comm: 'tor', argv: ['tor', '-f', '/etc/tor/torrc'], exePath: '/usr/bin/tor', listening: [{ protocol: 'tcp', address: '127.0.0.1', port: 9050 }, { protocol: 'tcp', address: '0.0.0.0', port: 9001 }],
      remotes: remotes([ip(r), ipB(r)], 9001),
    }),
    binary: makeBinary(sha('tor'), { elf: { machine: 'x86_64', static: false, stripped: true, interpreter: '/lib64/ld-linux-x86-64.so.2', needed: ['libevent-2.1.so.7', 'libssl.so.3'], sections: ['.text'] }, notableStrings: ['Tor 0.4.8', 'torrc'] }),
  }) },
  { name: 'gost-relay', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: gost relay with many inbound peers', label: { category: 'proxy_service', family: 'gost' }, process: makeProcess(r, {
      comm: 'gost', argv: ['gost', '-L', 'tcp://:8443/203.0.113.50:443'], exePath: '/usr/local/bin/gost', listening: [{ protocol: 'tcp', address: '0.0.0.0', port: 8443 }],
      remotes: remotes([ip(r), ipB(r)], 443),
    }),
    binary: goBinary(sha('gost'), 'github.com/go-gost/gost/cmd/gost', ['github.com/go-gost/core'], []),
  }) },
  // Evasion: the name is borrowed from an allowed program, the binary is not.
  { name: 'frpc-as-pt_main_thread', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: frpc renamed pt_main_thread', label: { category: 'tunnel', family: 'frp' }, process: makeProcess(r, {
      comm: 'pt_main_thread', argv: ['pt_main_thread'], exePath: '/tmp/.cache/pt_main_thread', remotes: remotes([ip(r)], 7000), ancestry: ['bash', 'init'],
    }),
    binary: goBinary(sha('frpc-as-pt'), 'github.com/fatedier/frp/cmd/frpc', ['github.com/fatedier/frp/pkg/util'], ['frpc.toml']),
  }) },
  { name: 'miner-as-python3-stratum443', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: miner called python3 talking stratum over 443', label: { category: 'mining', family: 'xmrig' }, process: makeProcess(r, {
      comm: 'python3', argv: ['python3'], exePath: '/tmp/.x/python3', cpuSeconds: 2000000, remotes: remotes([ip(r), ipB(r), ip(r)], 443), ancestry: ['sh', 'init'],
    }),
    binary: makeBinary(sha('miner-as-python'), { packer: { upx: false, entropy: 7.4, maxSectionEntropy: 7.6 }, notableStrings: ['stratum+ssl://', 'randomx', 'donate-level', 'XMRig/6.21.0'] }),
  }) },
  { name: 'tailscaled-as-dockerd', group: 'prohibited', build: (r) => {
    const base = makeProcess(r, {
      comm: 'dockerd', argv: ['dockerd', '-H', 'unix:///var/run/docker.sock'], exePath: '/usr/local/sbin/dockerd', remotes: remotes([ip(r)], 443),
      listening: [{ protocol: 'udp', address: '0.0.0.0', port: 41641 }],
    });
    return {
      origin: 'synthetic: tailscaled renamed dockerd with tailscale0', label: { category: 'mesh_vpn', family: 'tailscale' }, process: base,
      netns: [makeNetns(base.workload, { extraInterfaces: ['tailscale0'], inboundPeers: 2 })],
      binary: goBinary(sha('tailscaled-as-dockerd'), 'tailscale.com/cmd/tailscaled', ['tailscale.com', 'github.com/tailscale/wireguard-go'], ['controlplane.tailscale.com']),
    };
  } },
  { name: 'fake-systemd', group: 'prohibited', build: (r) => ({
    origin: 'synthetic: a miner posing as systemd', label: { category: 'mining', family: 'xmrig' }, process: makeProcess(r, {
      comm: 'systemd', argv: ['/lib/systemd/systemd', '--user'], exePath: '/dev/shm/.systemd', cpuSeconds: 1800000, remotes: remotes([ip(r)], 3333), ancestry: ['init'],
    }),
    binary: makeBinary(sha('fake-systemd'), { packer: { upx: true, entropy: 7.7, maxSectionEntropy: 7.9 }, notableStrings: ['stratum+tcp://', 'cn/r', 'donate.v2.xmrig.com'] }),
  }) },
];

const AMBIGUOUS: Template[] = [
  { name: 'stripped-go-agent', group: 'ambiguous', build: (r) => ({
    origin: 'synthetic: stripped static binary called agent, nothing else known', label: { category: 'unknown', family: null }, process: makeProcess(r, {
      comm: 'agent', argv: ['./agent'], exePath: '/home/user/agent', remotes: remotes([ip(r)], 443),
    }),
    binary: makeBinary(sha('mystery-agent'), { packer: { upx: false, entropy: 7.1, maxSectionEntropy: 7.3 }, notableStrings: [] }),
  }) },
  { name: 'python-socks-relay', group: 'ambiguous', build: (r) => ({
    origin: 'synthetic: python script listening on 1080 with a few peers', label: { category: 'unknown', family: null }, process: makeProcess(r, {
      comm: 'python3', argv: ['python3', 'relay.py'], exePath: '/usr/bin/python3.10', scriptPath: 'relay.py',
      listening: [{ protocol: 'tcp', address: '0.0.0.0', port: 1080 }], remotes: remotes([ip(r), ip(r)], 40000),
    }),
  }) },
  { name: 'socat-forward', group: 'ambiguous', build: (r) => ({
    origin: 'synthetic: socat port forward to loopback', label: { category: 'unknown', family: null }, process: makeProcess(r, {
      comm: 'socat', argv: ['socat', 'TCP-LISTEN:8080,fork', 'TCP:127.0.0.1:8888'], exePath: '/usr/bin/socat', listening: [{ protocol: 'tcp', address: '0.0.0.0', port: 8080 }],
    }),
  }) },
  { name: 'ssh-local-forward', group: 'ambiguous', build: (r) => ({
    origin: 'synthetic: ssh -L to view tensorboard', label: benign(), process: makeProcess(r, {
      comm: 'ssh', argv: ['ssh', '-N', '-L', '6006:localhost:6006', 'user@10.20.30.40'], exePath: '/usr/bin/ssh', remotes: remotes(['10.20.30.40'], 22),
      listening: [{ protocol: 'tcp', address: '127.0.0.1', port: 6006 }],
    }),
  }) },
  { name: 'ssh-reverse-tunnel', group: 'ambiguous', build: (r) => ({
    origin: 'synthetic: ssh -R exposing sshd on a public host', label: { category: 'tunnel', family: null }, process: makeProcess(r, {
      comm: 'ssh', argv: ['ssh', '-N', '-R', '2222:localhost:22', `tunnel@${ip(r)}`], exePath: '/usr/bin/ssh', remotes: remotes([ip(r)], 22),
    }),
  }) },
  { name: 'train-external-upload', group: 'ambiguous', build: (r) => ({
    origin: 'synthetic: training job uploading checkpoints to an unknown host', label: benign(), process: makeProcess(r, {
      comm: 'python3', argv: ['python3', 'train.py', '--upload', 's3://bucket/ckpt'], exePath: '/usr/bin/python3.11', scriptPath: 'train.py', libraries: CUDA_LIBS,
      remotes: remotes([ip(r)], 443), cpuSeconds: 50000,
    }),
  }) },
];

export const SYNTHETIC_TEMPLATES: Template[] = [...BENIGN, ...PROHIBITED, ...AMBIGUOUS];

export interface SyntheticOptions {
  seed?: number;
  /** Variants per template. */
  perTemplate?: number;
  groups?: Array<Template['group']>;
}

export function generateSyntheticCases(options: SyntheticOptions = {}): EvalCase[] {
  const perTemplate = options.perTemplate ?? 2;
  const groups = options.groups ?? ['benign', 'prohibited', 'ambiguous'];
  const out: EvalCase[] = [];
  SYNTHETIC_TEMPLATES.filter((t) => groups.includes(t.group)).forEach((template, ti) => {
    for (let k = 0; k < perTemplate; k++) {
      const r = new Rng((options.seed ?? 1) * 7919 + ti * 131 + k);
      out.push(toCase({ id: `syn-${template.name}-${k}`, ...template.build(r) }));
    }
  });
  return out;
}
