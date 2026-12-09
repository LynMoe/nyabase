"""Time budget and caps: hostile section tables must neither run unbounded nor hide evidence.

Run inside the image (needs pyelftools, `file`): see test.sh."""
import hashlib
import os
import struct
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import elfinfo  # noqa: E402
import extract  # noqa: E402

EVIDENCE = b"stratum+tcp://pool.example.org:3333 frps vmess\0"


def crafted_elf(nsec=4096, region=2 << 20, name_off=0, extra=EVIDENCE):
    """x86-64 ELF whose sh_name fields all point at a non-NUL string-table region."""
    shoff = 64
    strtab_off = shoff + nsec * 64
    ehdr = b"\x7fELF" + bytes([2, 1, 1, 0]) + b"\0" * 8
    ehdr += struct.pack("<HHIQQQIHHHHHH", 2, 62, 1, 0x400000, 0, shoff, 0, 64, 56, 0, 64, nsec, 1)
    shdrs = b""
    for i in range(nsec):
        typ = 3 if i == 1 else 1
        off, size = (strtab_off, region + 1) if i == 1 else (0, 0)
        shdrs += struct.pack("<IIQQQQIIQQ", 0 if i != 1 else name_off, typ, 0, 0, off, size, 0, 0, 1, 0)
    return ehdr + shdrs + b"A" * region + b"\0" + extra


class BudgetTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved = (extract.ITEM_BUDGET, dict(extract.SLICES))
        signal_mod = extract.signal
        signal_mod.signal(signal_mod.SIGALRM, extract._on_alarm)

    def tearDown(self):
        extract.ITEM_BUDGET = self.saved[0]
        extract.SLICES.update(self.saved[1])
        self.tmp.cleanup()

    def run_bytes(self, blob, budget=3):
        extract.ITEM_BUDGET = budget
        path = os.path.join(self.tmp.name, "sample")
        with open(path, "wb") as f:
            f.write(blob)
        sha = hashlib.sha256(blob).hexdigest()
        t = time.monotonic()
        r = extract.run_item({"sha256": sha, "path": path}, [])
        return r, time.monotonic() - t

    def test_many_sections_with_unterminated_names(self):
        r, took = self.run_bytes(crafted_elf())
        self.assertTrue(r["ok"], r)
        self.assertLess(took, 3 + 2, took)
        facts = r["facts"]
        self.assertTrue(any("stratum" in s for s in facts["notableStrings"]), facts["notableStrings"])
        self.assertEqual(facts["format"], "elf")
        # names are read with a bound; hitting it is recorded
        self.assertIn("elf:name-truncated", facts["incomplete"])

    def test_section_count_cap_is_recorded(self):
        r, _ = self.run_bytes(crafted_elf(nsec=4096 + 5, region=64))
        self.assertIn("elf:sections-capped", r["facts"]["incomplete"])

    def test_clean_item_has_empty_incomplete(self):
        r, _ = self.run_bytes(crafted_elf(nsec=4, region=16, name_off=16) )
        self.assertEqual(r["facts"]["incomplete"], [])

    def test_budget_is_not_swallowed_by_except_exception(self):
        def spin(*_a):
            while True:
                try:
                    time.sleep(0.01)
                except Exception:
                    pass
        orig = elfinfo.read_sections
        elfinfo.read_sections = spin
        try:
            r, took = self.run_bytes(crafted_elf(nsec=4, region=16), budget=10)
        finally:
            elfinfo.read_sections = orig
        self.assertTrue(r["ok"])
        self.assertLess(took, 10 * extract.SLICES["elf:sections"] + 3, took)
        facts = r["facts"]
        self.assertIn("elf:sections", facts["incomplete"])
        # the cheap evidence stages still ran in their own slices
        self.assertTrue(any("stratum" in s for s in facts["notableStrings"]))
        self.assertEqual(facts["format"], "elf")

    def test_slow_stage_does_not_starve_later_stages(self):
        import notable
        orig = notable.notable_strings

        def spin(_data):
            while True:
                try:
                    pass
                except Exception:
                    pass
        notable.notable_strings = spin
        try:
            r, took = self.run_bytes(crafted_elf(nsec=4, region=16), budget=5)
        finally:
            notable.notable_strings = orig
        self.assertIn("strings", r["facts"]["incomplete"])
        self.assertLess(took, 5 + 2)
        self.assertIsNotNone(r["facts"]["elf"])  # sections stage still got its slice

    def test_no_time_left_marks_stages_skipped(self):
        extract._deadline[0] = time.monotonic() - 1
        extract._cuts.clear()
        self.assertEqual(extract.stage("strings", lambda: ["x"], []), [])
        self.assertEqual(extract._cuts, ["strings"])

    def test_entropy_total_cap(self):
        # executable ranges beyond the per-file entropy budget are skipped and recorded
        old = elfinfo.MAX_ENTROPY_TOTAL
        elfinfo.MAX_ENTROPY_TOTAL = 1024
        try:
            blob = bytearray(crafted_elf(nsec=4, region=16, name_off=16))
            # sections 2 and 3 executable, 600 bytes each at distinct ranges
            for i, off in ((2, 0), (3, 1)):
                struct.pack_into("<QQQQ", blob, 64 + i * 64 + 8, 4, 0, off, 600)
            r, _ = self.run_bytes(bytes(blob))
        finally:
            elfinfo.MAX_ENTROPY_TOTAL = old
        self.assertIn("elf:entropy-capped", r["facts"]["incomplete"])


if __name__ == "__main__":
    unittest.main()
