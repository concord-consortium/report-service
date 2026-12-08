import datetime
import os
import unittest

from helpers import FIXTURE_KEY, TempDir

from lib import checks, duck

MONTHS = [datetime.date(2025, 1, 1), datetime.date(2025, 2, 1)]
HASH = "a" * 64


def make_logs(path, load_log_rows, events_per_month=None):
    duck.run(path, "CREATE TABLE events (source_month VARCHAR, learner_key_hash VARCHAR, extras VARCHAR, "
                   "source_file VARCHAR DEFAULT 'f0');"
                   "CREATE TABLE load_log (source_month VARCHAR, rows BIGINT, files BIGINT, contributing_files BIGINT, "
                   "parquet_rows BIGINT, loaded_at TIMESTAMP);")
    for month, rows, files, contributing, parquet_rows in load_log_rows:
        n = (events_per_month or {}).get(month, rows)
        duck.run(path, f"INSERT INTO load_log VALUES ('{month}', {rows}, {files}, {contributing}, {parquet_rows}, now());"
                       f"INSERT INTO events SELECT '{month}', '{HASH}', '{{}}', 'f' || (range % {contributing}) FROM range({n});")


CLEAN = [("2025/01", 3, 2, 2, 3), ("2025/02", 1, 1, 1, 1)]


class LogCountsTest(unittest.TestCase):
    def check(self, rows, **kw):
        with TempDir() as d:
            p = os.path.join(d, "l.duckdb")
            make_logs(p, rows, **kw)
            checks.log_counts(p, MONTHS)

    def test_clean_passes(self):
        self.check(CLEAN)

    def test_missing_month_fails(self):
        with self.assertRaisesRegex(checks.CheckFailed, "not the window"):
            self.check(CLEAN[:1])

    def test_rows_short_of_parquet_fail(self):
        with self.assertRaisesRegex(checks.CheckFailed, "2025/02: 1 events loaded but the Parquet holds 2"):
            self.check([CLEAN[0], ("2025/02", 1, 1, 1, 2)])

    def test_file_that_contributed_nothing_fails(self):
        with self.assertRaisesRegex(checks.CheckFailed, "2025/01: 1 files contributed rows but 2"):
            self.check([("2025/01", 3, 2, 1, 3), CLEAN[1]])

    def test_events_differing_from_load_log_fail(self):
        with self.assertRaisesRegex(checks.CheckFailed, "events holds 2 rows from 2 files but load_log says 3 from 2"):
            self.check(CLEAN, events_per_month={"2025/01": 2})

    def check_with(self, sql):
        with TempDir() as d:
            p = os.path.join(d, "l.duckdb")
            make_logs(p, CLEAN)
            duck.run(p, sql)
            checks.log_counts(p, MONTHS)

    def test_events_from_a_month_outside_the_window_fail(self):
        with self.assertRaisesRegex(checks.CheckFailed, r"events months \['2025/01', '2025/02', '2025/03'\]"):
            self.check_with(f"INSERT INTO events VALUES ('2025/03', '{HASH}', '{{}}', 'f0');")

    def test_events_with_no_month_fail(self):
        with self.assertRaisesRegex(checks.CheckFailed, r"events months \['2025/01', '2025/02', 'NULL'\]"):
            self.check_with(f"INSERT INTO events VALUES (NULL, '{HASH}', '{{}}', 'f0');")

    def test_events_from_fewer_files_than_load_log_says_fail(self):
        with self.assertRaisesRegex(checks.CheckFailed, "from 1 files but load_log says 3 from 2"):
            self.check_with("UPDATE events SET source_file = 'f0';")


class PortalChecksTest(unittest.TestCase):
    ALLOWLIST = {"t": {"db": "portal", "source": "t", "columns": [{"name": "id", "type": "BIGINT"},
                                                                  {"name": "name", "type": "VARCHAR"}]}}

    def db(self, d, sql):
        p = os.path.join(d, "p.duckdb")
        duck.run(p, sql)
        return p

    def test_exact_columns_clean_passes(self):
        with TempDir() as d:
            checks.exact_columns(self.db(d, "CREATE TABLE t (id BIGINT, name VARCHAR);"), self.ALLOWLIST)

    def test_extra_column_fails(self):
        with TempDir() as d, self.assertRaisesRegex(checks.CheckFailed, r"extra \[\('t', 'notes'\)\]"):
            checks.exact_columns(self.db(d, "CREATE TABLE t (id BIGINT, name VARCHAR, notes VARCHAR);"), self.ALLOWLIST)

    def test_extra_table_fails(self):
        with TempDir() as d, self.assertRaisesRegex(checks.CheckFailed, "extra"):
            checks.exact_columns(self.db(d, "CREATE TABLE t (id BIGINT, name VARCHAR); CREATE TABLE u (x INT);"),
                                 self.ALLOWLIST)

    def test_a_table_in_another_schema_or_an_index_fails(self):
        for extra in ("CREATE SCHEMA dup; CREATE TABLE dup.t (id BIGINT);", "CREATE INDEX i ON t (id);"):
            with self.subTest(extra=extra), TempDir() as d, \
                    self.assertRaisesRegex(checks.CheckFailed, "unexpected objects"):
                checks.exact_columns(self.db(d, "CREATE TABLE t (id BIGINT, name VARCHAR); " + extra), self.ALLOWLIST)

    def test_view_or_macro_fails(self):
        with TempDir() as d, self.assertRaisesRegex(checks.CheckFailed, "unexpected objects"):
            checks.exact_columns(self.db(d, "CREATE TABLE t (id BIGINT, name VARCHAR); "
                                            "CREATE MACRO leaky(x) AS x;"), self.ALLOWLIST)

    def test_table_count_mismatch_fails(self):
        with TempDir() as d:
            p = self.db(d, "CREATE TABLE t AS SELECT range AS id, 'x' AS name FROM range(3);")
            checks.table_counts(p, {"t": 3})
            with self.assertRaisesRegex(checks.CheckFailed, "t: 3 rows written but 4 were read"):
                checks.table_counts(p, {"t": 4})


class HashAndLeakTest(unittest.TestCase):
    def setUp(self):
        self.tmp = TempDir()
        d = self.tmp.__enter__()
        self.logs = os.path.join(d, "l.duckdb")
        self.pl = os.path.join(d, "p.duckdb")
        self.scratch = os.path.join(d, "s.duckdb")
        make_logs(self.logs, CLEAN)
        duck.run(self.pl, f"CREATE TABLE portal_learners (id BIGINT, learner_key_hash VARCHAR);"
                          f"INSERT INTO portal_learners VALUES (1, '{HASH}'), (2, NULL);"
                          f"CREATE TABLE lara_managed_interactives (id BIGINT, authored_urls VARCHAR[]);"
                          f"INSERT INTO lara_managed_interactives VALUES (1, ['https://a.org/x']);")
        duck.run(self.scratch, f"CREATE TABLE raw_keys AS SELECT '{FIXTURE_KEY}' AS k, '{HASH}' AS h;")

    def tearDown(self):
        self.tmp.__exit__(None, None, None)

    def test_clean_passes(self):
        checks.hash_shape(self.logs, self.pl)
        checks.leaks([self.logs, self.pl], self.scratch)

    def test_non_hex_hash_fails(self):
        duck.run(self.pl, "INSERT INTO portal_learners VALUES (3, 'NOT-A-HASH');")
        with self.assertRaisesRegex(checks.CheckFailed, "portal_learners: 1 learner_key_hash"):
            checks.hash_shape(self.logs, self.pl)

    def test_uppercase_hash_fails(self):
        duck.run(self.logs, f"INSERT INTO events (source_month, learner_key_hash, extras) VALUES ('2025/01', '{'A' * 64}', '{{}}');")
        with self.assertRaisesRegex(checks.CheckFailed, "events: 1 learner_key_hash"):
            checks.hash_shape(self.logs, self.pl)

    def test_key_planted_in_a_text_column_fails(self):
        duck.run(self.logs, f"INSERT INTO events (source_month, learner_key_hash, extras) VALUES ('2025/01', NULL, "
                            f"'{{\"url\": \"https://x.org/d/{FIXTURE_KEY.upper()}\"}}');")
        with self.assertRaisesRegex(checks.CheckFailed, "events 2025/01: 1 values contain a raw learner key"):
            checks.leaks([self.logs, self.pl], self.scratch)

    def test_key_in_a_later_month_fails_naming_it(self):
        duck.run(self.logs, f"INSERT INTO events (source_month, learner_key_hash, extras) VALUES ('2025/02', NULL, 'https://x.org/d/{FIXTURE_KEY}');")
        with self.assertRaisesRegex(checks.CheckFailed, "events 2025/02: 1 values"):
            checks.leaks([self.logs, self.pl], self.scratch)

    def test_keys_in_two_columns_of_one_row_both_count(self):
        duck.run(self.logs, f"INSERT INTO events (source_month, learner_key_hash, extras) VALUES ('2025/01', '{FIXTURE_KEY}', 'https://x.org/d/{FIXTURE_KEY}');")
        with self.assertRaisesRegex(checks.CheckFailed, "events 2025/01: 2 values"):
            checks.leaks([self.logs, self.pl], self.scratch)

    def test_each_month_of_events_is_logged(self):
        lines = []
        checks.leaks([self.logs, self.pl], self.scratch, lambda step, msg: lines.append((step, msg.split(",")[0])))
        self.assertEqual(lines, [("check:leaks", "events 2025/01 clean"), ("check:leaks", "events 2025/02 clean")])

    def test_key_planted_in_a_list_element_fails(self):
        duck.run(self.pl, f"INSERT INTO lara_managed_interactives VALUES (2, ['https://a.org', 'https://b.org/{FIXTURE_KEY}']);")
        with self.assertRaisesRegex(checks.CheckFailed, "lara_managed_interactives: 1 values"):
            checks.leaks([self.logs, self.pl], self.scratch)

    def test_keys_differing_only_in_case_pass_the_count_and_are_still_found(self):
        duck.run(self.pl, f"INSERT INTO portal_learners VALUES (3, '{'b' * 64}');")
        duck.run(self.scratch, f"INSERT INTO raw_keys VALUES ('{FIXTURE_KEY.upper()}', '{'b' * 64}');")
        checks.leaks([self.logs, self.pl], self.scratch)
        duck.run(self.scratch, f"DELETE FROM raw_keys WHERE k = '{FIXTURE_KEY}';")
        duck.run(self.pl, f"DELETE FROM portal_learners WHERE learner_key_hash = '{HASH}';")
        duck.run(self.logs, f"INSERT INTO events (source_month, learner_key_hash, extras) VALUES ('2025/01', NULL, 'https://x.org/d/{FIXTURE_KEY}');")
        with self.assertRaisesRegex(checks.CheckFailed, "events 2025/01: 1 values"):
            checks.leaks([self.logs, self.pl], self.scratch)

    def test_empty_raw_keys_fails(self):
        duck.run(self.scratch, "DELETE FROM raw_keys;")
        with self.assertRaisesRegex(checks.CheckFailed, "raw_keys holds 0 keys"):
            checks.leaks([self.logs, self.pl], self.scratch)

    def test_raw_keys_of_the_right_size_but_the_wrong_keys_fail(self):
        duck.run(self.scratch, f"UPDATE raw_keys SET h = '{'c' * 64}';")
        with self.assertRaisesRegex(checks.CheckFailed, "1 not hashed in portal_learners, and portal_learners has 1"):
            checks.leaks([self.logs, self.pl], self.scratch)

    def test_other_uuids_pass(self):
        duck.run(self.logs, "INSERT INTO events (source_month, learner_key_hash, extras) VALUES ('2025/01', NULL, 'session 11111111-2222-4333-8444-555555555555');")
        checks.leaks([self.logs, self.pl], self.scratch)


if __name__ == "__main__":
    unittest.main()
