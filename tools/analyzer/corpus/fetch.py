#!/usr/bin/env python3
"""Download official linux-amd64 release binaries of the families the inspector
must recognise. Files are only downloaded and unpacked (never executed).

Output: <OUT>/<family>/<file> and <OUT>/manifest.json
"""
import gzip
import hashlib
import json
import os
import re
import shutil
import sys
import tarfile
import tempfile
import urllib.request
import zipfile

OUT = os.environ.get("CORPUS_DIR", "/root/nyabase/.local/inspector/corpus")

# family -> (github repo, asset regex, wanted binary basenames; None = the asset itself)
FAMILIES = {
    "frp": ("fatedier/frp", r"^frp_[\d.]+_linux_amd64\.tar\.gz$", ["frpc", "frps"]),
    "xray": ("XTLS/Xray-core", r"^Xray-linux-64\.zip$", ["xray"]),
    "v2ray": ("v2fly/v2ray-core", r"^v2ray-linux-64\.zip$", ["v2ray"]),
    "sing-box": ("SagerNet/sing-box", r"^sing-box-[\d.]+-linux-amd64\.tar\.gz$", ["sing-box"]),
    "mihomo": ("MetaCubeX/mihomo", r"^mihomo-linux-amd64-v[\d.]+\.gz$", ["mihomo"]),
    "hysteria": ("apernet/hysteria", r"^hysteria-linux-amd64$", None),
    "gost": ("go-gost/gost", r"^gost_[\d.]+_linux_amd64\.tar\.gz$", ["gost"]),
    "chisel": ("jpillora/chisel", r"^chisel_[\d.]+_linux_amd64\.gz$", ["chisel"]),
    "cloudflared": ("cloudflare/cloudflared", r"^cloudflared-linux-amd64$", None),
    "netbird": ("netbirdio/netbird", r"^netbird_[\d.]+_linux_amd64\.tar\.gz$", ["netbird"]),
    "easytier": ("EasyTier/EasyTier", r"^easytier-linux-x86_64-v[\d.]+\.zip$", ["easytier-core", "easytier-cli"]),
    "rathole": ("rapiz1/rathole", r"^rathole-x86_64-unknown-linux-gnu\.zip$", ["rathole"]),
    "bore": ("ekzhang/bore", r"^bore-v[\d.]+-x86_64-unknown-linux-musl\.tar\.gz$", ["bore"]),
    "nebula": ("slackhq/nebula", r"^nebula-linux-amd64\.tar\.gz$", ["nebula", "nebula-cert"]),
    "xmrig": ("xmrig/xmrig", r"^xmrig-[\d.]+-linux-static-x64\.tar\.gz$", ["xmrig"]),
    "lolminer": ("Lolliedieb/lolMiner-releases", r"^lolMiner_v[\d.]+[a-z]?_Lin64\.tar\.gz$", ["lolMiner"]),
}


def get(url, binary=False):
    req = urllib.request.Request(url, headers={"User-Agent": "nyabase-corpus-fetch"})
    tok = os.environ.get("GITHUB_TOKEN")
    if tok and "api.github.com" in url:
        req.add_header("Authorization", f"Bearer {tok}")
    with urllib.request.urlopen(req, timeout=120) as r:
        body = r.read()
    return body if binary else json.loads(body)


def latest_asset(repo, rx):
    rel = get(f"https://api.github.com/repos/{repo}/releases/latest")
    for a in rel["assets"]:
        if re.match(rx, a["name"]):
            return rel["tag_name"], a["name"], a["browser_download_url"]
    raise RuntimeError(f"{repo}: no asset matches {rx}")


def tailscale_asset():
    page = get("https://pkgs.tailscale.com/stable/", binary=True).decode()
    ver = max(re.findall(r"tailscale_([\d.]+)_amd64\.tgz", page), key=lambda v: [int(x) for x in v.split(".")])
    name = f"tailscale_{ver}_amd64.tgz"
    return ver, name, f"https://pkgs.tailscale.com/stable/{name}"


def safe_members(tf):
    for m in tf.getmembers():
        if m.isreg() and ".." not in m.name.split("/") and not m.name.startswith("/"):
            yield m


def extract(archive, name, wanted, tmp):
    """Return [(basename, bytes)] for the wanted binaries (or the single file)."""
    out = []
    if name.endswith((".tar.gz", ".tgz")):
        with tarfile.open(archive) as tf:
            for m in safe_members(tf):
                if os.path.basename(m.name) in wanted and m.size < (1 << 29):
                    out.append((os.path.basename(m.name), tf.extractfile(m).read()))
    elif name.endswith(".zip"):
        with zipfile.ZipFile(archive) as zf:
            for i in zf.infolist():
                if not i.is_dir() and os.path.basename(i.filename) in wanted and i.file_size < (1 << 29):
                    out.append((os.path.basename(i.filename), zf.read(i)))
    elif name.endswith(".gz"):
        with gzip.open(archive) as g:
            out.append((wanted[0], g.read(1 << 29)))
    return out


def main():
    only = set(sys.argv[1:])
    os.makedirs(OUT, exist_ok=True)
    manifest = []
    for family, spec in [("tailscale", None)] + list(FAMILIES.items()):
        if only and family not in only:
            continue
        try:
            if family == "tailscale":
                tag, name, url = tailscale_asset()
                wanted = ["tailscaled", "tailscale"]
            else:
                repo, rx, wanted = spec
                tag, name, url = latest_asset(repo, rx)
            blob = get(url, binary=True)
            files = [(name, blob)] if wanted is None else None
            if files is None:
                with tempfile.TemporaryDirectory() as tmp:
                    arc = os.path.join(tmp, "asset")
                    with open(arc, "wb") as f:
                        f.write(blob)
                    files = extract(arc, name, wanted, tmp)
            if not files:
                raise RuntimeError("no wanted binary in archive")
            fam_dir = os.path.join(OUT, family)
            os.makedirs(fam_dir, exist_ok=True)
            for fname, data in files:
                with open(os.path.join(fam_dir, fname), "wb") as f:
                    f.write(data)
                manifest.append({"family": family, "version": tag, "assetUrl": url, "file": fname,
                                 "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)})
                print(f"{family}/{fname} {tag} {len(data)}", flush=True)
        except Exception as e:
            print(f"SKIP {family}: {e}", file=sys.stderr)
    mp = os.path.join(OUT, "manifest.json")
    old = []
    if only and os.path.exists(mp):
        old = [m for m in json.load(open(mp)) if m["family"] not in only]
    json.dump(old + manifest, open(mp, "w"), indent=1)


if __name__ == "__main__":
    main()
