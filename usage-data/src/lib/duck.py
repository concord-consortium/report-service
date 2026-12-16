"""Runs the DuckDB CLI."""

import csv
import io
import os
import re
import resource
import subprocess

from lib import keys


STORAGE_VERSION = "v1.5.0"
CLI = ["duckdb", "-no-agent", "-no-init"]
WRITE_SETTINGS = ("SET disabled_compression_methods = 'dict_fsst,fsst,dictionary';\n"
                  "SET zstd_min_string_length = 1;\n")
CGROUP_MEMORY_FILES = ("/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes")
MEMORY_SHARE = 0.6

session_settings = ""


class DuckError(Exception):
    """Its message is safe to log; stderr keeps DuckDB's full text for code
    that needs more of it, and is never logged."""

    def __init__(self, message, stderr=""):
        super().__init__(message)
        self.stderr = stderr


QUOTED = re.compile(r"['\"].*")


def loggable(stderr):
    """The first line of a DuckDB or MySQL client error, cut at its first
    quote and with any UUID removed. Errors quote the values they fail on, and
    a value can be a learner key or student text, hold a newline, or be cut
    short before its closing quote."""
    first = stderr.strip().split("\n", 1)[0]
    return re.sub(keys.UUID_RE, "<uuid>", QUOTED.sub("<value>", first))[:500]


def container_memory(cgroup_files=CGROUP_MEMORY_FILES):
    """Bytes this process may use: its cgroup's limit, or the machine's memory
    when there is no limit."""
    physical = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
    for path in cgroup_files:
        try:
            with open(path) as fh:
                text = fh.read().strip()
        except OSError:
            continue
        if text.isdigit():
            return min(int(text), physical)
    return physical


def configure(temp_dir, memory_limit=None):
    """Sets the spill directory and memory limit every later session starts
    with. DuckDB's own default limit is 80% of the container, and the memory it
    does not count (strings decompressed from zstd, regular expression results)
    can carry the process past the container's limit, so the default here
    leaves more room."""
    global session_settings
    os.makedirs(temp_dir, exist_ok=True)
    if not memory_limit:
        memory_limit = f"{int(container_memory() * MEMORY_SHARE / 2**20)}MiB"
    session_settings = (f"SET temp_directory = '{temp_dir.replace(chr(39), chr(39) * 2)}';\n"
                        f"SET memory_limit = '{memory_limit}';\n")
    return memory_limit


def peak_child_gb():
    """Peak memory of the largest child process so far: DuckDB, or the job's
    mysql and aws calls."""
    return resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss * 1024 / 1e9


def create(db_path):
    """Creates an empty database file in the storage format that can store
    strings with zstd. The default format can't, and holds the raw logs' JSON
    at about four times its Parquet size."""
    path = db_path.replace("'", "''")
    run(":memory:", f"ATTACH '{path}' AS new_db (STORAGE_VERSION '{STORAGE_VERSION}');\nDETACH new_db;\n")


def run(db_path, sql, env_extra=None, readonly=False, cwd=None):
    """Runs sql against db_path with -bail; returns stdout as CSV rows (no header).
    A writing session stores strings with zstd: with the other string methods
    disabled and no minimum length, zstd is what DuckDB's own choice falls to."""
    args = CLI + ["-bail", "-csv", "-noheader"]
    if readonly:
        args.append("-readonly")
    args.append(db_path)
    env = {k: v for k, v in os.environ.items() if k not in ("HMAC_KEY", "HMAC_IPAD", "HMAC_OPAD")}
    if env_extra:
        env.update(env_extra)
    if not readonly:
        sql = WRITE_SETTINGS + sql
    sql = session_settings + sql
    proc = subprocess.run(args, input=sql, capture_output=True, text=True, env=env, cwd=cwd)
    if proc.returncode != 0:
        raise DuckError(f"duckdb exited {proc.returncode}: {loggable(proc.stderr)}", proc.stderr)
    return [row if row else [""] for row in csv.reader(io.StringIO(proc.stdout))]


def scalar(db_path, sql, **kw):
    rows = run(db_path, sql, **kw)
    return rows[-1][0] if rows else None
