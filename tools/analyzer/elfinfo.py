"""ELF structure facts, best effort on hostile input (pyelftools, every step guarded)."""
import math
from collections import Counter

from elftools.elf.elffile import ELFFile

MAX_SECTIONS = 4096
MAX_SECTION_READ = 64 << 20


def entropy_counts(counts, total):
    if total <= 0:
        return 0.0
    return -sum(c / total * math.log2(c / total) for c in counts.values() if c)


def entropy_bytes(buf):
    return entropy_counts(Counter(buf), len(buf))


def file_entropy(data, cap=512 << 20):
    counts = Counter()
    n = min(len(data), cap)
    step = 8 << 20
    for off in range(0, n, step):
        counts.update(data[off:min(off + step, n)])
    return entropy_counts(counts, n)


def _guard(fn, default):
    try:
        return fn()
    except Exception:
        return default


def analyze(fileobj, data):
    """Returns dict(elf=..., segments=[(vaddr, off, filesz)], goSectionOffset, maxSectionEntropy)."""
    res = {"elf": None, "segments": [], "goSectionOffset": None, "maxSectionEntropy": 0.0}
    try:
        elf = ELFFile(fileobj)
    except Exception:
        return res
    machine = _guard(lambda: str(elf["e_machine"]).replace("EM_", "").lower(), "unknown")
    segs = []
    interp = None
    n_ph = _guard(lambda: min(elf.num_segments(), MAX_SECTIONS), 0)
    exec_segs = []
    for i in range(n_ph):
        s = _guard(lambda: elf.get_segment(i), None)
        if s is None:
            continue
        h = s.header
        t = str(h.p_type)
        if t == "PT_LOAD":
            segs.append((h.p_vaddr, h.p_offset, h.p_filesz))
            if h.p_flags & 1:
                exec_segs.append((h.p_offset, h.p_filesz))
        elif t == "PT_INTERP" and interp is None:
            interp = _guard(lambda: s.get_interp_name()[:256], None)
            if interp is None:
                interp = ""
    has_interp = any(str(_guard(lambda: elf.get_segment(i).header.p_type, "")) == "PT_INTERP"
                     for i in range(n_ph))
    names, stripped, max_ent, go_off = [], True, 0.0, None
    n_sec = _guard(lambda: min(elf.num_sections(), MAX_SECTIONS), 0)
    saw_exec = False
    for i in range(n_sec):
        sec = _guard(lambda: elf.get_section(i), None)
        if sec is None:
            continue
        name = _guard(lambda: sec.name, "")
        if len(names) < 64 and name:
            names.append(name[:64])
        if name == ".symtab":
            stripped = False
        if name == ".go.buildinfo":
            go_off = sec["sh_offset"]
        if sec["sh_flags"] & 4 and sec["sh_type"] != "SHT_NOBITS":
            saw_exec = True
            ln = min(sec["sh_size"], MAX_SECTION_READ)
            if ln > 0 and sec["sh_offset"] < len(data):
                max_ent = max(max_ent, entropy_bytes(data[sec["sh_offset"]:sec["sh_offset"] + ln]))
    if not saw_exec:  # no usable section table (stripped / UPX): use executable segments
        for off, sz in exec_segs[:16]:
            ln = min(sz, MAX_SECTION_READ)
            if ln > 0 and off < len(data):
                max_ent = max(max_ent, entropy_bytes(data[off:off + ln]))
    needed = []
    dyn = _guard(lambda: elf.get_section_by_name(".dynamic"), None)
    if dyn is not None:
        for t in _guard(lambda: list(_take(dyn.iter_tags(), 512)), []):
            if t.entry.d_tag == "DT_NEEDED" and len(needed) < 256:
                needed.append(str(t.needed)[:128])
    res["elf"] = {"machine": machine, "static": not has_interp, "stripped": stripped,
                  "interpreter": interp if has_interp else None, "needed": needed, "sections": names}
    res["segments"] = segs
    res["goSectionOffset"] = go_off
    res["maxSectionEntropy"] = max_ent
    return res


def _take(it, n):
    for i, x in enumerate(it):
        if i >= n:
            return
        yield x
