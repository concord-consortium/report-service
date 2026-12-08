import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "src"))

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


def quiet_log(step, message):
    pass
