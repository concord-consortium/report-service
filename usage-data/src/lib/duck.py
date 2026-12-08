"""Runs the DuckDB CLI."""

import csv
import io
import os
import subprocess


STORAGE_VERSION = "v1.5.0"
CLI = ["duckdb", "-no-agent"]
WRITE_SETTINGS = ("SET disabled_compression_methods = 'dict_fsst,fsst,dictionary';\n"
                  "SET zstd_min_string_length = 1;\n")


class DuckError(Exception):
    pass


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
    proc = subprocess.run(args, input=sql, capture_output=True, text=True, env=env, cwd=cwd)
    if proc.returncode != 0:
        raise DuckError(f"duckdb exited {proc.returncode}: {proc.stderr.strip()[:1000]}")
    return [row if row else [""] for row in csv.reader(io.StringIO(proc.stdout))]


def scalar(db_path, sql, **kw):
    rows = run(db_path, sql, **kw)
    return rows[-1][0] if rows else None
