import datetime
import json
import os
import re
import subprocess
import unittest
from unittest import mock

from helpers import TEST_HMAC_KEY, TempDir, mysql_conns, quiet_log, StorageAssertions
from test_logs import MONTHS, local_lister, local_syncer

from fixtures import make_parquet
from lib import checks, duck, gen_sql, logs, package, portal_lara, sessions

SQL_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "sql")
BUILT_AT = datetime.datetime(2025, 3, 1, 6, 0, 5)


def build_fixture_dbs(d):
    """Real logs-24mo.duckdb and portal-lara.duckdb from the fixtures; returns (logs_db, pl_db, export counts)."""
    make_parquet.write(os.path.join(d, "s3"))
    logs_db = os.path.join(d, package.LOGS_FILE)
    pl_db = os.path.join(d, package.PORTAL_LARA_FILE)
    logs.load_window(logs_db, MONTHS, "s3://unused/prefix", os.path.join(d, "work"), TEST_HMAC_KEY, quiet_log,
                     lister=local_lister(os.path.join(d, "s3")), syncer=local_syncer(os.path.join(d, "s3")))
    sessions.build(logs_db, os.path.join(d, "work"), quiet_log)
    counts = portal_lara.build(mysql_conns(), pl_db, os.path.join(d, "scratch.duckdb"), os.path.join(d, "work"),
                               TEST_HMAC_KEY, quiet_log)
    return logs_db, pl_db, counts


class Recorder:
    def __init__(self, fail=None):
        """fail: {file name: number of times its upload fails before succeeding}."""
        self.calls, self.fail = [], dict(fail or {})

    def put(self, local, uri, content_type=None):
        name = os.path.basename(uri)
        if self.fail.get(name):
            self.fail[name] -= 1
            self.calls.append(("failed", name))
            raise subprocess.CalledProcessError(1, ["aws"], stderr="connection reset")
        self.calls.append(("put", uri, content_type))


class PackageTest(StorageAssertions, unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = TempDir()
        cls.d = cls.tmp.__enter__()
        logs_db, pl_db, counts = build_fixture_dbs(cls.d)
        cls.allowlist = gen_sql.load_allowlist()
        cls.manifest = package.build_manifest(BUILT_AT, MONTHS, "0.0.1-test", package.duckdb_version(),
                                              logs_db, pl_db, counts)
        cls.out = package.build(cls.d, logs_db, pl_db, cls.manifest, cls.allowlist, "Test Contact", "s3://test-bucket/usage-data",
                                quiet_log)
        cls.text = {}
        for name in ("README.md", "DATA-GUIDE.md", "manifest.json"):
            with open(os.path.join(cls.out, name)) as fh:
                cls.text[name] = fh.read()

    @classmethod
    def tearDownClass(cls):
        cls.tmp.__exit__(None, None, None)

    def path(self, name):
        return os.path.join(self.out, name)

    def test_output_holds_exactly_the_five_files(self):
        self.assertEqual(sorted(os.listdir(self.out)), sorted(package.UPLOAD_ORDER))
        self.assertFalse(os.path.exists(os.path.join(self.d, "verify")))

    def test_both_files_carry_the_same_snapshot_info(self):
        rows = [duck.run(self.path(f), "SELECT * FROM snapshot_info;", readonly=True)
                for f in (package.LOGS_FILE, package.PORTAL_LARA_FILE)]
        self.assertEqual(rows[0], [["2025-03-01", "2025-03-01 06:00:05", "2025/01", "2025/02", "2", "0.0.1-test",
                                    package.duckdb_version()]])
        self.assertEqual(rows[0], rows[1])

    def test_files_stay_in_the_zstd_format_after_packaging(self):
        for f in (package.LOGS_FILE, package.PORTAL_LARA_FILE):
            self.assert_zstd_format(self.path(f))

    def test_rendered_docs_have_no_placeholder_and_show_the_counts(self):
        readme, guide = self.text["README.md"], self.text["DATA-GUIDE.md"]
        for text in (readme, guide):
            self.assertNotIn("${", text)
        events = self.manifest["tables"][package.LOGS_FILE]["events"]
        self.assertGreater(events, 0)
        self.assertIn(f"{events:,} logged events", readme)
        self.assertIn("| 2025/01 | 3 | 2 |", guide)
        self.assertIn(f"| `portal_learners` | {self.manifest['tables'][package.PORTAL_LARA_FILE]['portal_learners']:,} |",
                      guide)
        self.assertIn("snapshot of 2025-03-01", readme)
        self.assertIn("January 2025 to February 2025", readme)
        self.assertIn("jx(parameters, '$.name')", guide)
        self.assertIn(f"for f in {' '.join(package.UPLOAD_ORDER)}; do", readme)
        self.assertIn("aws s3 cp s3://test-bucket/usage-data/$f .", readme)
        self.assertIn("enter `test-bucket/usage-data/`", readme)

    def test_readme_names_both_files_checksums(self):
        for f in (package.LOGS_FILE, package.PORTAL_LARA_FILE):
            info = package.file_info(self.path(f))
            self.assertEqual(info, self.manifest["files"][f])
            self.assertIn(f"| `{f}` | {package.gb(info['bytes'])} | `{info['sha256']}` |", self.text["README.md"])

    def test_readme_gives_the_oldest_duckdb_that_reads_the_storage_format(self):
        self.assertIn("The files need DuckDB 1.5.0 or later.", self.text["README.md"])

    def test_manifest_records_every_file_but_itself(self):
        m = json.loads(self.text["manifest.json"])
        self.assertEqual(m, self.manifest)
        self.assertEqual(sorted(m["files"]), sorted(f for f in package.UPLOAD_ORDER if f != "manifest.json"))
        for name in ("README.md", "DATA-GUIDE.md"):
            self.assertEqual(m["files"][name], package.file_info(self.path(name)))
        self.assertEqual(m["log_months"]["2025/01"], {"rows": 3, "files": 2, "parquet_rows": 3})
        self.assertEqual(m["source_counts"]["portal_learners"], 2)
        self.assertEqual(m["tables"][package.PORTAL_LARA_FILE]["docs"], 3)
        self.assertEqual(m["tables"][package.LOGS_FILE]["snapshot_info"], 1)

    def test_docs_table_holds_the_readme_without_checksums_and_the_guide(self):
        docs = dict(duck.run(self.path(package.PORTAL_LARA_FILE), "SELECT name, content FROM docs;", readonly=True))
        self.assertEqual(sorted(docs), ["DATA-GUIDE.md", "README.md", "manifest.json"])
        self.assertEqual(docs["DATA-GUIDE.md"].rstrip("\n"), self.text["DATA-GUIDE.md"].rstrip("\n"))
        self.assertNotIn("| File | Size | sha256 |", docs["README.md"])
        self.assertIn("| File | Size | sha256 |", self.text["README.md"])
        without = self.text["README.md"].replace(self.text["README.md"].split("| File | Size | sha256 |")[1]
                                                 .split("\n\n")[0], "").replace("| File | Size | sha256 |\n\n", "")
        self.assertEqual(docs["README.md"].rstrip("\n"), without.rstrip("\n"))
        embedded = json.loads(docs["manifest.json"])
        self.assertNotIn(package.PORTAL_LARA_FILE, embedded["files"])

    def test_guide_documents_every_events_column(self):
        with open(os.path.join(SQL_DIR, "schema.sql")) as fh:
            schema = fh.read()
        body = re.search(r"CREATE TABLE IF NOT EXISTS events \((.*?)\);", schema, re.S).group(1)
        columns = [c.split()[0].strip('"') for c in body.replace("\n", " ").split(",")]
        table = self.text["DATA-GUIDE.md"].split("**`events`**")[1].split("**`snapshot_info`**")[0]
        self.assertEqual(re.findall(r"^\| `(\w+)` \|", table, re.M), columns)

    def test_guide_documents_every_sessions_column(self):
        columns = [r[0] for r in duck.run(self.path(package.LOGS_FILE),
                                          "SELECT column_name FROM duckdb_columns() WHERE table_name = 'sessions' "
                                          "ORDER BY column_index;", readonly=True)]
        self.assertGreater(len(columns), 10)
        table = self.text["DATA-GUIDE.md"].split("**`sessions`**")[1].split("### `portal-lara.duckdb`")[0]
        self.assertEqual(re.findall(r"^\| `(\w+)` \|", table, re.M), columns)


class VerifyTest(unittest.TestCase):
    """Each check verify makes, against small stand-in files."""

    def setUp(self):
        self.tmp = TempDir()
        self.d = self.tmp.__enter__()
        self.out = os.path.join(self.d, "out")
        os.makedirs(self.out)
        self.allowlist = {"t": {"db": "portal", "source": "t", "columns": [{"name": "id", "type": "BIGINT"}]}}
        self.manifest = {"snapshot_date": "2025-03-01", "built_at": "2025-03-01T06:00:05Z", "image_tag": "t",
                         "duckdb_version": "2.0.1",
                         "window": {"first_month": "2025/01", "last_month": "2025/02", "months": ["2025/01", "2025/02"]}}
        logs_db, pl_db = os.path.join(self.out, package.LOGS_FILE), os.path.join(self.out, package.PORTAL_LARA_FILE)
        duck.run(logs_db, "CREATE TABLE events (a INT); INSERT INTO events VALUES (1);")
        duck.run(pl_db, "CREATE TABLE t (id BIGINT); CREATE TABLE docs (name VARCHAR, content VARCHAR);")
        for db in (logs_db, pl_db):
            package.add_snapshot_info(db, self.manifest)
        for name in ("README.md", "DATA-GUIDE.md", "manifest.json"):
            with open(os.path.join(self.out, name), "w") as fh:
                fh.write(name)
        self.queries = ("-- section: Start here\n-- name: Open\n-- note: n\n"
                        "ATTACH 'portal-lara.duckdb' AS portal_lara (READ_ONLY);\nATTACH 'scratch.duckdb' AS scratch (READ_WRITE);\n"
                        "CREATE OR REPLACE TEMP MACRO one() AS 1;\n"
                        "-- section: Questions\n-- name: Count\n-- note: n\n"
                        "CREATE TABLE scratch.x AS SELECT count(*) * one() FROM events JOIN portal_lara.t ON true;\n")

    def tearDown(self):
        self.tmp.__exit__(None, None, None)

    def verify(self, queries=None):
        real_read = package.read_doc
        with mock.patch.object(package, "read_doc",
                               lambda n: (queries or self.queries) if n == "sample-queries.sql" else real_read(n)):
            package.verify(self.out, self.manifest, self.allowlist, os.path.join(self.d, "verify"), quiet_log)

    def test_good_files_verify_and_leave_nothing_behind(self):
        self.verify()
        self.assertEqual(sorted(os.listdir(self.out)), sorted(package.UPLOAD_ORDER))
        self.assertFalse(os.path.exists(os.path.join(self.d, "verify")))

    def test_extra_file_fails(self):
        with open(os.path.join(self.out, "notes.txt"), "w") as fh:
            fh.write("x")
        with self.assertRaisesRegex(package.PackageError, "not exactly"):
            self.verify()

    def test_differing_snapshot_info_fails(self):
        duck.run(os.path.join(self.out, package.LOGS_FILE), "UPDATE snapshot_info SET snapshot_date = DATE '2025-02-01';")
        with self.assertRaisesRegex(package.PackageError, "snapshot_info differs"):
            self.verify()

    def test_snapshot_date_other_than_the_manifest_fails(self):
        self.manifest["snapshot_date"] = "2025-04-01"
        with self.assertRaisesRegex(package.PackageError, "snapshot_info differs"):
            self.verify()

    def test_sample_query_on_a_missing_table_fails_naming_it(self):
        with self.assertRaisesRegex(package.PackageError, "sample query 'Broken' failed"):
            self.verify(self.queries + "-- name: Broken\n-- note: n\nSELECT * FROM no_such_table;\n")

    def test_each_block_runs_in_its_own_session_after_the_first_section(self):
        leaking = "-- name: Defines\n-- note: n\nCREATE TEMP MACRO only_here() AS 2;\n-- name: Uses\n-- note: n\nSELECT only_here();\n"
        with self.assertRaisesRegex(package.PackageError, "sample query 'Uses' failed"):
            self.verify(self.queries + leaking)
        lines = []
        real_read = package.read_doc
        with mock.patch.object(package, "read_doc", lambda n: self.queries if n == "sample-queries.sql" else real_read(n)):
            package.verify(self.out, self.manifest, self.allowlist, os.path.join(self.d, "verify"),
                           lambda step, msg: lines.append(msg.split(":")[0]))
        self.assertEqual(lines[:2], ["Start here", "Count"])

    def test_extra_table_in_portal_lara_fails(self):
        duck.run(os.path.join(self.out, package.PORTAL_LARA_FILE), "CREATE TABLE extra (x INT);")
        with self.assertRaisesRegex(checks.CheckFailed, r"extra \[\('extra', 'x'\)\]"):
            self.verify()


class GuideBlocksTest(unittest.TestCase):
    """Runs blocks of the real sample-queries.sql on small hand-made tables."""

    def setUp(self):
        self.tmp = TempDir()
        self.d = self.tmp.__enter__()
        self.blocks = {b["name"]: b["sql"] for b in package.parse_sample_queries(package.read_doc("sample-queries.sql"))}
        self.logs_db = os.path.join(self.d, package.LOGS_FILE)
        self.pl_db = os.path.join(self.d, package.PORTAL_LARA_FILE)
        self.manifest = {"snapshot_date": "2025-03-01", "built_at": "2025-03-01T06:00:05Z",
                         "window": {"first_month": "2025/01", "last_month": "2025/02", "months": ["2025/01", "2025/02"]},
                         "image_tag": "t", "duckdb_version": "2.0.1"}
        for db in (self.logs_db, self.pl_db):
            duck.create(db)
            package.add_snapshot_info(db, self.manifest)

    def tearDown(self):
        self.tmp.__exit__(None, None, None)

    def open_both(self):
        duck.run(self.logs_db, self.blocks["Open both files"], readonly=True, cwd=self.d)

    def test_opening_block_accepts_matching_snapshots(self):
        self.open_both()

    def test_opening_block_stops_on_snapshots_from_the_same_day(self):
        duck.run(self.pl_db, "UPDATE snapshot_info SET built_at = built_at + INTERVAL 1 HOUR;")
        with self.assertRaisesRegex(duck.DuckError, "different snapshots"):
            self.open_both()

    def test_runs_credit_no_external_activity_to_another_runnable_type(self):
        duck.run(self.pl_db, "CREATE TABLE portal_runs AS SELECT 1 AS id, 1 AS learner_id, TIMESTAMP '2025-03-04' AS start_time; "
                             "CREATE TABLE portal_learners AS SELECT 1 AS id, 1 AS student_id, 1 AS offering_id; "
                             "CREATE TABLE portal_offerings AS SELECT 1 AS id, 1 AS clazz_id, 7 AS runnable_id, "
                             "'Investigation' AS runnable_type;")
        duck.run(self.logs_db, "CREATE TABLE load_log (source_month VARCHAR);")
        scratch = os.path.join(self.d, "scratch.duckdb")
        duck.create(scratch)
        duck.run(scratch, "CREATE TABLE runnables AS SELECT 7 AS runnable_id, 'CODAP' AS product; "
                          "CREATE TABLE excluded_clazzes (clazz_id INTEGER); CREATE TABLE excluded_students (student_id INTEGER);")
        sql = "\n".join([self.blocks["Open both files"], self.blocks["Helper macros"], self.blocks["Runs"],
                         "SELECT runnable_id, product FROM scratch.runs;"])
        self.assertEqual(duck.run(self.logs_db, sql, readonly=True, cwd=self.d)[-1], ["NULL", "unknown"])

    def test_replay_keeps_a_first_event_from_the_previous_folder(self):
        duck.run(self.logs_db,
                 "CREATE TABLE events (source_month VARCHAR, application VARCHAR, session VARCHAR, \"timestamp\" BIGINT, "
                 "event VARCHAR, event_value VARCHAR, parameters VARCHAR); "
                 "INSERT INTO events VALUES ('2025/01', 'CODAPV3', 's1', epoch_ms(TIMESTAMP '2025-02-01 00:00:30'), "
                 "'first', NULL, NULL), ('2025/02', 'CODAPV3', 's1', epoch_ms(TIMESTAMP '2025-02-01 00:05:00'), "
                 "'second', NULL, NULL); "
                 "CREATE TABLE sessions AS SELECT 'CODAPV3' AS application, 's1' AS session, DATE '2025-02-01' AS month; "
                 "CREATE TABLE load_log AS SELECT unnest(['2025/01', '2025/02']) AS source_month;")
        sql = "\n".join([self.blocks["Helper macros"], self.blocks["Replay one session's events in order"]])
        rows = duck.run(self.logs_db, sql, readonly=True)
        self.assertEqual([r[1] for r in rows], ["first", "second"])

    def test_activity_player_page_ids_resolve_to_their_visible_number(self):
        scratch = os.path.join(self.d, "scratch.duckdb")
        duck.create(scratch)
        duck.run(scratch, "CREATE TABLE pages AS SELECT * FROM (VALUES (10, 5, 1, false, false, 1), (11, 5, 2, true, false, NULL), "
                          "(12, 5, 3, false, true, 2)) t(page_id, activity_id, position, is_hidden, is_completion, visible_n); "
                          "CREATE TABLE end_page AS SELECT 5 AS activity_id, 2 AS end_n; "
                          "CREATE TABLE seq_activities (sequence_id BIGINT, activity_id BIGINT, seq_n BIGINT);")
        url = "https://activity-player.concord.org/?page=page_{}"
        duck.run(self.logs_db,
                 "CREATE TABLE load_log AS SELECT '2025/02' AS source_month; "
                 "CREATE TABLE events (application VARCHAR, session VARCHAR, activity VARCHAR, event VARCHAR, "
                 "parameters VARCHAR, extras VARCHAR, source_month VARCHAR); "
                 "INSERT INTO events SELECT 'Activity Player', s, 'https://authoring.concord.org/api/v1/activities/5.json', "
                 "'page_view', '{}', json_object('url', u), '2025/02' FROM (VALUES "
                 f"('a', '{url.format(12)}'), ('b', '{url.format(11)}'), ('c', '{url.format(99)}'), ('', '{url.format(12)}')"
                 ") t(s, u);")
        sql = "\n".join([self.blocks["Open both files"], self.blocks["Helper macros"],
                         self.blocks["Activity Player pages visited, latest month"],
                         "SELECT session, n, page_id, at_end FROM scratch.ap_resolved ORDER BY session;"])
        rows = duck.run(self.logs_db, sql, cwd=self.d)
        self.assertEqual([r for r in rows if len(r) == 4],
                         [["a", "2", "12", "true"], ["b", "NULL", "NULL", "NULL"], ["c", "NULL", "NULL", "NULL"]])

    def test_last_12_months_stop_at_the_window(self):
        duck.run(self.logs_db,
                 "CREATE TABLE load_log AS SELECT unnest(['2025/01', '2025/02']) AS source_month; "
                 "CREATE TABLE sessions AS SELECT unnest([DATE '2025-01-01', DATE '2025-02-01', DATE '2025-03-01']) AS month, "
                 "'CODAPV3' AS application, false AS portal;")
        sql = "\n".join([self.blocks["Helper macros"], self.blocks["Sessions by application per month, last 12 months"]])
        self.assertEqual([r[0] for r in duck.run(self.logs_db, sql, readonly=True)], ["2025-01-01", "2025-02-01"])


class RenderTest(unittest.TestCase):
    def test_missing_value_fails(self):
        with self.assertRaisesRegex(package.PackageError, "unfilled"):
            package.render("months: ${months}, first: ${first_month}", {"months": 24})

    def test_sample_queries_parse_into_named_blocks(self):
        blocks = package.parse_sample_queries(package.read_doc("sample-queries.sql"))
        names = [b["name"] for b in blocks]
        self.assertEqual(names[:2], ["Open both files", "Helper macros"])
        self.assertEqual(len(names), len(set(names)))
        self.assertGreaterEqual(len([b for b in blocks if b["section"] == "Sample questions"]), 11)
        for b in blocks:
            self.assertTrue(b["note"], b["name"])
            self.assertFalse(b["sql"].startswith("--"), b["name"])

    def test_block_without_sql_fails(self):
        with self.assertRaisesRegex(package.PackageError, "no SQL"):
            package.parse_sample_queries("-- name: Empty\n-- note: nothing\n\n-- name: Next\nSELECT 1;\n")


class PublishTest(unittest.TestCase):
    def publish(self, s3):
        with TempDir() as d:
            for name in package.UPLOAD_ORDER:
                open(os.path.join(d, name), "w").close()
            package.publish(d, "s3://cc-alldata/usage-data", quiet_log, s3=s3)

    def test_uploads_the_five_files_in_order_with_content_types(self):
        s3 = Recorder()
        self.publish(s3)
        self.assertEqual(s3.calls, [
            ("put", "s3://cc-alldata/usage-data/logs-24mo.duckdb", None),
            ("put", "s3://cc-alldata/usage-data/portal-lara.duckdb", None),
            ("put", "s3://cc-alldata/usage-data/manifest.json", "application/json"),
            ("put", "s3://cc-alldata/usage-data/DATA-GUIDE.md", "text/markdown; charset=utf-8"),
            ("put", "s3://cc-alldata/usage-data/README.md", "text/markdown; charset=utf-8"),
        ])

    def test_one_failure_is_retried(self):
        s3 = Recorder(fail={"portal-lara.duckdb": 1})
        self.publish(s3)
        self.assertEqual([c[0] for c in s3.calls], ["put", "failed", "put", "put", "put", "put"])

    def test_second_failure_stops_before_the_later_files(self):
        s3 = Recorder(fail={"portal-lara.duckdb": 2})
        with self.assertRaises(subprocess.CalledProcessError):
            self.publish(s3)
        self.assertEqual(s3.calls, [("put", "s3://cc-alldata/usage-data/logs-24mo.duckdb", None),
                                    ("failed", "portal-lara.duckdb"), ("failed", "portal-lara.duckdb")])


if __name__ == "__main__":
    unittest.main()
