import base64
import hashlib
import hmac
import os
import unittest
from unittest import mock

from helpers import (FIXTURE_KEY, StorageAssertions, FIXTURE_UUID, MUST_NOT_LEAK, TEST_HMAC_KEY, TempDir, mysql_conns, quiet_log)

from lib import checks, duck, gen_sql, keys, mysql_export, portal_lara


def output_values(db_path):
    """Every text value in every table of the file, lists flattened."""
    values = []
    cols = duck.run(db_path, "SELECT table_name, column_name, data_type FROM duckdb_columns() "
                             "WHERE NOT internal AND data_type IN ('VARCHAR', 'VARCHAR[]');", readonly=True)
    for table, column, dtype in cols:
        expr = f'"{column}"' if dtype == "VARCHAR" else f"array_to_string(\"{column}\", chr(31))"
        values += [r[0] for r in duck.run(db_path, f'SELECT {expr} FROM "{table}" WHERE {expr} IS NOT NULL;', readonly=True)]
    return values


class GuardTest(unittest.TestCase):
    def test_refuses_writes_and_locks(self):
        for bad in ["UPDATE x SET a=1", "SELECT 1; DROP TABLE x", "SELECT * FROM t FOR UPDATE",
                    "SELECT * FROM t LOCK IN SHARE MODE", "SELECT 1 /* read write */", "DELETE FROM t",
                    "SELECT id FROM t FOR SHARE", "SELECT a FROM t INTO OUTFILE '/x'", "SELECT a FROM t INTO DUMPFILE '/x'",
                    "SELECT GET_LOCK('x', 10)", "SELECT RELEASE_ALL_LOCKS()", "SELECT SLEEP(5)",
                    "SELECT id FROM t FOR/**/SHARE", "SELECT id FROM t -- x\n", "SELECT id FROM t # x\n"]:
            with self.subTest(bad=bad), self.assertRaises(mysql_export.ExportError):
                mysql_export.guard(bad)

    def test_accepts_every_generated_statement(self):
        allowlist = gen_sql.load_allowlist()
        self.assertEqual(len(allowlist), 46)
        for table, entry in allowlist.items():
            with self.subTest(table=table):
                mysql_export.guard(gen_sql.export_select(entry))

    def test_script_wraps_count_and_rows_in_one_read_only_snapshot(self):
        script = mysql_export.export_script("SELECT `id` AS `id` FROM `t`").splitlines()
        self.assertEqual(script, [
            "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;",
            "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY;",
            "SELECT count(*) AS n FROM (SELECT `id` AS `id` FROM `t`) c;",
            "SELECT `id` AS `id` FROM `t`;",
            "COMMIT;",
        ])

    def test_generated_selects_never_select_star(self):
        for table, entry in gen_sql.load_allowlist().items():
            self.assertNotIn("*", gen_sql.export_select(entry).split(" FROM ")[0], table)


class ClientArgsTest(unittest.TestCase):
    def test_always_verifies_tls(self):
        args = mysql_export.client_args("db.example.org", 3306, "u", "/tmp/x.cnf")
        self.assertIn("--ssl", args)
        self.assertIn("--ssl-verify-server-cert", args)
        self.assertTrue(any(a.startswith("--ssl-ca=") for a in args))
        self.assertFalse(any("password" in a for a in args))

    def test_empty_cipher_raises(self):
        conn = mysql_export.DbConn("portal", "h", 1, "u", "p")

        def fake_run(conn, script, work_dir, stdout):
            stdout.write("Variable_name\tValue\nSsl_cipher\t\n")

        with TempDir() as d, mock.patch.object(mysql_export, "_run", fake_run):
            with self.assertRaises(mysql_export.ExportError):
                mysql_export.check_tls(conn, d)


class BuildTest(StorageAssertions, unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.conns = mysql_conns()
        cls.tmp = TempDir()
        d = cls.tmp.__enter__()
        cls.out = os.path.join(d, "portal-lara.duckdb")
        cls.scratch = os.path.join(d, "scratch.duckdb")
        cls.counts = portal_lara.build(cls.conns, cls.out, cls.scratch, d, TEST_HMAC_KEY, quiet_log)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.__exit__(None, None, None)

    def test_strings_are_stored_with_zstd(self):
        self.assert_zstd_format(self.out)

    def q(self, sql):
        return duck.run(self.out, sql, readonly=True)

    def test_columns_equal_the_allowlist_exactly(self):
        got = {(t, c): ty for t, c, ty in self.q(
            "SELECT table_name, column_name, data_type FROM duckdb_columns() WHERE NOT internal;")}
        self.assertEqual(got, gen_sql.expected_columns(gen_sql.load_allowlist()))

    def test_counts_match_rows(self):
        self.assertEqual(self.counts["portal_learners"], 2)
        self.assertEqual(self.counts["favorites"], 1)
        for table, n in self.counts.items():
            self.assertEqual(int(self.q(f'SELECT count(*) FROM "{table}";')[0][0]), n, table)

    def test_nothing_private_reaches_the_file(self):
        values = output_values(self.out)
        self.assertGreater(len(values), 50)
        for v in values:
            self.assertNotIn(MUST_NOT_LEAK, v)
            self.assertNotIn(FIXTURE_KEY, v.lower())
            self.assertNotIn(FIXTURE_UUID, v.lower())

    def test_public_names_are_kept_and_private_ones_masked(self):
        names = dict(self.q("SELECT id, name FROM external_activities;"))
        self.assertEqual(names, {"1": "Wildfire Explorer", "2": "External Activity 2", "3": "Official Draft"})
        acts = dict(self.q("SELECT id, name FROM lara_activities;"))
        self.assertEqual(acts, {"1": "Activity 1", "2": "Ocean Currents", "3": "Official Hidden Activity"})
        self.assertEqual(dict(self.q("SELECT id, title FROM lara_projects;")),
                         {"1": "Public LARA Project", "2": "Project 2"})
        self.assertEqual(dict(self.q("SELECT id, title FROM lara_sequences;")),
                         {"45": "Sequence 45", "46": "Public Sequence"})
        self.assertEqual(dict(self.q("SELECT id, name FROM portal_schools;")),
                         {"1": "Portal School 1", "2": "Springfield High", "3": "Portal School 3"})
        self.assertEqual(dict(self.q("SELECT id, name FROM admin_cohorts;")),
                         {"1": "Public Cohort", "2": "Admin Cohort 2", "3": "Admin Cohort 3"})

    def test_internal_flag_reads_the_unmasked_name(self):
        self.assertEqual(dict(self.q("SELECT id, is_internal FROM portal_schools;")),
                         {"1": "false", "2": "false", "3": "true"})

    def test_lara_ids_parsed_from_urls(self):
        self.assertEqual(self.q("SELECT id, lara_activity_id, lara_sequence_id FROM external_activities ORDER BY id;"),
                         [["1", "2", "NULL"], ["2", "NULL", "45"], ["3", "NULL", "NULL"]])

    def test_authored_urls_keep_urls_and_drop_prose(self):
        self.assertEqual(self.q("SELECT authored_urls FROM lara_managed_interactives;"),
                         [["['https://models-resources.concord.org/sage/index.html?x=1']"]])

    def test_learner_key_hash_is_python_hmac(self):
        expected = hmac.new(TEST_HMAC_KEY.encode(), FIXTURE_KEY.encode(), hashlib.sha256).hexdigest()
        self.assertEqual(self.q("SELECT id, learner_key_hash FROM portal_learners ORDER BY id;"),
                         [["1", expected], ["2", "NULL"]])

    def test_no_macro_or_view_is_stored(self):
        self.assertEqual(self.q("SELECT count(*) FROM duckdb_functions() WHERE function_name = 'hmac';"), [["0"]])
        self.assertEqual(self.q("SELECT count(*) FROM duckdb_views() WHERE NOT internal;"), [["0"]])

    def test_raw_keys_saved_for_the_leak_check(self):
        expected = hmac.new(TEST_HMAC_KEY.encode(), FIXTURE_KEY.encode(), hashlib.sha256).hexdigest()
        self.assertEqual(duck.run(self.scratch, "SELECT k, h FROM raw_keys;", readonly=True), [[FIXTURE_KEY, expected]])

    def test_preview_students_flagged(self):
        self.assertEqual(self.q("SELECT id, is_teacher_preview_student FROM portal_students ORDER BY id;"),
                         [["1", "false"], ["2", "true"]])


class AllowlistGuardsThePrivacyTest(unittest.TestCase):
    """Building from a widened allowlist must leak, or the build test proves nothing."""

    def test_select_star_style_column_leaks_and_is_caught(self):
        conns = mysql_conns()
        allowlist = gen_sql.load_allowlist()
        allowlist["lara_activities"]["columns"].append({"name": "notes", "type": "VARCHAR"})
        with TempDir() as d:
            out = os.path.join(d, "o.duckdb")
            lara_only = {k: v for k, v in allowlist.items() if v["db"] == "lara"}
            portal_lara.build({"lara": conns["lara"]}, out, os.path.join(d, "s.duckdb"), d, TEST_HMAC_KEY,
                              quiet_log, allowlist=lara_only)
            self.assertTrue(any(MUST_NOT_LEAK in v for v in output_values(out)))
            with self.assertRaisesRegex(checks.CheckFailed, "notes"):
                checks.exact_columns(out, {k: v for k, v in gen_sql.load_allowlist().items() if v["db"] == "lara"})


class FailedBuildTest(unittest.TestCase):
    def test_a_failed_build_leaves_no_export_behind(self):
        conns = mysql_conns()
        with TempDir() as d, mock.patch.object(portal_lara, "run_on_exports",
                                               side_effect=portal_lara.LoadError("load failed")):
            with self.assertRaises(portal_lara.LoadError):
                portal_lara.build(conns, os.path.join(d, "o.duckdb"), os.path.join(d, "s.duckdb"), d, TEST_HMAC_KEY,
                                  quiet_log)
            self.assertFalse(os.path.exists(os.path.join(d, "tsv")))
            self.assertEqual([f for f in os.listdir(d) if f.endswith((".tsv", ".raw", ".cnf"))], [])


class LoadErrorTest(unittest.TestCase):
    def test_a_row_that_fails_to_load_never_reaches_the_error(self):
        entry = gen_sql.load_allowlist()["portal_learners"]
        key64 = base64.b64encode(FIXTURE_KEY.encode()).decode()
        with TempDir() as d:
            tsv = os.path.join(d, "portal_learners.tsv")
            values = {c["name"]: "1" for c in entry["columns"]}
            values.update({c["name"]: key64 for c in entry["columns"] if c.get("transform") == "hmac"})
            values.update({c["name"]: "0000-00-00 00:00:00" for c in entry["columns"] if c["type"] == "TIMESTAMP"})
            with open(tsv, "w") as fh:
                fh.write("\t".join(values) + "\n" + "\t".join(values.values()) + "\n")
            db = os.path.join(d, "o.duckdb")
            duck.create(db)
            with self.assertRaises(portal_lara.LoadError) as ctx:
                portal_lara.run_on_exports(db, keys.HMAC_MACRO + "\n" + gen_sql.load_sql("portal_learners", entry, tsv),
                                           env_extra=keys.pad_env(TEST_HMAC_KEY))
            self.assertIn("portal_learners.tsv", str(ctx.exception))
            self.assertNotIn(key64, str(ctx.exception))
            self.assertNotIn("0000-00-00", str(ctx.exception))
            with self.assertRaises(duck.DuckError) as raw:
                duck.run(db, f"SELECT * FROM {gen_sql.read_tsv(entry, tsv)};")
            self.assertNotIn(key64, str(raw.exception))


class WrongCertificateNameTest(unittest.TestCase):
    def test_connection_by_an_unnamed_address_fails(self):
        conns = mysql_conns()
        conn = conns["portal"]
        bad = mysql_export.DbConn("portal", "127.0.0.1", conn.port, conn.user, conn.password)
        with TempDir() as d, self.assertRaises(mysql_export.ExportError) as ctx:
            mysql_export.check_tls(bad, d)
        self.assertIn("2026", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
