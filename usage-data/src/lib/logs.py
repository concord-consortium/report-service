"""Loads the log window into logs-24mo.duckdb one month at a time: list the
month's Parquet in S3, copy it to local disk, load it in one transaction with
the learner key hashed, and delete the copy, so at most one month of raw
Parquet is ever on disk."""

import datetime
import json
import os
import re
import shutil
import subprocess
import time

from lib import duck, keys

SQL_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "sql")
PLACEHOLDER = re.compile(r"__[A-Z]+__")


class LogLoadError(Exception):
    pass


def window(last_month, months=24):
    """The window's months, oldest first, as date(YYYY, MM, 1)."""
    out = []
    y, m = last_month.year, last_month.month
    for _ in range(months):
        out.append(datetime.date(y, m, 1))
        y, m = (y - 1, 12) if m == 1 else (y, m - 1)
    return list(reversed(out))


def month_key(month):
    return f"{month:%Y/%m}"


def split_s3(uri):
    bucket, _, prefix = uri[len("s3://"):].partition("/")
    return bucket, prefix.rstrip("/")


def list_month(log_prefix, month):
    """(files, bytes) of the month's Parquet in S3."""
    bucket, prefix = split_s3(log_prefix)
    proc = subprocess.run(
        ["aws", "s3api", "list-objects-v2", "--bucket", bucket, "--prefix", f"{prefix}/{month_key(month)}/",
         "--query", "Contents[?ends_with(Key, '.parquet')].Size", "--output", "json"],
        capture_output=True, text=True)
    if proc.returncode != 0:
        raise LogLoadError(f"{month_key(month)}: listing failed: {proc.stderr.strip()[:500]}")
    sizes = json.loads(proc.stdout) or []
    return len(sizes), sum(sizes)


def sync_month(log_prefix, month, dest):
    proc = subprocess.run(
        ["aws", "s3", "sync", f"{log_prefix}/{month_key(month)}/", dest, "--only-show-errors",
         "--exclude", "*", "--include", "*.parquet"],
        capture_output=True, text=True)
    if proc.returncode != 0:
        raise LogLoadError(f"{month_key(month)}: sync failed: {proc.stderr.strip()[:500]}")


def local_count(dest):
    files = total = 0
    for root, _, names in os.walk(dest):
        for name in names:
            if name.endswith(".parquet"):
                files += 1
                total += os.path.getsize(os.path.join(root, name))
    return files, total


def fill(template, values):
    sql = template
    for key, value in values.items():
        sql = sql.replace(f"__{key}__", value)
    left = PLACEHOLDER.findall(sql)
    if left:
        raise LogLoadError(f"unfilled placeholders: {sorted(set(left))}")
    return sql


def load_window(db_path, months, log_prefix, work_dir, hmac_key, log, lister=list_month, syncer=sync_month):
    """Loads every month into db_path; returns {month_key: (files, bytes)} from the listing."""
    if not os.path.exists(db_path):
        duck.create(db_path)
    with open(os.path.join(SQL_DIR, "schema.sql")) as fh:
        duck.run(db_path, fh.read())
    with open(os.path.join(SQL_DIR, "load-month.sql")) as fh:
        template = fh.read()
    raw_root = os.path.join(work_dir, "raw")
    tmp_dir = os.path.join(work_dir, "duckdb-tmp")
    os.makedirs(tmp_dir, exist_ok=True)
    memory = os.environ.get("DUCKDB_MEMORY_LIMIT")
    memory_sql = f"SET memory_limit = '{memory}';" if memory else ""
    env = keys.pad_env(hmac_key)
    listed = {}
    for month in months:
        mk = month_key(month)
        started = time.monotonic()
        files, size = lister(log_prefix, month)
        if files == 0:
            raise LogLoadError(f"{mk}: no Parquet files listed")
        dest = os.path.join(raw_root, mk)
        for attempt in (1, 2):
            shutil.rmtree(dest, ignore_errors=True)
            os.makedirs(dest)
            syncer(log_prefix, month, dest)
            if local_count(dest) == (files, size):
                break
            if attempt == 2:
                raise LogLoadError(f"{mk}: copied {local_count(dest)} files and bytes, listing says {(files, size)}")
        copied = time.monotonic()
        sql = fill(template, {
            "TMP": tmp_dir, "MEMORY": memory_sql, "MONTH": mk, "NFILES": str(files),
            "GLOB": os.path.join(dest, "**", "*.parquet"), "RAWDIR": raw_root,
        })
        duck.run(db_path, keys.HMAC_MACRO + "\n" + sql, env_extra=env)
        shutil.rmtree(dest)
        listed[mk] = (files, size)
        log(f"logs:{mk}", f"{files} files, {size / 1e9:.2f} GB, copy {copied - started:.0f}s, "
                          f"load {time.monotonic() - copied:.0f}s, database {os.path.getsize(db_path) / 1e9:.2f} GB")
    duck.run(db_path, "CHECKPOINT;")
    return listed
