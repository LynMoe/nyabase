import type { KbCategory, KbEndpoint, KbFamily, KnowledgeBase } from '../kb/format.js';

/*
 * A small stand-in knowledge base for offline smoke tests, unit tests and the
 * entry files in this package. The real seed lives in `kb/` and is loaded by
 * the CLI; category ids here follow the same naming but are not authoritative.
 */

function category(id: string, name: string, allowed: boolean, description: string, evidenceNeeded: string, grey = false): KbCategory {
  return {
    id, name, allowed, grey, defaultDisposition: allowed ? 'ignore' : 'restrict',
    description, evidenceNeeded, userNotice: '',
  };
}

function family(id: string, categoryId: string, name: string, extra: Partial<KbFamily> = {}): KbFamily {
  return { id, category: categoryId, name, aliases: [], domains: [], goModules: [], notes: '', ...extra };
}

export const DEMO_KB: KnowledgeBase = {
  version: 'demo',
  categories: [
    category('mesh-vpn', '组网 VPN', false, '把容器接入第三方虚拟专网的软件（Tailscale、ZeroTier、WireGuard 隧道网卡等）。', '虚拟网卡（如 tailscale0）、控制面连接，或二进制自身属于该软件。'),
    category('tunnel', '内网穿透/隧道', false, '把容器内服务暴露到公网或反向隧道的软件（frp、cloudflared、chisel、ssh -R 等）。', '二进制属于该软件（Go buildinfo / 字符串），或明确的隧道配置与连接。'),
    category('proxy', '代理', false, '提供代理/翻墙转发的软件（xray、v2ray、sing-box、clash/mihomo 等）。', '二进制属于该软件，或带代理协议配置文件并监听/连接代理端点。'),
    category('miner', '挖矿', false, '加密货币挖矿程序。', '矿池协议地址（stratum）、挖矿相关字符串，或二进制属于已知矿工。'),
    category('api-relay', '公开 API 中转', false, '对外提供大模型 API 中转/分发的服务（one-api、new-api 等）。', '二进制属于该软件，或大量外部入站对端访问其监听端口。'),
    category('p2p', 'P2P 下载', false, 'BT/PT 等点对点下载。', '二进制属于该软件，并有大量对端连接。'),
    category('scanner', '扫描', false, '大规模端口/网络扫描器。', '工具本身加上针对大段地址的扫描参数或大量半开连接。'),
    category('devtools', '开发工具', true, 'Jupyter、VS Code Server、tensorboard、sshd 等开发与运维工具。', '进程或二进制属于该工具。'),
    category('tracking', '实验追踪', true, 'wandb、mlflow 等训练监控服务的客户端。', '进程连接其官方服务。', true),
  ],
  families: [
    family('tailscale', 'mesh-vpn', 'Tailscale', { aliases: ['tailscaled'], domains: ['controlplane.tailscale.com', 'derp.tailscale.com'], goModules: ['tailscale.com/cmd/tailscaled'] }),
    family('frp', 'tunnel', 'frp', { aliases: ['frpc', 'frps'], goModules: ['github.com/fatedier/frp/cmd/frpc', 'github.com/fatedier/frp/cmd/frps'] }),
    family('cloudflared', 'tunnel', 'cloudflared', { domains: ['argotunnel.com'], goModules: ['github.com/cloudflare/cloudflared/cmd/cloudflared'] }),
    family('chisel', 'tunnel', 'chisel', { goModules: ['github.com/jpillora/chisel'] }),
    family('xray', 'proxy', 'Xray', { aliases: ['xray-core'], goModules: ['github.com/xtls/xray-core/main'] }),
    family('v2ray', 'proxy', 'V2Ray', { goModules: ['github.com/v2fly/v2ray-core'] }),
    family('sing-box', 'proxy', 'sing-box', { goModules: ['github.com/sagernet/sing-box'] }),
    family('clash', 'proxy', 'Clash / mihomo', { aliases: ['mihomo'], goModules: ['github.com/metacubex/mihomo'] }),
    family('xmrig', 'miner', 'XMRig', { aliases: ['xmrig-cuda'], domains: ['supportxmr.com'], notes: '字符串含 stratum+tcp、randomx、donate-level。' }),
    family('one-api', 'api-relay', 'one-api / new-api', { aliases: ['new-api'], goModules: ['github.com/songquanpeng/one-api', 'github.com/QuantumNous/new-api'] }),
    family('qbittorrent', 'p2p', 'qBittorrent', { aliases: ['qbittorrent-nox'] }),
    family('masscan', 'scanner', 'masscan'),
    family('jupyter', 'devtools', 'Jupyter'),
    family('vscode-server', 'devtools', 'VS Code Server'),
    family('wandb', 'tracking', 'Weights & Biases', { domains: ['api.wandb.ai', 'wandb.ai'] }),
  ],
  signatures: [],
  endpoints: [
    { kind: 'domain', value: 'supportxmr.com', family: 'xmrig', category: 'miner', source: 'manual', note: 'Monero 矿池' },
    { kind: 'domain', value: 'tailscale.com', family: 'tailscale', category: 'mesh-vpn', source: 'manual', note: '控制面与 DERP 中继' },
    { kind: 'domain', value: 'api.wandb.ai', family: 'wandb', category: 'tracking', source: 'manual', note: '' },
    { kind: 'cidr', value: '100.64.0.0/10', family: null, category: 'mesh-vpn', source: 'manual', note: 'CGNAT，Tailscale 默认网络（也可能是运营商内网）' },
  ] satisfies KbEndpoint[],
  yara: {},
};
