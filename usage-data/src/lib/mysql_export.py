"""Read-only MySQL export: one consistent-snapshot transaction per table,
returning the table's count and writing its rows to a TSV, over TLS verified
against the RDS CA bundle and the host name."""

import os
import re
import subprocess
import tempfile
from dataclasses import dataclass

from lib import duck

READ_ONLY_SESSION = "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;"
HEAD = [READ_ONLY_SESSION,
        "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY;"]
FORBIDDEN = re.compile(r"\b(insert|update|delete|replace\s+into|create|drop|alter|truncate|rename|grant|revoke|"
                       r"lock|call|load|handler|set|start|begin|commit|rollback|for\s+share|into\s+(outfile|dumpfile)|"
                       r"sleep)\b|\w*_locks?\s*\(|read\s+write|;|/\*|--|#", re.I)


class ExportError(Exception):
    pass


@dataclass
class DbConn:
    name: str
    host: str
    port: int
    user: str
    password: str


def ca_file():
    return os.environ.get("DB_CA_FILE", "/app/rds-ca.pem")


def client_args(host, port, user, defaults_file):
    """The one place a database connection is built: TLS with the server
    certificate verified against the CA bundle and the host name."""
    return [
        "mysql",
        f"--defaults-file={defaults_file}",
        f"--host={host}",
        f"--port={port}",
        "--protocol=TCP",
        f"--user={user}",
        "--ssl",
        f"--ssl-ca={ca_file()}",
        "--ssl-verify-server-cert",
        "--database=portal",
        "--batch",
        "--skip-reconnect",
    ]


def guard(select_sql):
    """Only one statement, a SELECT, with no write or session keyword.
    REPLACE( as a function is allowed."""
    if not re.match(r"^\s*SELECT\s", select_sql, re.I) or FORBIDDEN.search(select_sql.replace("REPLACE(", "")):
        raise ExportError("refusing a non read-only export statement")


def export_script(select_sql):
    guard(select_sql)
    return "\n".join(HEAD + [f"SELECT count(*) AS n FROM ({select_sql}) c;", select_sql + ";", "COMMIT;"]) + "\n"


def _defaults_file(conn, work_dir):
    fd, path = tempfile.mkstemp(dir=work_dir, suffix=".cnf")
    with os.fdopen(fd, "w") as fh:
        escaped = conn.password.replace("\\", "\\\\").replace('"', '\\"')
        fh.write(f'[client]\npassword="{escaped}"\n')
    return path


def _run(conn, script, work_dir, stdout):
    cnf = _defaults_file(conn, work_dir)
    try:
        proc = subprocess.Popen(client_args(conn.host, conn.port, conn.user, cnf),
                                stdin=subprocess.PIPE, stdout=stdout, stderr=subprocess.PIPE, text=True)
        _, err = proc.communicate(script)
    finally:
        os.remove(cnf)
    if proc.returncode != 0:
        raise ExportError(f"{conn.name}: mysql exited {proc.returncode}: {duck.loggable(err)}")


def check_tls(conn, work_dir):
    """Returns the session's cipher; raises if the connection isn't encrypted."""
    out_path = os.path.join(work_dir, f"{conn.name}-tls.out")
    with open(out_path, "w") as out:
        _run(conn, f"{READ_ONLY_SESSION}\nSHOW SESSION STATUS LIKE 'Ssl_cipher';\n", work_dir, out)
    with open(out_path) as fh:
        lines = fh.read().splitlines()
    os.remove(out_path)
    cipher = ""
    for line in lines[1:]:
        key, _, value = line.partition("\t")
        if key == "Ssl_cipher":
            cipher = value.strip()
    if not cipher:
        raise ExportError(f"{conn.name}: connection is not encrypted")
    return cipher


def export_table(conn, select_sql, tsv_path, work_dir):
    """Runs the count and the SELECT in one read-only snapshot transaction.
    Returns the count; writes the SELECT's header and rows to tsv_path."""
    script = export_script(select_sql)
    raw_path = tsv_path + ".raw"
    try:
        with open(raw_path, "w") as out:
            _run(conn, script, work_dir, out)
        with open(raw_path) as src, open(tsv_path, "w") as dst:
            if src.readline().rstrip("\n") != "n":
                raise ExportError(f"{conn.name}: unexpected count header")
            count = int(src.readline())
            for line in src:
                dst.write(line)
    finally:
        os.remove(raw_path)
    return count
