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

BASE_VERSION = "2"
MAX_FILE = 512 << 20
ITEM_BUDGET = 150  # seconds per item
TLSH_CAP = 64 << 20


class Budget(BaseException):
    """A stage ran out of its slice. BaseException so no `except Exception` inside a stage can swallow it."""


# Share of ITEM_BUDGET each stage may use. Cheap, evidence-bearing stages come first and every
# stage has its own slice, so a slow one (a hostile section table) cannot starve the others.
SLICES = {"magic": 0.05, "entropy": 0.08, "tlsh": 0.08, "elf:headers": 0.03, "go": 0.06, "crates": 0.06,
          "strings": 0.2, "yara": 0.2, "elf:sections": 0.1, "upx": 0.15}
_deadline = [0.0]
_active = [False]
_cuts = []  # stage names (and caps) that cut the current item short
_prefix = [""]


def note(what):
    what = _prefix[0] + what
    if what not in _cuts:
        _cuts.append(what)


def _on_alarm(signum, frame):
    if _active[0]:
        raise Budget("stage time slice exceeded")


def slice_seconds(name):
    """Remaining time this stage may use: its slice, clamped to what is left of the item."""
    return min(SLICES.get(name, 0.05) * ITEM_BUDGET, _deadline[0] - time.monotonic())


def stage(name, fn, default):
    """Run one extraction stage in its own time slice.

    Failures yield `default`. A stage that runs out of time, or has no time left, is
    recorded in the item's `incomplete` list so the facts do not look complete."""
    left = slice_seconds(name)
    if left <= 0.001:
        note(name)
        return default
    try:
        signal.setitimer(signal.ITIMER_REAL, left)
        _active[0] = True
        try:
            return fn()
        finally:
            _active[0] = False
            signal.setitimer(signal.ITIMER_REAL, 0)
    except (Budget, subprocess.TimeoutExpired):
        note(name)
        return default
    except Exception as e:  # hostile input: never let one stage kill the item
        print(f"stage {name} failed: {type(e).__name__}: {e}", file=sys.stderr)
        note(name + "-error")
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


def yara_scan(rules, path, names):
    """Appends matched rule ids to `names` (kept when the slice runs out mid-scan)."""
    import yara
    for _, r in rules:
        left = slice_seconds("yara")
        if left <= 0.5:
            raise Budget("yara slice")
        try:
            for m in r.match(filepath=path, timeout=max(1, int(left))):
                names.append(m.rule)
        except yara.TimeoutError:
            raise Budget("yara timeout")
        except yara.Error as e:
            print(f"yara scan error: {e}", file=sys.stderr)
            note("yara-error")


def libmagic(path):
    p = subprocess.run(["file", "-b", "--", path], capture_output=True, timeout=max(1, slice_seconds("magic")),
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
        p = subprocess.run(["upx", "-d", "-q", "-o", out, "--", path], capture_output=True, timeout=max(1, slice_seconds("upx")),
                           preexec_fn=limits, env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"})
    except subprocess.TimeoutExpired:
        return None
    if p.returncode != 0 or not os.path.isfile(out) or os.path.getsize(out) > MAX_FILE:
        return None
    return out


def static_facts(path, data, rules):
    """Facts taken from one file image: elf, go build info, strings, crates, yara.

    Order: cheap evidence first (go build info, strings, YARA, crates), the section
    table walk last; every stage has its own time slice."""
    r = {"elf": None, "go": None, "crates": [], "strings": [], "yara": [], "maxEnt": 0.0}
    prog, goff = None, None
    if data[:4] == b"\x7fELF":
        with open(path, "rb") as f:
            prog = stage("elf:headers", lambda: elfinfo.read_program(f, data), None)
    segs = prog["segments"] if prog else []
    r["go"] = stage("go", lambda: buildinfo.go_build_info(data, None, segs), None)
    r["strings"] = stage("strings", lambda: notable.notable_strings(data), [])
    ys = []
    if rules:
        stage("yara", lambda: yara_scan(rules, path, ys), None)
    r["yara"] = ys
    r["crates"] = stage("crates", lambda: notable.rust_crates(data), [])
    if prog:
        sec = {}
        stage("elf:sections", lambda: elfinfo.read_sections(data, prog, sec, note), None)
        if not sec:  # cut before the first assignment; keep the shape
            sec = {"names": [], "stripped": True, "goff": None, "maxEnt": 0.0, "needed": []}
        goff = sec["goff"]
        r["maxEnt"] = sec["maxEnt"]
        r["elf"] = {"machine": prog["machine"], "static": prog["static"], "stripped": sec["stripped"],
                    "interpreter": prog["interpreter"], "needed": sec["needed"], "sections": sec["names"]}
        if r["go"] is None and goff is not None:
            r["go"] = stage("go", lambda: buildinfo.go_build_info(data, goff, segs), None)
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
             "maxSectionEntropy": 0.0}, "yara": [], "tlsh": None, "notableStrings": [], "incomplete": []}
    facts["magic"] = stage("magic", lambda: libmagic(path), "")
    if size == 0:
        return facts
    with open(path, "rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as data:
        head = bytes(data[:1024])
        facts["format"] = "elf" if head[:4] == b"\x7fELF" else "script" if head[:2] == b"#!" else "other"
        main = static_facts(path, data, rules)
        facts["elf"] = main["elf"]
        facts["packer"]["maxSectionEntropy"] = round(main["maxEnt"], 4)
        names = main["elf"]["sections"] if main["elf"] else []
        upx = (b"UPX!" in head) or "UPX0" in names or "UPX1" in names
        facts["packer"]["upx"] = bool(upx)
        go, crates, strs, ys = main["go"], main["crates"], main["strings"], main["yara"]
        if upx and facts["format"] == "elf":
            with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
                out = stage("upx", lambda: upx_unpack(path, tmp), None)
                if out:
                    with open(out, "rb") as uf, mmap.mmap(uf.fileno(), 0, access=mmap.ACCESS_READ) as udata:
                        _prefix[0] = "unpacked:"
                        try:
                            u = static_facts(out, udata, rules)
                        finally:
                            _prefix[0] = ""
                    go = go or u["go"]
                    crates = merge_unique(crates, u["crates"], 100)
                    strs = merge_unique(strs, u["strings"], 200)
                    ys = merge_unique(ys, u["yara"], 1000)
        # whole-file digests last: the evidence-bearing stages above already have their results
        facts["packer"]["entropy"] = round(stage("entropy", lambda: elfinfo.file_entropy(data), 0.0), 4)
        facts["tlsh"] = stage("tlsh", lambda: tlsh_digest(data), None)
    if go:
        facts["goBuildInfo"] = {k: go[k] for k in ("goVersion", "path", "mainModule", "deps", "settings")}
    facts["rustCrates"], facts["notableStrings"], facts["yara"] = crates, strs, ys
    return facts


def run_item(item, rules):
    sha = item.get("sha256", "")
    _deadline[0] = time.monotonic() + ITEM_BUDGET
    _cuts.clear()
    _prefix[0] = ""
    try:
        facts = analyze_item(sha, item["path"], rules)
        # stages that ran out of time or hit a cap: the facts are what the other stages found
        facts["incomplete"] = list(_cuts)
        return {"ok": True, "sha256": sha, "facts": facts}
    except Exception as e:
        return {"ok": False, "sha256": sha, "error": f"{type(e).__name__}: {e}"[:500]}


def analyzer_version(yara_dir):
    """`<base>+<12 hex>`: the hash covers every .py source of this analyzer and the YARA rule files it was given,
    so the version changes whenever the code or the rules do (the inspector re-analyzes on a change)."""
    h = hashlib.sha256()
    for p in sorted(Path(__file__).resolve().parent.glob("*.py")):
        h.update(b"py\0" + p.name.encode() + b"\0" + p.read_bytes() + b"\0")
    if yara_dir:
        root = Path(yara_dir)
        for p in sorted(root.rglob("*.yar")):
            h.update(b"yar\0" + str(p.relative_to(root)).encode() + b"\0" + p.read_bytes() + b"\0")
    return f"{BASE_VERSION}+{h.hexdigest()[:12]}"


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
    json.dump({"extractor": "elf-static", "version": analyzer_version(req.get("yaraDir")), "results": results}, sys.stdout)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
