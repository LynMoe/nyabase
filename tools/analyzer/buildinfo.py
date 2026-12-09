"""Go debug/buildinfo reader (no execution, bounded).

Layout: a 32-byte header at a 16-byte aligned offset: 14 bytes magic
"\\xff Go buildinf:", byte 14 pointer size, byte 15 flags (bit0 big endian,
bit1 inline strings, Go >= 1.18).  Inline: varint-length version string, then
varint-length modinfo, right after the header.  Otherwise two pointers (at +16
and +16+ptrsize) to Go string headers (ptr, len), resolved through the PT_LOAD
segments.  Modinfo has a 16-byte sentinel at each end.
"""
import struct

MAGIC = b"\xff Go buildinf:"
MAX_STR = 1 << 20  # version / modinfo upper bound


def _uvarint(data, pos):
    x = shift = 0
    for i in range(10):
        if pos + i >= len(data):
            return None
        b = data[pos + i]
        if b < 0x80:
            return x | (b << shift), pos + i + 1
        x |= (b & 0x7F) << shift
        shift += 7
    return None


def _vaddr_to_off(segments, vaddr):
    for va, off, filesz in segments:
        if va <= vaddr < va + filesz:
            return off + (vaddr - va)
    return None


def _read_ptr_string(data, segments, hdr_vaddr, psize, order):
    off = _vaddr_to_off(segments, hdr_vaddr)
    if off is None or off + 2 * psize > len(data):
        return None
    fmt = order + ("Q" if psize == 8 else "I")
    ptr = struct.unpack_from(fmt, data, off)[0]
    ln = struct.unpack_from(fmt, data, off + psize)[0]
    if ln > MAX_STR:
        return None
    soff = _vaddr_to_off(segments, ptr)
    if soff is None or soff + ln > len(data):
        return None
    return bytes(data[soff:soff + ln])


def parse_header(data, pos, segments):
    """Parse the header at `pos`; returns (version, modinfo) strings or None."""
    if bytes(data[pos:pos + 14]) != MAGIC or pos + 32 > len(data):
        return None
    psize, flags = data[pos + 14], data[pos + 15]
    if flags & 2:
        r = _uvarint(data, pos + 32)
        if r is None or r[0] > MAX_STR:
            return None
        ln, p = r
        version = bytes(data[p:p + ln])
        r = _uvarint(data, p + ln)
        if r is None or r[0] > MAX_STR:
            return version.decode("latin-1"), ""
        mln, mp = r
        mod = bytes(data[mp:mp + mln])
    else:
        if psize not in (4, 8):
            return None
        order = ">" if flags & 1 else "<"
        fmt = order + ("Q" if psize == 8 else "I")
        vptr = struct.unpack_from(fmt, data, pos + 16)[0]
        mptr = struct.unpack_from(fmt, data, pos + 16 + psize)[0]
        version = _read_ptr_string(data, segments, vptr, psize, order)
        if version is None:
            return None
        mod = _read_ptr_string(data, segments, mptr, psize, order) or b""
    return version.decode("latin-1"), mod.decode("utf-8", "replace")


def find_header(data, section_offset, segments):
    """Locate and parse the buildinfo; `data` is bytes-like (mmap ok)."""
    cands = []
    if section_offset is not None:
        cands.append(section_offset)
    start = 0
    while len(cands) < 16:
        i = data.find(MAGIC, start)
        if i < 0:
            break
        if i % 16 == 0:
            cands.append(i)
        start = i + 1
    for pos in cands:
        try:
            r = parse_header(data, pos, segments)
        except (struct.error, IndexError, ValueError):
            r = None
        if r and r[0].startswith("go"):
            return r
    return None


def parse_modinfo(mod):
    if len(mod) >= 33 and mod[-17] == "\n":
        mod = mod[16:-16]
    info = {"path": "", "mainModule": "", "deps": [], "settings": {}}
    for line in mod.split("\n"):
        f = line.split("\t")
        if f[0] == "path" and len(f) > 1:
            info["path"] = f[1]
        elif f[0] == "mod" and len(f) > 1:
            info["mainModule"] = f[1]
        elif f[0] == "dep" and len(f) > 1 and len(info["deps"]) < 2000:
            info["deps"].append(f[1])
        elif f[0] == "build" and len(f) > 1 and "=" in f[1] and len(info["settings"]) < 100:
            k, v = f[1].split("=", 1)
            info["settings"][k.strip('"')[:100]] = v.strip('"')[:300]
    return info


def go_build_info(data, section_offset, segments):
    r = find_header(data, section_offset, segments)
    if r is None:
        return None
    info = parse_modinfo(r[1])
    info["goVersion"] = r[0][:64]
    return info
