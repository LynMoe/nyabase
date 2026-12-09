import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import extract  # noqa: E402


class VersionTest(unittest.TestCase):
    def test_shape_and_stability(self):
        v = extract.analyzer_version(None)
        self.assertRegex(v, r"^%s\+[0-9a-f]{12}$" % extract.BASE_VERSION)
        self.assertEqual(v, extract.analyzer_version(None))

    def test_rules_change_the_version(self):
        with tempfile.TemporaryDirectory() as d:
            base = extract.analyzer_version(d)
            self.assertEqual(base, extract.analyzer_version(None))
            with open(os.path.join(d, "a.yar"), "w") as f:
                f.write("rule a { condition: true }")
            one = extract.analyzer_version(d)
            self.assertNotEqual(base, one)
            with open(os.path.join(d, "a.yar"), "w") as f:
                f.write("rule a { condition: false }")
            self.assertNotEqual(one, extract.analyzer_version(d))


if __name__ == "__main__":
    unittest.main()
