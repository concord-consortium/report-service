import datetime
import json
import os
import re
import shutil
import tarfile
import unittest
from unittest import mock

from helpers import TEST_HMAC_KEY, TempDir, mysql_conns, quiet_log
from test_logs import MONTHS, local_lister, local_syncer

from fixtures import make_parquet
from lib import checks, duck, gen_sql, logs, package, portal_lara

SQL_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "sql")


def build_fixture_dbs(d):
    """Real logs-24mo.duckdb and portal-lara.duckdb from the fixtures; returns (logs_db, pl_db, export counts)."""
    make_parquet.write(os.path.join(d, "s3"))
    logs_db = os.path.join(d, package.LOGS_FILE)
    pl_db = os.path.join(d, package.PORTAL_LARA_FILE)
    logs.load_window(logs_db, MONTHS, "s3://unused/prefix", os.path.join(d, "work"), TEST_HMAC_KEY, quiet_log,
                     lister=local_lister(os.path.join(d, "s3")), syncer=local_syncer(os.path.join(d, "s3")))
    counts = portal_lara.build(mysql_conns(), pl_db, os.path.join(d, "scratch.duckdb"), os.path.join(d, "work"),
                               TEST_HMAC_KEY, quiet_log)
    return logs_db, pl_db, counts


def fixture_manifest(logs_db, pl_db, counts):
    return package.build_manifest("usage-data-2025-03-01", MONTHS, "2025-03-01T06:00:00Z", "0.0.1-test",
                                  package.duckdb_version(), logs_db, pl_db, counts)


class Recorder:
    def __init__(self, keys, fail_on=None):
        self.calls, self._keys, self.fail_on = [], keys, fail_on

    def cp(self, local, uri, content_type=None):
        if self.fail_on and uri.endswith(self.fail_on):
            raise RuntimeError(f"upload of {uri} failed")
        self.calls.append(("cp", uri))

    def keys(self, prefix_uri):
        self.calls.append(("list", prefix_uri))
        return self._keys

    def rm(self, uri):
        self.calls.append(("rm", uri))


class PackageTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = TempDir()
        cls.d = cls.tmp.__enter__()
        logs_db, pl_db, counts = build_fixture_dbs(cls.d)
        cls.allowlist = gen_sql.load_allowlist()
        cls.manifest = fixture_manifest(logs_db, pl_db, counts)
        cls.archive, cls.outside = package.build(cls.d, logs_db, pl_db, cls.manifest, cls.allowlist,
                                                 "Test Contact", quiet_log)
        with tarfile.open(cls.archive) as tf:
            cls.members = {m.name: m for m in tf.getmembers()}
            cls.inside = {n: tf.extractfile(m).read().decode() for n, m in cls.members.items()
                          if n.endswith((".md", ".json"))}

    @classmethod
    def tearDownClass(cls):
        cls.tmp.__exit__(None, None, None)

    def test_archive_holds_exactly_the_five_files_in_one_folder(self):
        self.assertEqual(sorted(n for n, m in self.members.items() if m.isfile()),
                         sorted(f"usage-data-2025-03-01/{f}" for f in package.ARCHIVE_FILES))

    def test_rendered_docs_have_no_placeholder_and_show_the_counts(self):
        readme = self.inside["usage-data-2025-03-01/README.md"]
        guide = self.inside["usage-data-2025-03-01/DATA-GUIDE.md"]
        for text in (readme, guide, self.outside):
            self.assertNotRegex(text, r"\$\{?\w")
        events = self.manifest["tables"][package.LOGS_FILE]["events"]
        self.assertGreater(events, 0)
        self.assertIn(f"{events:,} logged events", readme)
        self.assertIn("| 2025/01 | 3 | 2 |", guide)
        self.assertIn(f"| `portal_learners` | {self.manifest['tables'][package.PORTAL_LARA_FILE]['portal_learners']:,} |",
                      guide)
        self.assertIn(package.gb(self.manifest["files"][package.LOGS_FILE]["bytes"]), readme)
        self.assertIn("January 2025 to February 2025", readme)
        self.assertIn("jx(parameters, '$.name')", guide)

    def test_only_the_outside_readme_names_the_archive_hash(self):
        info = package.file_info(self.archive)
        self.assertIn(info["sha256"], self.outside)
        self.assertIn("usage-data-2025-03-01.tar.gz", self.outside)
        self.assertNotIn(info["sha256"], self.inside["usage-data-2025-03-01/README.md"])
        self.assertNotIn("This month's archive", self.inside["usage-data-2025-03-01/README.md"])

    def test_manifest_records_every_file_but_itself(self):
        m = json.loads(self.inside["usage-data-2025-03-01/manifest.json"])
        self.assertEqual(sorted(m["files"]), sorted(f for f in package.ARCHIVE_FILES if f != "manifest.json"))
        self.assertEqual(m["log_months"]["2025/01"], {"rows": 3, "files": 2, "parquet_rows": 3})
        self.assertEqual(m["source_counts"]["portal_learners"], 2)
        self.assertEqual(m["tables"][package.PORTAL_LARA_FILE]["docs"], 3)

    def test_docs_table_holds_the_inside_files(self):
        with TempDir() as d:
            with tarfile.open(self.archive) as tf:
                tf.extract("usage-data-2025-03-01/portal-lara.duckdb", d)
            pl = os.path.join(d, "usage-data-2025-03-01", package.PORTAL_LARA_FILE)
            docs = dict(duck.run(pl, "SELECT name, content FROM docs;", readonly=True))
        self.assertEqual(sorted(docs), ["DATA-GUIDE.md", "README.md", "manifest.json"])
        self.assertEqual(docs["README.md"].rstrip("\n"), self.inside["usage-data-2025-03-01/README.md"].rstrip("\n"))
        embedded = json.loads(docs["manifest.json"])
        self.assertNotIn(package.PORTAL_LARA_FILE, embedded["files"])
        self.assertIn("portal_learners", embedded["tables"][package.PORTAL_LARA_FILE])

    def test_guide_documents_every_events_column(self):
        with open(os.path.join(SQL_DIR, "schema.sql")) as fh:
            schema = fh.read()
        body = re.search(r"CREATE TABLE IF NOT EXISTS events \((.*?)\);", schema, re.S).group(1)
        columns = [c.split()[0].strip('"') for c in body.replace("\n", " ").split(",")]
        guide = self.inside["usage-data-2025-03-01/DATA-GUIDE.md"]
        table = guide.split("**`events`**")[1].split("**`load_log`**")[0]
        self.assertEqual(re.findall(r"^\| `(\w+)` \|", table, re.M), columns)


class VerifyTest(unittest.TestCase):
    """Each check verify makes, against an archive built from small stand-in files."""

    def setUp(self):
        self.tmp = TempDir()
        self.d = self.tmp.__enter__()
        self.allowlist = {"t": {"db": "portal", "source": "t", "columns": [{"name": "id", "type": "BIGINT"}]}}
        folder = os.path.join(self.d, "out", "usage-data-2025-03-01")
        os.makedirs(folder)
        duck.run(os.path.join(folder, package.LOGS_FILE), "CREATE TABLE events (a INT); INSERT INTO events VALUES (1);")
        duck.run(os.path.join(folder, package.PORTAL_LARA_FILE),
                 "CREATE TABLE t (id BIGINT); CREATE TABLE docs (name VARCHAR, content VARCHAR);")
        for name in ("README.md", "DATA-GUIDE.md"):
            with open(os.path.join(folder, name), "w") as fh:
                fh.write(name)
        self.manifest = {"archive": "usage-data-2025-03-01",
                         "files": {f: package.file_info(os.path.join(folder, f))
                                   for f in package.ARCHIVE_FILES if f != "manifest.json"}}
        self.folder = folder
        self.queries = "ATTACH 'portal-lara.duckdb' AS portal_lara (READ_ONLY);\nSELECT count(*) FROM events;\n"

    def tearDown(self):
        self.tmp.__exit__(None, None, None)

    def pack_and_verify(self, queries=None):
        with open(os.path.join(self.folder, "manifest.json"), "w") as fh:
            json.dump(self.manifest, fh)
        archive = os.path.join(self.d, "a.tar.gz")
        shutil.make_archive(archive[:-len(".tar.gz")], "gztar", os.path.join(self.d, "out"), "usage-data-2025-03-01")
        real_read = package.read_doc
        with mock.patch.object(package, "read_doc",
                               lambda n: (queries or self.queries) if n == "sample-queries.sql" else real_read(n)):
            package.verify(archive, self.manifest, self.allowlist, os.path.join(self.d, "verify"), quiet_log)

    def test_good_archive_verifies(self):
        self.pack_and_verify()
        self.assertFalse(os.path.exists(os.path.join(self.d, "verify")))

    def test_tampered_file_fails_the_sha256(self):
        with open(os.path.join(self.folder, "DATA-GUIDE.md"), "w") as fh:
            fh.write("DATA-GUIDF.md")
        with self.assertRaisesRegex(package.PackageError, "DATA-GUIDE.md: unpacked size and sha256"):
            self.pack_and_verify()

    def test_extra_file_fails(self):
        with open(os.path.join(self.folder, "notes.txt"), "w") as fh:
            fh.write("x")
        with self.assertRaisesRegex(package.PackageError, "does not unpack to exactly"):
            self.pack_and_verify()

    def test_sample_query_on_a_missing_table_fails(self):
        with self.assertRaisesRegex(package.PackageError, "sample query failed"):
            self.pack_and_verify(self.queries + "SELECT * FROM no_such_table;\n")

    def test_extra_table_in_portal_lara_fails(self):
        duck.run(os.path.join(self.folder, package.PORTAL_LARA_FILE), "CREATE TABLE extra (x INT);")
        self.manifest["files"][package.PORTAL_LARA_FILE] = package.file_info(
            os.path.join(self.folder, package.PORTAL_LARA_FILE))
        with self.assertRaisesRegex(checks.CheckFailed, r"extra \[\('extra', 'x'\)\]"):
            self.pack_and_verify()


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
    LISTING = ["usage-data/usage-data-2025-02-01.tar.gz", "usage-data/usage-data-2025-01-01.tar.gz",
               "usage-data/usage-data-2025-03-01.tar.gz", "usage-data/README.md", "usage-data/smoke-test.json",
               "usage-data/usage-data-2025-01-01.tar.gz.bak"]

    def publish(self, s3):
        with TempDir() as d:
            archive = os.path.join(d, "usage-data-2025-03-01.tar.gz")
            open(archive, "w").close()
            return package.publish(archive, "readme", "s3://cc-alldata/usage-data", d, quiet_log, s3=s3)

    def test_uploads_then_deletes_only_older_archives(self):
        s3 = Recorder(self.LISTING)
        deleted = self.publish(s3)
        self.assertEqual(s3.calls, [
            ("cp", "s3://cc-alldata/usage-data/usage-data-2025-03-01.tar.gz"),
            ("cp", "s3://cc-alldata/usage-data/README.md"),
            ("list", "s3://cc-alldata/usage-data"),
            ("rm", "s3://cc-alldata/usage-data/usage-data-2025-02-01.tar.gz"),
            ("rm", "s3://cc-alldata/usage-data/usage-data-2025-01-01.tar.gz"),
        ])
        self.assertEqual(deleted, ["usage-data/usage-data-2025-02-01.tar.gz", "usage-data/usage-data-2025-01-01.tar.gz"])

    def test_failed_readme_upload_deletes_nothing(self):
        s3 = Recorder(self.LISTING, fail_on="README.md")
        with self.assertRaises(RuntimeError):
            self.publish(s3)
        self.assertEqual(s3.calls, [("cp", "s3://cc-alldata/usage-data/usage-data-2025-03-01.tar.gz")])


class ArchiveNameTest(unittest.TestCase):
    def test_named_by_run_date(self):
        self.assertEqual(package.archive_name(datetime.date(2027, 1, 1)), "usage-data-2027-01-01")


if __name__ == "__main__":
    unittest.main()
