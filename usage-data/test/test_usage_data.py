import datetime
import functools
import io
import os
import subprocess
import unittest
from contextlib import redirect_stdout
from unittest import mock

from helpers import READER_PASSWORD, TEST_HMAC_KEY, TempDir, mysql_conns
from test_logs import MONTHS, local_lister, local_syncer
from test_package import Recorder

import usage_data
from fixtures import make_parquet
from lib import checks, duck, logs, package

class FullRunTest(unittest.TestCase):
    """MODE=full end to end on the fixtures, with S3 replaced by local files and a recorder."""

    def setUp(self):
        mysql_conns()
        self.tmp = TempDir()
        self.d = self.tmp.__enter__()
        make_parquet.write(os.path.join(self.d, "s3"))
        self.s3 = Recorder()
        env = {"MODE": "full", "LAST_MONTH": "2025-02", "HMAC_KEY": TEST_HMAC_KEY, "ACCESS_CONTACT": "Test Contact",
               "PORTAL_DB_HOST": os.environ["MYSQL_TEST_HOST"], "LARA_DB_HOST": os.environ["MYSQL_TEST_HOST"],
               "PORTAL_DB_USER": "reader", "LARA_DB_USER": "reader",
               "PORTAL_DB_PASSWORD": READER_PASSWORD, "LARA_DB_PASSWORD": READER_PASSWORD}
        load = functools.partial(logs.load_window, lister=local_lister(os.path.join(self.d, "s3")),
                                 syncer=local_syncer(os.path.join(self.d, "s3")))
        self.patches = [
            mock.patch.dict(os.environ, env),
            mock.patch.object(usage_data, "WORK_DIR", os.path.join(self.d, "work")),
            mock.patch.object(usage_data, "DB_PORT", int(os.environ.get("MYSQL_TEST_PORT", "3306"))),
            mock.patch.object(logs, "window", lambda last, months=24: MONTHS),
            mock.patch.object(logs, "load_window", load),
            mock.patch.object(package, "S3", lambda: self.s3),
            mock.patch.object(duck, "session_settings", ""),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.tmp.__exit__(None, None, None)

    def main(self):
        out = io.StringIO()
        with redirect_stdout(out):
            code = usage_data.main()
        return code, out.getvalue()

    def test_publishes_the_five_files(self):
        code, out = self.main()
        self.assertEqual(code, 0, out)
        self.assertEqual([c[1] for c in self.s3.calls],
                         [f"s3://cc-alldata/usage-data/{f}" for f in package.UPLOAD_ORDER])
        self.assertIn("[check:sessions] passed", out)
        self.assertIn(f"SET temp_directory = '{os.path.join(self.d, 'work', 'duckdb-tmp')}'", duck.session_settings)
        self.assertNotIn("HMAC_KEY", os.environ)
        self.assertNotIn(TEST_HMAC_KEY, out)
        self.assertNotIn(READER_PASSWORD, out)

    def test_no_child_process_inherits_a_database_password(self):
        envs = []

        def recording(real):
            def launch(*args, **kw):
                envs.append(kw.get("env") or dict(os.environ))
                return real(*args, **kw)
            return launch
        with mock.patch.object(subprocess, "run", recording(subprocess.run)), \
                mock.patch.object(subprocess, "Popen", recording(subprocess.Popen)):
            code, out = self.main()
        self.assertEqual(code, 0, out)
        self.assertGreater(len(envs), 10)
        self.assertEqual([e for e in envs if READER_PASSWORD in e.values()], [])

    def test_dry_run_uploads_nothing(self):
        os.environ["DRY_RUN"] = "1"
        code, out = self.main()
        self.assertEqual(code, 0, out)
        self.assertEqual(self.s3.calls, [])
        self.assertIn("[dry-run]", out)

    def test_failed_check_uploads_nothing_and_exits_1(self):
        def fail(*a, **kw):
            raise checks.CheckFailed("sessions: 1 (application, session) pairs differ from the events they count")
        with mock.patch.object(checks, "sessions", fail):
            code, out = self.main()
        self.assertEqual(code, 1)
        self.assertIn("[failed] check:sessions: CheckFailed: sessions: 1 (application, session) pairs differ", out)
        self.assertEqual(self.s3.calls, [])

    def test_a_rerun_after_a_dry_run_starts_clean(self):
        os.environ["DRY_RUN"] = "1"
        self.assertEqual(self.main()[0], 0)
        del os.environ["DRY_RUN"]
        os.environ.update({"HMAC_KEY": TEST_HMAC_KEY, "PORTAL_DB_PASSWORD": READER_PASSWORD,
                           "LARA_DB_PASSWORD": READER_PASSWORD})
        code, out = self.main()
        self.assertEqual(code, 0, out)
        self.assertEqual(len(self.s3.calls), len(package.UPLOAD_ORDER))


class SmokeDbTest(unittest.TestCase):
    def test_counts_each_smoke_table_over_tls(self):
        conns = mysql_conns()
        with TempDir() as d, mock.patch.object(usage_data, "WORK_DIR", d), redirect_stdout(io.StringIO()):
            for name, conn in conns.items():
                result = usage_data.smoke_db(conn, usage_data.SMOKE_TABLES[name])
                self.assertGreater(result["rows"], 0)
                self.assertTrue(result["cipher"])
            self.assertEqual(os.listdir(d), [])


class SmokeCleanupTest(unittest.TestCase):
    def test_a_failed_read_leaves_no_parquet(self):
        listing = '{"Contents": [{"Key": "processed_logs_with_id/2025/02/01/00/a.parquet", "Size": 1}]}'

        def run(args, step):
            if args[:2] == ["aws", "s3api"]:
                return listing
            if args[:2] == ["aws", "s3"]:
                open(args[-1], "w").close()
                return ""
            raise usage_data.StepFailed(f"{step}: duckdb exited 1")

        with TempDir() as d, mock.patch.object(usage_data, "WORK_DIR", d), mock.patch.object(usage_data, "run", run), \
                redirect_stdout(io.StringIO()):
            with self.assertRaises(usage_data.StepFailed):
                usage_data.smoke_logs(datetime.date(2025, 2, 1))
            self.assertEqual(os.listdir(d), [])

    def test_smoke_names_never_name_a_published_file(self):
        for name in package.UPLOAD_ORDER:
            with self.subTest(name=name), mock.patch.object(usage_data, "SMOKE_PROBE_NAME", name), \
                    mock.patch.object(usage_data, "SMOKE_RESULT_NAME", "smoke.json"), \
                    mock.patch.object(usage_data, "run", mock.Mock(side_effect=AssertionError("ran"))):
                with self.assertRaisesRegex(usage_data.StepFailed, "must not name a published file"):
                    usage_data.smoke_output({})


class SetupTest(unittest.TestCase):
    def test_missing_environment_exits_1_before_any_step(self):
        with mock.patch.dict(os.environ, {"MODE": "full"}, clear=True), TempDir() as d, \
                mock.patch.object(usage_data, "WORK_DIR", d), mock.patch.object(duck, "session_settings", ""):
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(usage_data.main(), 1)
        self.assertIn("[failed] setup: StepFailed: missing environment variables: HMAC_KEY", out.getvalue())


if __name__ == "__main__":
    unittest.main()
