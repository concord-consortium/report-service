"""Runs the DuckDB CLI."""

import csv
import io
import os
import subprocess


class DuckError(Exception):
    pass


def run(db_path, sql, env_extra=None, readonly=False, cwd=None):
    """Runs sql against db_path with -bail; returns stdout as CSV rows (no header)."""
    args = ["duckdb", "-bail", "-csv", "-noheader"]
    if readonly:
        args.append("-readonly")
    args.append(db_path)
    env = {k: v for k, v in os.environ.items() if k not in ("HMAC_KEY", "HMAC_IPAD", "HMAC_OPAD")}
    if env_extra:
        env.update(env_extra)
    proc = subprocess.run(args, input=sql, capture_output=True, text=True, env=env, cwd=cwd)
    if proc.returncode != 0:
        raise DuckError(f"duckdb exited {proc.returncode}: {proc.stderr.strip()[:1000]}")
    return [row if row else [""] for row in csv.reader(io.StringIO(proc.stdout))]


def scalar(db_path, sql, **kw):
    rows = run(db_path, sql, **kw)
    return rows[-1][0] if rows else None
