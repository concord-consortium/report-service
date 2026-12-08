"""Monthly usage data snapshot job.

MODE=smoke proves the job's access end to end without the heavy work: the
injected secrets, verified TLS to both databases, a read-only snapshot count
on each, a read of the log bucket, and a write and delete under the output
prefix. MODE=full builds, checks and publishes the month's snapshot;
DRY_RUN=1 stops before the upload.

Log lines name steps, seconds and counts, never a secret or a value from the
data.
"""

import datetime
import json
import os
import shutil
import subprocess
import sys
import time

from lib import checks, duck, gen_sql, logs, mysql_export, package, portal_lara, sessions

REQUIRED_ENV = [
    "HMAC_KEY",
    "PORTAL_DB_HOST",
    "PORTAL_DB_USER",
    "PORTAL_DB_PASSWORD",
    "LARA_DB_HOST",
    "LARA_DB_USER",
    "LARA_DB_PASSWORD",
    "ACCESS_CONTACT",
]

DB_PORT = int(os.environ.get("DB_PORT", "3306"))
OUTPUT_PREFIX = os.environ.get("OUTPUT_PREFIX", "s3://cc-alldata/usage-data").rstrip("/")
LOG_PREFIX = os.environ.get(
    "LOG_PREFIX", "s3://log-ingester-production/processed_logs_with_id"
).rstrip("/")
WORK_DIR = os.environ.get("WORK_DIR", "/tmp/usage-data")

SMOKE_TABLES = {"portal": "portal_schools", "lara": "lightweight_activities"}
SMOKE_RESULT_NAME = os.environ.get("SMOKE_RESULT_NAME", "")
SMOKE_PROBE_NAME = os.environ.get("SMOKE_PROBE_NAME", "")


class StepFailed(Exception):
    pass


def log(step, message):
    print(f"{datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')} [{step}] {message}", flush=True)


def run(args, step):
    result = subprocess.run(args, capture_output=True, text=True)
    if result.returncode != 0:
        raise StepFailed(f"{step}: {args[0]} exited {result.returncode}: {result.stderr.strip()[:500]}")
    return result.stdout


def discard(*paths):
    """Removes files and folders, and each database's write-ahead log."""
    for path in paths:
        if os.path.isdir(path):
            shutil.rmtree(path, ignore_errors=True)
        for p in (path, path + ".wal"):
            if os.path.isfile(p):
                os.remove(p)


def check_env():
    missing = [name for name in REQUIRED_ENV if not os.environ.get(name)]
    if missing:
        raise StepFailed(f"missing environment variables: {', '.join(missing)}")
    if len(os.environ["HMAC_KEY"]) < 32:
        raise StepFailed("HMAC_KEY is shorter than 32 characters")


def window_last_month():
    value = os.environ.get("LAST_MONTH")
    if value:
        return datetime.datetime.strptime(value, "%Y-%m").date()
    first_of_this_month = datetime.datetime.now(datetime.timezone.utc).date().replace(day=1)
    return (first_of_this_month - datetime.timedelta(days=1)).replace(day=1)


def conns():
    return {db: mysql_export.DbConn(db, os.environ[f"{db.upper()}_DB_HOST"], DB_PORT,
                                    os.environ[f"{db.upper()}_DB_USER"], os.environ[f"{db.upper()}_DB_PASSWORD"])
            for db in ("portal", "lara")}


def smoke_db(conn, table):
    step = f"db:{conn.name}"
    started = time.monotonic()
    cipher = mysql_export.check_tls(conn, WORK_DIR)
    tsv = os.path.join(WORK_DIR, f"smoke-{conn.name}.tsv")
    count = mysql_export.export_table(conn, f"SELECT `id` AS `id` FROM `{table}`", tsv, WORK_DIR)
    os.remove(tsv)
    log(step, f"cipher {cipher}, {table} {count} rows, {time.monotonic() - started:.1f}s")
    return {"table": table, "rows": count, "cipher": cipher}


def smoke_logs(month):
    step = "logs"
    started = time.monotonic()
    bucket, key_prefix = logs.split_s3(LOG_PREFIX)
    prefix = f"{key_prefix}/{month:%Y/%m}/"
    listing = json.loads(run(
        ["aws", "s3api", "list-objects-v2", "--bucket", bucket, "--prefix", prefix,
         "--max-keys", "1000", "--output", "json"],
        step,
    ))
    objects = [o for o in listing.get("Contents", []) if o["Key"].endswith(".parquet")]
    if not objects:
        raise StepFailed(f"{step}: no Parquet files under s3://{bucket}/{prefix}")
    first = objects[0]
    local = os.path.join(WORK_DIR, "smoke.parquet")
    try:
        run(["aws", "s3", "cp", "--only-show-errors", f"s3://{bucket}/{first['Key']}", local], step)
        rows = int(run(
            duck.CLI + ["-noheader", "-list", "-c",
             f"SELECT count(*) FROM read_parquet('{local}')"],
            step,
        ).strip())
    finally:
        discard(local)
    log(step, f"{len(objects)} files in the first listing page of {month:%Y/%m}, first file {rows} rows, {time.monotonic() - started:.1f}s")
    return {"month": f"{month:%Y-%m}", "listed_files_first_page": len(objects),
            "first_file_rows": rows, "first_file_bytes": first["Size"]}


def smoke_output(result):
    step = "output"
    if not SMOKE_RESULT_NAME or not SMOKE_PROBE_NAME:
        raise StepFailed(f"{step}: SMOKE_RESULT_NAME and SMOKE_PROBE_NAME must both be set")
    if {SMOKE_RESULT_NAME, SMOKE_PROBE_NAME} & set(package.UPLOAD_ORDER):
        raise StepFailed(f"{step}: SMOKE_RESULT_NAME and SMOKE_PROBE_NAME must not name a published file")
    started = time.monotonic()
    probe_local = os.path.join(WORK_DIR, "probe.txt")
    with open(probe_local, "w") as fh:
        fh.write("written and deleted by the usage-data smoke run\n")
    probe_uri = f"{OUTPUT_PREFIX}/{SMOKE_PROBE_NAME}"
    run(["aws", "s3", "cp", "--only-show-errors", probe_local, probe_uri], step)
    run(["aws", "s3", "rm", "--only-show-errors", probe_uri], step)
    result_local = os.path.join(WORK_DIR, "smoke.json")
    with open(result_local, "w") as fh:
        json.dump(result, fh, indent=2)
        fh.write("\n")
    result_uri = f"{OUTPUT_PREFIX}/{SMOKE_RESULT_NAME}"
    run(["aws", "s3", "cp", "--only-show-errors", "--content-type", "application/json",
         result_local, result_uri], step)
    log(step, f"probe put and deleted, result written to {result_uri}, {time.monotonic() - started:.1f}s")


def smoke():
    month = window_last_month()
    result = {
        "built_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
        "image_tag": os.environ.get("IMAGE_TAG", "unknown"),
        "databases": {name: smoke_db(conn, SMOKE_TABLES[name]) for name, conn in conns().items()},
        "logs": smoke_logs(month),
    }
    smoke_output(result)
    if os.environ.get("FORCE_FAIL") == "1":
        raise StepFailed("FORCE_FAIL=1: failing on purpose to test the failure email")


def full(current):
    """current is a one-item list naming the running step, for the failure line."""
    hmac_key = os.environ.pop("HMAC_KEY")
    months = logs.window(window_last_month())
    started_at = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
    allowlist = gen_sql.load_allowlist()
    logs_db = os.path.join(WORK_DIR, package.LOGS_FILE)
    pl_db = os.path.join(WORK_DIR, package.PORTAL_LARA_FILE)
    scratch = os.path.join(WORK_DIR, "scratch.duckdb")
    out = os.path.join(WORK_DIR, "out")
    discard(logs_db, pl_db, scratch, out)
    try:
        build_and_publish(current, hmac_key, months, started_at, allowlist, logs_db, pl_db, scratch)
    except BaseException:
        discard(logs_db, pl_db, out, os.path.join(WORK_DIR, "raw"), os.path.join(WORK_DIR, "tsv"))
        raise


def build_and_publish(current, hmac_key, months, started_at, allowlist, logs_db, pl_db, scratch):
    log("window", f"{logs.month_key(months[0])} to {logs.month_key(months[-1])}, snapshot {started_at:%Y-%m-%d}")

    try:
        current[0] = "portal-lara"
        counts = portal_lara.build(conns(), pl_db, scratch, WORK_DIR, hmac_key, log, allowlist)
        current[0] = "logs"
        logs.load_window(logs_db, months, LOG_PREFIX, WORK_DIR, hmac_key, log)
        log("logs", f"largest child process peaked at {duck.peak_child_gb():.1f} GB")
        current[0] = "sessions"
        sessions.build(logs_db, WORK_DIR, log)
        log("sessions", f"largest child process so far {duck.peak_child_gb():.1f} GB")
        started = time.monotonic()
        for name, check in (
            ("log-counts", lambda: checks.log_counts(logs_db, months)),
            ("sessions", lambda: checks.sessions(logs_db)),
            ("table-counts", lambda: checks.table_counts(pl_db, counts)),
            ("columns", lambda: checks.exact_columns(pl_db, allowlist)),
            ("hash-shape", lambda: checks.hash_shape(logs_db, pl_db)),
            ("leaks", lambda: checks.leaks([logs_db, pl_db], scratch, log)),
        ):
            current[0] = f"check:{name}"
            check_started = time.monotonic()
            check()
            log(f"check:{name}", f"passed, {time.monotonic() - check_started:.0f}s, "
                                 f"largest child process so far {duck.peak_child_gb():.1f} GB")
        log("checks", f"all passed, {time.monotonic() - started:.0f}s")
    finally:
        if os.path.exists(scratch):
            os.remove(scratch)

    current[0] = "package"
    manifest = package.build_manifest(started_at, months, os.environ.get("IMAGE_TAG", "unknown"),
                                      package.duckdb_version(), logs_db, pl_db, counts)
    out = package.build(WORK_DIR, logs_db, pl_db, manifest, allowlist, os.environ["ACCESS_CONTACT"], OUTPUT_PREFIX, log)
    log("package", f"built and verified, largest child process so far {duck.peak_child_gb():.1f} GB")
    if os.environ.get("DRY_RUN") == "1":
        log("dry-run", f"skipping the upload; files left in {out}")
        return
    current[0] = "publish"
    package.publish(out, OUTPUT_PREFIX, log)


def main():
    started = time.monotonic()
    mode = os.environ.get("MODE", "full")
    log("start", f"mode {mode}, image {os.environ.get('IMAGE_TAG', 'unknown')}")
    current = ["setup"]
    try:
        os.makedirs(WORK_DIR, mode=0o700, exist_ok=True)
        os.chmod(WORK_DIR, 0o700)
        memory_limit = duck.configure(os.path.join(WORK_DIR, "duckdb-tmp"), os.environ.get("DUCKDB_MEMORY_LIMIT"))
        log("duckdb", f"memory_limit {memory_limit}, container {duck.container_memory() / 2**30:.1f} GiB")
        check_env()
        if mode == "smoke":
            current[0] = "smoke"
            smoke()
        elif mode == "full":
            full(current)
        else:
            raise StepFailed(f"unknown MODE {mode!r}")
    except Exception as exc:
        log("failed", f"{current[0]}: {type(exc).__name__}: {exc}")
        return 1
    log("done", f"{time.monotonic() - started:.1f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
