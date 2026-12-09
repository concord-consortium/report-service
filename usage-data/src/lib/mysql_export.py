"""Read-only MySQL export: one consistent-snapshot transaction per table,
writing its rows to a TSV, over TLS verified against the RDS CA bundle and the
host name."""

import os
import subprocess
import tempfile
from dataclasses import dataclass

from lib import duck

READ_ONLY_SESSION = "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;"
HEAD = [READ_ONLY_SESSION,
        "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY;"]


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


def export_script(select_sql):
    return "\n".join(HEAD + [select_sql + ";", "COMMIT;"]) + "\n"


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
    """Runs the SELECT in a read-only snapshot transaction, writing its header
    and rows to tsv_path."""
    with open(tsv_path, "w") as out:
        _run(conn, export_script(select_sql), work_dir, out)
