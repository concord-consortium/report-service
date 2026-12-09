import os
import unittest
from unittest import mock

from helpers import FIXTURE_KEY, TempDir, storage_format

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

    def test_only_writing_sessions_store_short_strings_compressed(self):
        with TempDir() as d:
            db = os.path.join(d, "t.duckdb")
            duck.create(db)
            self.assertEqual(duck.scalar(db, "SELECT current_setting('zstd_min_string_length');", readonly=True), "4096")
            self.assertEqual(duck.scalar(db, "SELECT current_setting('zstd_min_string_length');"), "1")


class SessionSettingsTest(unittest.TestCase):
    def tearDown(self):
        duck.session_settings = ""

    def test_configured_limit_and_spill_directory_apply_to_every_session(self):
        with TempDir() as d:
            db = os.path.join(d, "t.duckdb")
            spill = os.path.join(d, "spill")
            duck.create(db)
            self.assertEqual(duck.configure(spill, "1GiB"), "1GiB")
            self.assertTrue(os.path.isdir(spill))
            sql = "SELECT current_setting('memory_limit'), current_setting('temp_directory');"
            for readonly in (False, True):
                self.assertEqual(duck.run(db, sql, readonly=readonly), [["1.0 GiB", spill]])

    def test_default_limit_is_a_share_of_the_container(self):
        with TempDir() as d, mock.patch.object(duck, "container_memory", lambda: 10 * 2**30):
            limit = duck.configure(os.path.join(d, "spill"))
        self.assertEqual(limit, "6144MiB")

    def test_container_memory_reads_the_first_numeric_cgroup_limit(self):
        physical = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
        with TempDir() as d:
            v2, v1 = os.path.join(d, "memory.max"), os.path.join(d, "limit_in_bytes")
            with open(v2, "w") as fh:
                fh.write("max\n")
            with open(v1, "w") as fh:
                fh.write("2147483648\n")
            self.assertEqual(duck.container_memory((v2, v1)), 2147483648)
            with open(v1, "w") as fh:
                fh.write("9223372036854771712\n")
            self.assertEqual(duck.container_memory((v2, v1)), physical)
            self.assertEqual(duck.container_memory((os.path.join(d, "missing"),)), physical)



class ErrorTextTest(unittest.TestCase):
    def test_an_error_quoting_a_value_logs_neither_the_key_nor_the_text(self):
        with self.assertRaises(duck.DuckError) as ctx:
            duck.run(":memory:", f"SELECT CAST('{FIXTURE_KEY} student text' AS INTEGER);")
        self.assertIn("Conversion Error", str(ctx.exception))
        self.assertNotIn(FIXTURE_KEY, str(ctx.exception))
        self.assertNotIn("student text", str(ctx.exception))
        self.assertIn(FIXTURE_KEY, ctx.exception.stderr)

    def test_an_unquoted_uuid_is_removed_too(self):
        self.assertEqual(duck.loggable(f"Invalid Input Error: bad key {FIXTURE_KEY.upper()}\nmore"),
                         "Invalid Input Error: bad key <uuid>")

    def test_a_quoted_value_spanning_lines_is_removed(self):
        self.assertEqual(duck.loggable('Conversion Error: could not parse "2025-01-01 student\ntext here" as TIMESTAMP\nLINE 1'),
                         "Conversion Error: could not parse <value>")

    def test_a_startup_file_is_ignored(self):
        with TempDir() as d:
            with open(os.path.join(d, ".duckdbrc"), "w") as fh:
                fh.write("SELECT 'from the startup file';\n")
            with mock.patch.dict(os.environ, {"HOME": d}):
                self.assertEqual(duck.run(":memory:", "SELECT 42;"), [["42"]])

    def test_a_message_without_values_survives(self):
        self.assertEqual(duck.loggable("Out of Memory Error: could not allocate block of size 256.0 KiB\n"),
                         "Out of Memory Error: could not allocate block of size 256.0 KiB")


if __name__ == "__main__":
    unittest.main()
