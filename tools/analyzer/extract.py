#!/usr/bin/env python3
"""nyabase-analyzer: static facts for executables. Never executes its inputs.

stdin: AnalyzerBatchRequest JSON, stdout: AnalyzerBatchResponse JSON.
See README.md for the facts and the sandbox flags.
"""
import hashlib
import json
import mmap
import os
import resource
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import buildinfo
import elfinfo
import notable

VERSION = "1"
MAX_FILE = 512 << 20
ITEM_BUDGET = 150  # seconds per item
TLSH_CAP = 64 << 20


class Budget(Exception):
    pass


_deadline = [0.0]


def _on_alarm(signum, frame):
    raise Budget("item time budget exceeded")


def stage(fn, default):
    """Run one extraction stage; failures and an exhausted budget yield `default`."""
    if time.monotonic() > _deadline[0]:
        return default
    try:
        return fn()
    except Budget:
        return default
    except Exception as e:  # hostile input: never let one stage kill the item
        print(f"stage failed: {type(e).__name__}: {e}", file=sys.stderr)
        return default


def load_yara(yara_dir):
    if not yara_dir:
        return []
    import yara
    out = []
    root = Path(yara_dir)
    if not root.is_dir():
        raise SystemExit(f"yaraDir is not a directory: {yara_dir}")
    for p in sorted(root.rglob("*.yar")):
        try:
            out.append((str(p.relative_to(root)), yara.compile(filepath=str(p))))
        except Exception as e:
            print(f"yara rule file failed to compile: {p}: {e}", file=sys.stderr)
            raise SystemExit(3)
    return out


def yara_scan(rules, path):
    import yara
    names = []
    for _, r in rules:
        try:
            for m in r.match(filepath=path, timeout=30):
                names.append(m.rule)
        except yara.Error as e:
            print(f"yara scan error: {e}", file=sys.stderr)
    return names


def libmagic(path):
    p = subprocess.run(["file", "-b", "--", path], capture_output=True, timeout=20,
                       env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"})
    return p.stdout.decode("utf-8", "replace").strip()[:300]


def tlsh_digest(data):
    import tlsh
    d = tlsh.hash(bytes(data[:TLSH_CAP]))
    return d if d and d != "TNULL" else None


def upx_unpack(path, tmpdir):
    out = os.path.join(tmpdir, "unpacked")

    def limits():
        resource.setrlimit(resource.RLIMIT_FSIZE, (400 << 20, 400 << 20))
        resource.setrlimit(resource.RLIMIT_CPU, (60, 60))

    try:
        p = subprocess.run(["upx", "-d", "-q", "-o", out, "--", path], capture_output=True, timeout=90,
                           preexec_fn=limits, env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"})
    except subprocess.TimeoutExpired:
        return None
    if p.returncode != 0 or not os.path.isfile(out) or os.path.getsize(out) > MAX_FILE:
        return None
    return out


def static_facts(path, data, rules, want_elf=True):
    """Facts taken from one file image: elf, go build info, strings, crates, yara."""
    r = {"elf": None, "go": None, "crates": [], "strings": [], "yara": [], "maxEnt": 0.0}
    if data[:4] == b"\x7fELF":
        with open(path, "rb") as f:
            info = stage(lambda: elfinfo.analyze(f, data),
                         {"elf": None, "segments": [], "goSectionOffset": None, "maxSectionEntropy": 0.0})
        r["elf"], r["maxEnt"] = info["elf"], info["maxSectionEntropy"]
        segs, goff = info["segments"], info["goSectionOffset"]
    else:
        segs, goff = [], None
    r["go"] = stage(lambda: buildinfo.go_build_info(data, goff, segs), None)
    r["crates"] = stage(lambda: notable.rust_crates(data), [])
    r["strings"] = stage(lambda: notable.notable_strings(data), [])
    r["yara"] = stage(lambda: yara_scan(rules, path), []) if rules else []
    return r


def merge_unique(a, b, cap):
    seen = set(a)
    return (a + [x for x in b if x not in seen])[:cap]


def analyze_item(sha, path, rules):
    st = os.stat(path)
    if not stat.S_ISREG(st.st_mode):
        raise ValueError("not a regular file")
    if st.st_size > MAX_FILE:
        raise ValueError(f"file too large ({st.st_size} bytes)")
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    if h.hexdigest() != sha:
        raise ValueError(f"sha256 mismatch: file is {h.hexdigest()}")
    size = st.st_size
    facts = {"sha256": sha, "size": size, "magic": "", "format": "other", "elf": None,
             "goBuildInfo": None, "rustCrates": [], "packer": {"upx": False, "entropy": 0.0,
             "maxSectionEntropy": 0.0}, "yara": [], "tlsh": None, "notableStrings": []}
    facts["magic"] = stage(lambda: libmagic(path), "")
    if size == 0:
        return facts
    with open(path, "rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as data:
        head = bytes(data[:1024])
        facts["format"] = "elf" if head[:4] == b"\x7fELF" else "script" if head[:2] == b"#!" else "other"
        facts["packer"]["entropy"] = round(stage(lambda: elfinfo.file_entropy(data), 0.0), 4)
        facts["tlsh"] = stage(lambda: tlsh_digest(data), None)
        main = static_facts(path, data, rules)
        facts["elf"] = main["elf"]
        facts["packer"]["maxSectionEntropy"] = round(main["maxEnt"], 4)
        names = main["elf"]["sections"] if main["elf"] else []
        upx = (b"UPX!" in head) or "UPX0" in names or "UPX1" in names
        facts["packer"]["upx"] = bool(upx)
        go, crates, strs, ys = main["go"], main["crates"], main["strings"], main["yara"]
        if upx and facts["format"] == "elf":
            with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
                out = stage(lambda: upx_unpack(path, tmp), None)
                if out:
                    with open(out, "rb") as uf, mmap.mmap(uf.fileno(), 0, access=mmap.ACCESS_READ) as udata:
                        u = static_facts(out, udata, rules)
                    go = go or u["go"]
                    crates = merge_unique(crates, u["crates"], 100)
                    strs = merge_unique(strs, u["strings"], 200)
                    ys = merge_unique(ys, u["yara"], 1000)
    if go:
        facts["goBuildInfo"] = {k: go[k] for k in ("goVersion", "path", "mainModule", "deps", "settings")}
    facts["rustCrates"], facts["notableStrings"], facts["yara"] = crates, strs, ys
    return facts


def run_item(item, rules):
    sha = item.get("sha256", "")
    _deadline[0] = time.monotonic() + ITEM_BUDGET
    signal.alarm(ITEM_BUDGET + 5)
    try:
        return {"ok": True, "sha256": sha, "facts": analyze_item(sha, item["path"], rules)}
    except Exception as e:
        return {"ok": False, "sha256": sha, "error": f"{type(e).__name__}: {e}"[:500]}
    finally:
        signal.alarm(0)


def main():
    try:
        req = json.load(sys.stdin)
        if req.get("extractor") != "elf-static" or not isinstance(req.get("items"), list):
            raise ValueError("bad request")
    except Exception as e:
        print(f"invalid batch request: {e}", file=sys.stderr)
        return 2
    signal.signal(signal.SIGALRM, _on_alarm)
    rules = load_yara(req.get("yaraDir"))
    results = [run_item(it, rules) for it in req["items"]]
    json.dump({"extractor": "elf-static", "version": VERSION, "results": results}, sys.stdout)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
