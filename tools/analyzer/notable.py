"""Notable strings and Rust crate names from raw bytes (mmap or bytes)."""
import re

SCAN_CAP = 128 << 20
MAX_LEN = 200

URL_RE = re.compile(rb"https?://[A-Za-z0-9._~:/?#@!$&()*+,;=%\[\]-]{4,180}")
# ip:port is found from the literal ':' (a pattern that starts with a digit class is tried at every
# offset: 3 s of the 6 s strings stage on a 120 MB binary), then the address is matched backwards.
PORT_RE = re.compile(rb":(\d{2,5})(?!\d)")
IP_TAIL_RE = re.compile(rb"(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}\Z")
MODULE_RES = [re.compile(p) for p in (
    rb"github\.com/[\w.-]+/[\w.-]+", rb"gitlab\.com/[\w.-]+/[\w.-]+",
    rb"golang\.org/x/[\w.-]+", rb"gopkg\.in/[\w.-]+", rb"google\.golang\.org/[\w.-]+",
    rb"go\.uber\.org/[\w.-]+", rb"gvisor\.dev/[\w.-]+", rb"inet\.af/[\w.-]+",
    rb"tailscale\.com/[\w./-]+", rb"go4\.org/[\w.-]+", rb"sagernet\.org/[\w.-]+",
)]
TLDS = [b"com", b"net", b"org", b"io", b"cn", b"xyz", b"top", b"info", b"tv", b"dev",
        b"app", b"cloud", b"site", b"online", b"club", b"vip", b"ru", b"de", b"uk", b"jp", b"kr"]
WORDS = [b"stratum", b"mining", b"hashrate", b"cryptonight", b"randomx", b"monero", b"xmrig",
         b"vmess", b"vless", b"trojan", b"shadowsocks", b"socks5", b"derp", b"tailscale",
         b"headscale", b"zerotier", b"wireguard", b"frps", b"frpc", b"tunnel", b"reverse proxy",
         b"hysteria", b"tuic", b"naiveproxy", b"clash", b"v2ray", b"xray", b"sing-box", b"ngrok",
         b"cloudflared", b"nebula", b"easytier", b"netbird", b"rathole", b"chisel", b"gost",
         b"openvpn", b"ssr://", b"ss://", b"yggdrasil", b"zerotier", b"ethash",
         b"nicehash", b"pool.", b"wallet"]
RUST_CRATE_RE = re.compile(
    rb"/\.?cargo/registry/src/[^/\x00]{4,80}/"
    rb"([A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*?)-\d+\.\d+\.\d+")
RUST_GIT_RE = re.compile(rb"/\.?cargo/git/checkouts/([A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*?)-[0-9a-f]{6,16}/")
RUSTC_RE = re.compile(rb"/rustc/[0-9a-f]{40}/library/(std|core|alloc)/")
PRINT = set(range(0x20, 0x7F))


def _add(out, seen, s, cap):
    s = s.strip()[:MAX_LEN]
    if len(s) >= 4 and s not in seen and len(out) < cap:
        seen.add(s)
        out.append(s)


def rust_crates(data):
    names = []
    seen = set()
    n = min(len(data), SCAN_CAP)
    for rx in (RUST_CRATE_RE, RUST_GIT_RE):
        for m in rx.finditer(data, 0, n):
            c = m.group(1).decode("ascii", "replace")
            if c not in seen and len(seen) < 100:
                seen.add(c)
                names.append(c)
    for m in RUSTC_RE.finditer(data, 0, n):
        c = m.group(1).decode()
        if c not in seen:
            seen.add(c)
            names.append(c)
        if len(seen) >= 3:
            break
    return sorted(names)[:100]


def _context(low, i, wlen):
    a = i
    while a > 0 and i - a < 40 and low[a - 1] in PRINT:
        a -= 1
    b = i + wlen
    while b < len(low) and b - i - wlen < 40 and low[b] in PRINT:
        b += 1
    return low[a:b].decode("ascii", "replace")


def _domains(low):
    out = []
    for tld in TLDS:
        needle = b"." + tld
        start = hits = 0
        while hits < 4000:
            i = low.find(needle, start)
            if i < 0:
                break
            start = i + 1
            hits += 1
            end = i + len(needle)
            if end < len(low) and (low[end:end + 1].isalnum() or low[end] in b"-_"):
                continue
            a = i
            while a > 0 and i - a < 100 and (low[a - 1:a].isalnum() or low[a - 1] in b".-"):
                a -= 1
            host = low[a:end].strip(b".-")
            first = host.split(b".")[0]
            if len(host) < 6 or b".." in host or not any(97 <= c <= 122 for c in first) or first == b"":
                continue
            out.append(host.decode("ascii", "replace"))
    return out


def _ipports(data, n):
    """`a.b.c.d:port` strings: not preceded by a digit or dot, the port not followed by a digit."""
    out = []
    for m in PORT_RE.finditer(data, 0, n):
        i = m.start()
        ip = IP_TAIL_RE.search(bytes(data[max(0, i - 16):i]))
        if ip is None:
            continue
        # The 16-byte window may cut the byte before the address: check it against the full data.
        start = i - len(ip.group(0))
        if start > 0 and data[start - 1:start] in (b".", b"0", b"1", b"2", b"3", b"4", b"5", b"6", b"7", b"8", b"9"):
            continue
        s = ip.group(0).decode() + ":" + m.group(1).decode()
        if all(int(o) <= 255 for o in ip.group(0).decode().split(".")) and int(m.group(1)) <= 65535:
            out.append(s)
        if len(out) >= 2000:
            break
    return out


def notable_strings(data):
    n = min(len(data), SCAN_CAP)
    cats = {"url": [], "ipport": [], "domain": [], "module": [], "word": []}
    for m in URL_RE.finditer(data, 0, n):
        cats["url"].append(m.group(0).decode("ascii", "replace").rstrip(".,;:)'\""))
        if len(cats["url"]) >= 5000:
            break
    cats["ipport"] = _ipports(data, n)
    for rx in MODULE_RES:
        for m in rx.finditer(data, 0, n):
            cats["module"].append(m.group(0).decode("ascii", "replace"))
            if len(cats["module"]) >= 20000:
                break
    low = bytes(data[:n]).lower()
    cats["domain"] = _domains(low)
    for w in WORDS:
        start = k = 0
        while k < 3:
            i = low.find(w, start)
            if i < 0:
                break
            start = i + len(w)
            k += 1
            cats["word"].append(_context(low, i, len(w)))
    caps = {"url": 50, "ipport": 20, "domain": 50, "module": 30, "word": 50}
    out, seen = [], set()
    for cat in ("word", "url", "domain", "ipport", "module"):
        c = []
        for s in cats[cat]:
            _add(c, seen, s, caps[cat])
        out.extend(c)
    return out[:200]
