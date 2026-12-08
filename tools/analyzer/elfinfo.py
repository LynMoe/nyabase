"""ELF structure facts, best effort on hostile input (pyelftools, every step guarded)."""
import math
from collections import Counter

import struct

from elftools.elf.elffile import ELFFile

MAX_SECTIONS = 4096
MAX_SECTION_READ = 64 << 20
MAX_ENTROPY_TOTAL = 256 << 20  # executable-section bytes hashed per file
MAX_NAME = 256  # section name bytes read
MAX_DYNAMIC = 512
MAX_NEEDED = 256
ENTROPY_CHUNK = 4 << 20


def entropy_counts(counts, total):
    if total <= 0:
        return 0.0
    return -sum(c / total * math.log2(c / total) for c in counts.values() if c)


def entropy_range(data, off, ln, counts):
    """Adds data[off:off+ln] to `counts` in chunks (a time budget can interrupt between chunks)."""
    end = min(off + ln, len(data))
    for a in range(off, end, ENTROPY_CHUNK):
        counts.update(data[a:min(a + ENTROPY_CHUNK, end)])


# Above this size the whole-file entropy is estimated from ENTROPY_WINDOWS evenly spaced windows:
# the byte histogram is a pure-Python count (25 s for 175 MB on a slow server CPU, past its time
# slice), and the value is only context for the model; packing is judged by section entropy.
ENTROPY_SAMPLE = 32 << 20
ENTROPY_WINDOWS = 128


def file_entropy(data, cap=512 << 20):
    counts = Counter()
    n = min(len(data), cap)
    if n <= ENTROPY_SAMPLE:
        step = 8 << 20
        for off in range(0, n, step):
            counts.update(data[off:min(off + step, n)])
        return entropy_counts(counts, n)
    window = ENTROPY_SAMPLE // ENTROPY_WINDOWS
    stride = (n - window) / (ENTROPY_WINDOWS - 1)
    total = 0
    for i in range(ENTROPY_WINDOWS):
        off = int(i * stride)
        chunk = data[off:off + window]
        counts.update(chunk)
        total += len(chunk)
    return entropy_counts(counts, total)


def _guard(fn, default):
    try:
        return fn()
    except Exception:
        return default


def read_program(fileobj, data):
    """ELF header and program headers (cheap, bounded). None when pyelftools rejects the file."""
    try:
        elf = ELFFile(fileobj)
    except Exception:
        return None
    machine = _guard(lambda: str(elf["e_machine"]).replace("EM_", "").lower(), "unknown")
    segs, exec_segs, interp, has_interp = [], [], None, False
    n_ph = _guard(lambda: min(elf.num_segments(), MAX_SECTIONS), 0)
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
        elif t == "PT_INTERP":
            if not has_interp:
                # read the name ourselves: pyelftools would read all p_filesz bytes
                interp = _cstr(data, h.p_offset, min(h.p_filesz, MAX_NAME), MAX_NAME)
            has_interp = True
    return {"machine": machine, "segments": segs, "execSegments": exec_segs,
            "interpreter": interp if has_interp else None, "static": not has_interp,
            "bits": data[4], "order": "<" if data[5] != 2 else ">"}


def _cstr(data, off, limit, cap):
    """NUL-terminated string at data[off:], reading at most min(limit, cap) bytes."""
    n = max(0, min(limit, cap))
    if off < 0 or off >= len(data) or n == 0:
        return ""
    raw = bytes(data[off:off + n])
    return raw.split(b"\0", 1)[0].decode("latin-1")


def _section_headers(data, prog, note):
    """Yields (name_off, type, flags, offset, size, link) for at most MAX_SECTIONS headers."""
    is64, o = prog["bits"] == 2, prog["order"]
    if is64:
        shoff = struct.unpack_from(o + "Q", data, 0x28)[0]
        entsize, num, strndx = struct.unpack_from(o + "HHH", data, 0x3A)
        fmt, minsize = o + "IIQQQQI", 64
    else:
        shoff = struct.unpack_from(o + "I", data, 0x20)[0]
        entsize, num, strndx = struct.unpack_from(o + "HHH", data, 0x2E)
        fmt, minsize = o + "IIIIIII", 40
    if shoff == 0 or entsize < minsize:
        return None, 0, []

    def hdr(i):
        off = shoff + i * entsize
        if off + minsize > len(data):
            return None
        name, typ, flags, _addr, soff, size, link = struct.unpack_from(fmt, data, off)
        return name, typ, flags, soff, size, link

    if num == 0 or strndx == 0xFFFF:  # extended numbering lives in header 0
        h0 = hdr(0)
        if h0 is not None:
            if num == 0:
                num = h0[4]
            if strndx == 0xFFFF:
                strndx = h0[5]
    if num > MAX_SECTIONS:
        note("elf:sections-capped")
        num = MAX_SECTIONS
    out = []
    for i in range(num):
        h = hdr(i)
        if h is None:
            note("elf:section-table-truncated")
            break
        out.append(h)
    return strndx, num, out


def read_sections(data, prog, out, note):
    """Section-table facts into `out` (partial results survive an interrupted budget).

    Everything is read straight from `data` with fixed bounds: at most MAX_SECTIONS
    headers, names of at most MAX_NAME bytes, an entropy byte budget per file."""
    out.update(names=[], stripped=True, goff=None, maxEnt=0.0, needed=[])
    strndx, _num, hdrs = _section_headers(data, prog, note)
    if strndx is None:
        hdrs = []
    stroff = strsize = 0
    if strndx is not None and 0 < strndx < len(hdrs) and hdrs[strndx][1] == 3:
        stroff, strsize = hdrs[strndx][3], hdrs[strndx][4]
    counts, seen, total, saw_exec = Counter(), set(), 0, False
    dynamic = None
    for i, (noff, typ, flags, off, size, link) in enumerate(hdrs):
        name = ""
        if noff < strsize:
            name = _cstr(data, stroff + noff, strsize - noff, MAX_NAME + 1)
            if len(name) > MAX_NAME:
                note("elf:name-truncated")
                name = name[:MAX_NAME]
        if len(out["names"]) < 64 and name:
            out["names"].append(name[:64])
        if typ == 2 or name == ".symtab":
            out["stripped"] = False
        if name == ".go.buildinfo":
            out["goff"] = off
        if typ == 6 and dynamic is None:
            dynamic = (off, size, link)
        if flags & 4 and typ != 8:
            saw_exec = True
            ln = min(size, MAX_SECTION_READ)
            if ln > 0 and off < len(data) and (off, ln) not in seen:
                seen.add((off, ln))
                if total + ln > MAX_ENTROPY_TOTAL:
                    note("elf:entropy-capped")
                    continue
                total += ln
                counts = Counter()
                entropy_range(data, off, ln, counts)
                out["maxEnt"] = max(out["maxEnt"], entropy_counts(counts, sum(counts.values())))
    if not saw_exec:  # no usable section table (stripped / UPX): use executable segments
        for off, sz in prog["execSegments"][:16]:
            ln = min(sz, MAX_SECTION_READ)
            if ln > 0 and off < len(data) and total + ln <= MAX_ENTROPY_TOTAL:
                total += ln
                counts = Counter()
                entropy_range(data, off, ln, counts)
                out["maxEnt"] = max(out["maxEnt"], entropy_counts(counts, sum(counts.values())))
    if dynamic is not None:
        _needed(data, prog, dynamic, hdrs, out["needed"])


def _needed(data, prog, dynamic, hdrs, needed):
    off, size, link = dynamic
    if not 0 <= link < len(hdrs) or hdrs[link][1] != 3:
        return
    stroff, strsize = hdrs[link][3], hdrs[link][4]
    is64, o = prog["bits"] == 2, prog["order"]
    esz = 16 if is64 else 8
    fmt = o + ("qQ" if is64 else "iI")
    for k in range(min(size // esz, MAX_DYNAMIC)):
        p = off + k * esz
        if p + esz > len(data):
            break
        tag, val = struct.unpack_from(fmt, data, p)
        if tag == 0:
            break
        if tag == 1 and val < strsize and len(needed) < MAX_NEEDED:
            needed.append(_cstr(data, stroff + val, strsize - val, 128))
