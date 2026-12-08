"""Builds the sessions table in logs-24mo.duckdb: one row per (application,
session). Sorting every event by session for the idle gaps needs more spill
space than the job's disk has left beside the logs file, so the events are
first reduced to a narrow working table, and the sessions are built from it in
slices by a hash of (application, session)."""

import os
import time

from lib import duck, package

SQL_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "sql")
SLICES = 16


def helper_macros():
    """The guide's helper macros, so the table follows the definitions the guide gives."""
    blocks = package.parse_sample_queries(package.read_doc("sample-queries.sql"))
    return next(b["sql"] for b in blocks if b["name"] == "Helper macros")


def read_sql(name):
    with open(os.path.join(SQL_DIR, name)) as fh:
        return fh.read()


def build(logs_db, work_dir, log, slices=SLICES):
    """Replaces the sessions table; returns its row count."""
    work = os.path.join(work_dir, "sessions-work.duckdb")
    attach = f"ATTACH '{work.replace(chr(39), chr(39) * 2)}' AS w;\n"
    os.makedirs(work_dir, exist_ok=True)
    if os.path.exists(work):
        os.remove(work)
    try:
        started = time.monotonic()
        duck.run(logs_db, helper_macros() + "\n" + attach
                 + read_sql("sessions-events.sql").replace("__SLICES__", str(slices)))
        log("sessions", f"working table {os.path.getsize(work) / 1e9:.2f} GB, {time.monotonic() - started:.0f}s")
        template = read_sql("sessions-slice.sql")
        for n in range(slices):
            started = time.monotonic()
            into = "CREATE OR REPLACE TABLE sessions AS" if n == 0 else "INSERT INTO sessions"
            duck.run(logs_db, attach + template.replace("__INTO__", into).replace("__SLICE__", str(n)))
            log("sessions", f"slice {n + 1} of {slices}, {time.monotonic() - started:.0f}s")
        duck.run(logs_db, "CHECKPOINT;")
    finally:
        if os.path.exists(work):
            os.remove(work)
    rows = int(duck.scalar(logs_db, "SELECT count(*) FROM sessions;", readonly=True))
    log("sessions", f"{rows} sessions, database {os.path.getsize(logs_db) / 1e9:.2f} GB")
    return rows
