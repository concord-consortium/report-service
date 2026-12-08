import os
import unittest

from helpers import TempDir, storage_format

from lib import duck


class WriteSettingsTest(unittest.TestCase):
    def test_strings_at_volume_are_stored_with_zstd(self):
        with TempDir() as d:
            db = os.path.join(d, "t.duckdb")
            duck.create(db)
            duck.run(db, "CREATE TABLE t AS SELECT '{url: https://activity-player.concord.org/?page=page_' || (i % 40) "
                         "|| ', session: ' || md5(i::VARCHAR) || '}' AS extras, 'CODAP' AS application "
                         "FROM range(200000) r(i);")
            self.assertEqual(storage_format(db), ("v1.5.0+", ["ZSTD"]))

    def test_read_only_sessions_change_no_settings(self):
        with TempDir() as d:
            db = os.path.join(d, "t.duckdb")
            duck.create(db)
            self.assertEqual(duck.scalar(db, "SELECT current_setting('zstd_min_string_length');", readonly=True), "4096")
            self.assertEqual(duck.scalar(db, "SELECT current_setting('zstd_min_string_length');"), "1")


if __name__ == "__main__":
    unittest.main()
