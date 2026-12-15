import os
import re
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "src"))
SCHEMA = os.path.join(HERE, "..", "src", "sql", "schema.sql")

from lib import mysql_export  # noqa: E402

TEST_HMAC_KEY = "test-hmac-key-0123456789abcdef0123456789abcdef"
READER_PASSWORD = 'p"w\\x'
FIXTURE_KEY = "6f1c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f"
FIXTURE_UUID = "11111111-2222-4333-8444-555555555555"
MUST_NOT_LEAK = "MUST-NOT-LEAK"


def mysql_conns():
    """{"portal": DbConn, "lara": DbConn} for the test MySQL, or skip.
    In CI a missing MySQL is a failure, so these tests can't silently drop out."""
    host = os.environ.get("MYSQL_TEST_HOST")
    if not host:
        if os.environ.get("CI"):
            raise RuntimeError("MYSQL_TEST_HOST is not set in CI")
        raise unittest.SkipTest("MYSQL_TEST_HOST not set; run test/start-mysql.sh")
    os.environ["DB_CA_FILE"] = os.environ["MYSQL_TEST_CA"]
    port = int(os.environ.get("MYSQL_TEST_PORT", "3306"))
    return {db: mysql_export.DbConn(db, host, port, "reader", READER_PASSWORD) for db in ("portal", "lara")}


class TempDir:
    def __enter__(self):
        self.path = tempfile.mkdtemp(prefix="usage-data-test-")
        return self.path

    def __exit__(self, *exc):
        shutil.rmtree(self.path, ignore_errors=True)


def storage_format(db_path):
    """(storage version tag, sorted compressions of the VARCHAR segments of every table but events)."""
    from lib import duck
    tag = duck.scalar(db_path, "SELECT tags['storage_version'] FROM duckdb_databases() WHERE NOT internal;",
                      readonly=True)
    tables = [r[0] for r in duck.run(db_path, "SELECT table_name FROM duckdb_tables() WHERE NOT internal "
                                     "AND table_name <> 'events';", readonly=True)]
    sql = " UNION ".join(f"SELECT DISTINCT compression FROM pragma_storage_info('{t}') WHERE segment_type = 'VARCHAR'"
                         for t in tables)
    return tag, sorted(r[0] for r in duck.run(db_path, sql + ";", readonly=True))


def declared_compression():
    """{column: method} for each events column schema.sql names a compression for."""
    with open(SCHEMA) as fh:
        events = re.search(r"CREATE TABLE IF NOT EXISTS events \((.*?)\);", fh.read(), re.S).group(1)
    return {c: m.upper() for c, m in re.findall(r"^\s*(\w+) VARCHAR USING COMPRESSION (\w+)", events, re.M)}


class StorageAssertions:
    def assert_zstd_format(self, db_path):
        """The file is in the v1.5.0 format and its strings use zstd, or no
        compression where a fixture's segment is too small for zstd to win."""
        tag, comps = storage_format(db_path)
        self.assertEqual(tag, "v1.5.0+", db_path)
        self.assertIn("ZSTD", comps, db_path)
        self.assertLessEqual(set(comps), {"ZSTD", "Uncompressed"}, db_path)

    def assert_events_compression(self, db_path):
        """Every segment of each events string column uses the compression schema.sql names for it."""
        from lib import duck
        declared = declared_compression()
        self.assertEqual(set(declared.values()), {"ZSTD", "DICT_FSST"})
        rows = duck.run(db_path, "SELECT column_name, string_agg(DISTINCT compression, ',') FROM pragma_storage_info('events') "
                                 "WHERE segment_type = 'VARCHAR' GROUP BY column_name;", readonly=True)
        self.assertEqual(dict(rows), declared, db_path)


def quiet_log(step, message):
    pass
