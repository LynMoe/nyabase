import os
import random
import re
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import elfinfo  # noqa: E402
import notable  # noqa: E402

# The single regex _ipports used before it anchored on ':' (kept as the oracle).
OLD_IPPORT_RE = re.compile(rb"(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}:\d{2,5}(?![\d])")


def old_ipports(data, n):
    out = []
    for m in OLD_IPPORT_RE.finditer(data, 0, n):
        s = m.group(0).decode()
        ip, port = s.rsplit(":", 1)
        if all(int(o) <= 255 for o in ip.split(".")) and int(port) <= 65535:
            out.append(s)
        if len(out) >= 2000:
            break
    return out


class IpPortTest(unittest.TestCase):
    def test_crafted_cases_match_the_old_regex(self):
        cases = [
            b"x1.2.3.4:80y", b"1.2.3.4:80", b"10.0.0.1:443/path", b"a 192.168.1.10:8080 b",
            b"1111.2.3.4:80", b"9.1.2.3.4:80", b".1.2.3.4:80", b"1.2.3.4:808080", b"1.2.3.4:8",
            b"1.2.3.4:80:5.6.7.8:90", b"300.1.1.1:80 1.1.1.1:70000", b"255.255.255.255:65535",
            b"123.123.123.123:12345", b"0123.123.123.123:1", b"host:22 1.2.3.4:", b":80", b"1.2.3:80",
        ]
        for c in cases:
            with self.subTest(c=c):
                self.assertEqual(notable._ipports(c, len(c)), old_ipports(c, len(c)))

    def test_random_bytes_dense_in_digits_dots_and_colons_match(self):
        rng = random.Random(7)
        alphabet = b"0123456789..::ab "
        for _ in range(200):
            data = bytes(rng.choice(alphabet) for _ in range(rng.randint(0, 400)))
            n = rng.randint(0, len(data))
            self.assertEqual(notable._ipports(data, n), old_ipports(data, n), data)


class EntropyTest(unittest.TestCase):
    def test_small_files_are_counted_exactly(self):
        data = bytes(range(256)) * 1000
        self.assertAlmostEqual(elfinfo.file_entropy(data), 8.0, places=6)

    def test_large_files_are_estimated_from_a_sample(self):
        rng = random.Random(3)
        size = elfinfo.ENTROPY_SAMPLE * 2 + 12345
        # Half low-entropy (text-like), half random: the even sample sees both halves.
        low = (b"the quick brown fox jumps over the lazy dog " * (size // 88 + 1))[: size // 2]
        high = rng.randbytes(size - len(low))
        data = low + high
        exact = elfinfo.entropy_counts(__import__("collections").Counter(data), len(data))
        self.assertAlmostEqual(elfinfo.file_entropy(data), exact, delta=0.05)


if __name__ == "__main__":
    unittest.main()
