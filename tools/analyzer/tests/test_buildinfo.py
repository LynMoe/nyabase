import struct
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import buildinfo  # noqa: E402
import notable  # noqa: E402

SENT = b"0w\xaf\x0c\x92t\x08\x02A\xe1\xc1\x07\xe6\xd6\x18\xe6"
MOD = (b"path\texample.com/inspector-sample\nmod\texample.com/inspector-sample\t(devel)\t\n"
       b"dep\tgolang.org/x/text\tv0.14.0\th1:abc\nbuild\t-compiler=gc\nbuild\tCGO_ENABLED=0\n"
       b"build\t-ldflags=\"-s -w\"\n")


def uvarint(n):
    out = bytearray()
    while n >= 0x80:
        out.append(n & 0x7F | 0x80)
        n >>= 7
    out.append(n)
    return bytes(out)


def inline(version=b"go1.22.1", mod=MOD):
    hdr = buildinfo.MAGIC + bytes([8, 2]) + b"\0" * 16
    m = SENT + mod + SENT
    return hdr + uvarint(len(version)) + version + uvarint(len(m)) + m


def pointer(order, psize, version=b"go1.16.5", mod=MOD):
    """A pointer-mode image: header at 0x1000 file / 0x401000 vaddr, strings after."""
    base = 0x400000
    m = SENT + mod + SENT
    fmt = order + ("Q" if psize == 8 else "I")
    strs_off = 0x1100
    vptr, mptr = base + strs_off, base + strs_off + 0x100
    sh = base + 0x1040  # string headers
    img = bytearray(0x2000)
    img[0x1000:0x1000 + 14] = buildinfo.MAGIC
    img[0x100E] = psize
    img[0x100F] = 1 if order == ">" else 0
    struct.pack_into(fmt, img, 0x1010, sh)
    struct.pack_into(fmt, img, 0x1010 + psize, sh + 2 * psize)
    struct.pack_into(fmt, img, 0x1040, vptr)
    struct.pack_into(fmt, img, 0x1040 + psize, len(version))
    struct.pack_into(fmt, img, 0x1040 + 2 * psize, mptr)
    struct.pack_into(fmt, img, 0x1040 + 3 * psize, len(m))
    img[strs_off:strs_off + len(version)] = version
    img[strs_off + 0x100:strs_off + 0x100 + len(m)] = m
    return bytes(img), [(base, 0, 0x2000)]


class BuildInfoTest(unittest.TestCase):
    def check(self, info, version):
        self.assertEqual(info["goVersion"], version)
        self.assertEqual(info["path"], "example.com/inspector-sample")
        self.assertEqual(info["mainModule"], "example.com/inspector-sample")
        self.assertEqual(info["deps"], ["golang.org/x/text"])
        self.assertEqual(info["settings"]["CGO_ENABLED"], "0")
        self.assertEqual(info["settings"]["-ldflags"], "-s -w")

    def test_inline_found_by_magic_scan(self):
        data = b"\0" * 64 + inline() + b"tail"
        self.check(buildinfo.go_build_info(data, None, []), "go1.22.1")

    def test_inline_via_section_offset(self):
        data = b"junk" * 7 + inline()
        self.check(buildinfo.go_build_info(data, 28, []), "go1.22.1")

    def test_pointer_little_and_big_endian_32_and_64(self):
        for order in ("<", ">"):
            for psize in (4, 8):
                data, segs = pointer(order, psize)
                self.check(buildinfo.go_build_info(data, None, segs), "go1.16.5")

    def test_unaligned_magic_is_ignored(self):
        data = b"\0" * 5 + inline()
        self.assertIsNone(buildinfo.go_build_info(data, None, []))

    def test_garbage_and_truncation(self):
        full = inline()
        for cut in range(0, len(full), 7):
            buildinfo.go_build_info(full[:cut], None, [])  # must not raise
        self.assertIsNone(buildinfo.go_build_info(b"\xff Go buildinf:" + b"\xff" * 40, None, []))

    def test_oversized_varint_rejected(self):
        hdr = buildinfo.MAGIC + bytes([8, 2]) + b"\0" * 16 + uvarint(1 << 40)
        self.assertIsNone(buildinfo.go_build_info(hdr + b"x" * 64, None, []))


class NotableTest(unittest.TestCase):
    def test_rust_crates(self):
        d = (b"\0/root/.cargo/registry/src/index.crates.io-6f17d22bba15001f/tokio-util-0.7.10/src/x.rs\0"
             b"/usr/local/cargo/registry/src/github.com-1ecc6299db9ec823/h2-0.3.24/src/a.rs"
             b"/rustc/0123456789abcdef0123456789abcdef01234567/library/std/src/io.rs")
        self.assertEqual(notable.rust_crates(d), ["h2", "std", "tokio-util"])

    def test_notable(self):
        d = (b"\0\0https://pool.example.org/stratum+tcp x\0 1.2.3.4:3333 \0 300.1.1.1:99 "
             b"foo.bar.xyz VMess config\0github.com/fatedier/frp/pkg/util")
        s = notable.notable_strings(d)
        self.assertIn("https://pool.example.org/stratum+tcp", s)
        self.assertIn("1.2.3.4:3333", s)
        self.assertNotIn("300.1.1.1:99", s)
        self.assertIn("foo.bar.xyz", s)
        self.assertIn("github.com/fatedier/frp", s)
        self.assertTrue(any("vmess" in x for x in s))
        self.assertTrue(all(len(x) <= 200 for x in s))


if __name__ == "__main__":
    unittest.main()
