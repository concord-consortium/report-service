import datetime
import hashlib
import hmac
import os
import shutil
import unittest

from helpers import FIXTURE_KEY, StorageAssertions, TEST_HMAC_KEY, TempDir, quiet_log

from fixtures import make_parquet
from lib import duck, logs

MONTHS = [datetime.date(2025, 1, 1), datetime.date(2025, 2, 1)]


def local_lister(root):
    def lister(prefix, month):
        return logs.local_count(os.path.join(root, logs.month_key(month)))
    return lister


def local_syncer(root):
    def syncer(prefix, month, dest):
        shutil.copytree(os.path.join(root, logs.month_key(month)), dest, dirs_exist_ok=True)
    return syncer


class WindowTest(unittest.TestCase):
    def test_24_months_ending_at_last_month(self):
        w = logs.window(datetime.date(2026, 11, 1))
        self.assertEqual(len(w), 24)
        self.assertEqual((w[0], w[-1]), (datetime.date(2024, 12, 1), datetime.date(2026, 11, 1)))

    def test_fill_refuses_unfilled_placeholders(self):
        with self.assertRaises(logs.LogLoadError):
            logs.fill("SELECT '__MONTH__', __NFILES__", {"MONTH": "2025/01"})


class LoadTest(StorageAssertions, unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = TempDir()
        d = cls.tmp.__enter__()
        cls.s3 = os.path.join(d, "s3")
        make_parquet.write(cls.s3)
        cls.db = os.path.join(d, "logs.duckdb")
        logs.load_window(cls.db, MONTHS, "s3://unused/prefix", os.path.join(d, "work"), TEST_HMAC_KEY,
                                      quiet_log, lister=local_lister(cls.s3), syncer=local_syncer(cls.s3))
        cls.work = os.path.join(d, "work")

    @classmethod
    def tearDownClass(cls):
        cls.tmp.__exit__(None, None, None)

    def test_strings_are_stored_with_zstd(self):
        self.assert_zstd_format(self.db)

    def q(self, sql):
        return duck.run(self.db, sql, readonly=True)

    def test_columns_are_the_raw_log_less_username_and_time(self):
        self.assertEqual([r[0] for r in self.q("SELECT column_name FROM duckdb_columns() WHERE table_name = 'events' "
                                               "ORDER BY column_index;")],
                         ["id", "session", "application", "activity", "event", "event_value", "parameters", "extras",
                          "timestamp", "learner_host", "learner_key_hash", "source_month", "source_file"])

    def test_hash_is_python_hmac(self):
        expected = hmac.new(TEST_HMAC_KEY.encode(), FIXTURE_KEY.encode(), hashlib.sha256).hexdigest()
        self.assertEqual(self.q("SELECT learner_key_hash FROM events WHERE session = 's-ap';"), [[expected]])

    def test_key_repeated_inside_the_row_is_replaced_by_its_hash(self):
        expected = hmac.new(TEST_HMAC_KEY.encode(), FIXTURE_KEY.encode(), hashlib.sha256).hexdigest()
        activity, event_value, parameters, extras = self.q(
            "SELECT activity, event_value, parameters, extras FROM events WHERE session = 's-ap';")[0]
        self.assertEqual(activity, f"https://authoring.concord.org/api/v1/activities/2.json?learner={expected}")
        self.assertEqual(event_value, f"left page 2 for learner {expected}")
        self.assertEqual(parameters, f'{{"new_page": 3, "learner": "{expected}"}}')
        self.assertIn(f"external_activity_data/{expected}", extras)
        self.assertIn("page_3", extras)

    def test_numeric_endpoint_is_hashed_but_not_replaced_in_text(self):
        expected = hmac.new(TEST_HMAC_KEY.encode(), b"42", hashlib.sha256).hexdigest()
        self.assertEqual(self.q("SELECT learner_host, learner_key_hash, event_value FROM events WHERE session = 's-codap';"),
                         [["learn.concord.org", expected,
                           'name: "Sampler", url: "https://codap.concord.org/plugins/sampler/index.html?x=42"']])

    def test_missing_endpoint_gives_null_host_and_hash(self):
        self.assertEqual(self.q("SELECT DISTINCT learner_host, learner_key_hash FROM events WHERE session = 's-v3';"),
                         [["NULL", "NULL"]])

    def test_no_username_or_raw_key_anywhere(self):
        columns = [r[0] for r in self.q("SELECT column_name FROM duckdb_columns() WHERE table_name = 'events';")]
        dump = "\n".join(",".join(r) for r in self.q(
            f"SELECT concat_ws(chr(31), {', '.join(f'{chr(34)}{c}{chr(34)}::VARCHAR' for c in columns)}) FROM events;"))
        self.assertIn("Sampler", dump)
        self.assertNotIn(make_parquet.FULL_NAME, dump)
        self.assertNotIn(FIXTURE_KEY, dump)

    def test_raw_values_are_kept(self):
        self.assertEqual(self.q("SELECT id, event, \"timestamp\" FROM events WHERE session = 's-ap';"),
                         [["1", "change_activity_page", "1736866800123"]])

    def test_load_log_rows_equal_per_month_counts(self):
        self.assertEqual(self.q("SELECT source_month, rows, files, contributing_files, parquet_rows FROM load_log "
                                "ORDER BY 1;"),
                         [["2025/01", "3", "2", "2", "3"], ["2025/02", "1", "1", "1", "1"]])

    def test_source_file_is_relative_to_the_month_root(self):
        self.assertEqual(self.q("SELECT DISTINCT source_file FROM events WHERE source_month = '2025/02';"),
                         [["2025/02/03/10/c.parquet"]])

    def test_raw_copies_are_deleted(self):
        self.assertEqual(logs.local_count(os.path.join(self.work, "raw")), (0, 0))

    def test_no_hmac_function_stored(self):
        self.assertEqual(self.q("SELECT count(*) FROM duckdb_functions() WHERE function_name = 'hmac';"), [["0"]])


class FailureTest(unittest.TestCase):
    def test_empty_file_fails_the_month_and_leaves_no_rows(self):
        with TempDir() as d:
            s3 = os.path.join(d, "s3")
            make_parquet.write(s3, empty="2025/02/04/00/empty.parquet")
            db = os.path.join(d, "logs.duckdb")
            with self.assertRaises(duck.DuckError) as ctx:
                logs.load_window(db, MONTHS, "s3://unused/prefix", os.path.join(d, "work"), TEST_HMAC_KEY,
                                 quiet_log, lister=local_lister(s3), syncer=local_syncer(s3))
            self.assertIn("file count mismatch 2025/02", str(ctx.exception))
            self.assertEqual(duck.run(db, "SELECT count(*) FROM events WHERE source_month = '2025/02';"), [["0"]])
            self.assertEqual(duck.run(db, "SELECT source_month FROM load_log;"), [["2025/01"]])
            self.assertEqual(logs.local_count(os.path.join(d, "work", "raw")), (0, 0))

    def test_copy_that_differs_from_the_listing_fails_after_one_retry(self):
        with TempDir() as d:
            s3 = os.path.join(d, "s3")
            make_parquet.write(s3)
            calls = []

            def short_syncer(prefix, month, dest):
                calls.append(month)
                local_syncer(s3)(prefix, month, dest)
                first = next(os.path.join(root, name) for root, _, names in os.walk(dest) for name in names)
                os.remove(first)

            with self.assertRaises(logs.LogLoadError):
                logs.load_window(os.path.join(d, "l.duckdb"), MONTHS[:1], "s3://unused/prefix",
                                 os.path.join(d, "work"), TEST_HMAC_KEY, quiet_log,
                                 lister=local_lister(s3), syncer=short_syncer)
            self.assertEqual(len(calls), 2)
            self.assertEqual(logs.local_count(os.path.join(d, "work", "raw")), (0, 0))


if __name__ == "__main__":
    unittest.main()
