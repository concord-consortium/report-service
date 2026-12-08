"""Monthly usage data archive job (REPORT-220).

MODE=smoke proves the job's access end to end without the heavy work: the
injected secrets, verified TLS to both databases, a read-only snapshot count
on each, a read of the log bucket, and a write and delete under the output
prefix. MODE=full is the archive build.

Log lines name steps, seconds and counts, never a value from the data or the
environment.
"""

import datetime
import json
import os
import subprocess
import sys
import tempfile
import time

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

DB_PORT = 3306
DB_CA_FILE = os.environ.get("DB_CA_FILE", "/app/rds-ca.pem")
OUTPUT_PREFIX = os.environ.get("OUTPUT_PREFIX", "s3://cc-alldata/usage-data").rstrip("/")
LOG_PREFIX = os.environ.get(
    "LOG_PREFIX", "s3://log-ingester-production/processed_logs_with_id"
).rstrip("/")
WORK_DIR = "/tmp/usage-data"

SMOKE_TABLES = {"portal": "portal_schools", "lara": "lightweight_activities"}
SMOKE_RESULT_NAME = os.environ.get("SMOKE_RESULT_NAME", "")
SMOKE_PROBE_NAME = os.environ.get("SMOKE_PROBE_NAME", "")


class StepFailed(Exception):
    pass


def log(step, message):
    print(f"{datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')} [{step}] {message}", flush=True)


def run(args, step, env=None, input_text=None):
    result = subprocess.run(args, capture_output=True, text=True, env=env, input=input_text)
    if result.returncode != 0:
        raise StepFailed(f"{step}: {args[0]} exited {result.returncode}: {result.stderr.strip()[:500]}")
    return result.stdout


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


def client_args(host, port, user, defaults_file):
    """The one place a database connection is built: TLS with the server
    certificate verified against the RDS CA bundle and the host name."""
    return [
        "mysql",
        f"--defaults-extra-file={defaults_file}",
        f"--host={host}",
        f"--port={port}",
        f"--user={user}",
        "--ssl",
        f"--ssl-ca={DB_CA_FILE}",
        "--ssl-verify-server-cert",
        "--batch",
        "--skip-column-names",
    ]


def password_file(password):
    fd, path = tempfile.mkstemp(dir=WORK_DIR, suffix=".cnf")
    with os.fdopen(fd, "w") as fh:
        fh.write("[client]\npassword=\"" + password.replace("\\", "\\\\").replace('"', '\\"') + "\"\n")
    return path


def smoke_db(name, host, user, password, table):
    step = f"db:{name}"
    started = time.monotonic()
    cnf = password_file(password)
    try:
        sql = (
            "SET SESSION TRANSACTION READ ONLY;\n"
            "SHOW SESSION STATUS LIKE 'Ssl_cipher';\n"
            "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY;\n"
            f"SELECT COUNT(*) FROM portal.{table};\n"
            "COMMIT;\n"
        )
        out = run(client_args(host, DB_PORT, user, cnf), step, input_text=sql).splitlines()
    finally:
        os.remove(cnf)
    if len(out) != 2 or not out[0].startswith("Ssl_cipher\t"):
        raise StepFailed(f"{step}: unexpected output shape ({len(out)} lines)")
    cipher = out[0].split("\t", 1)[1].strip()
    if not cipher:
        raise StepFailed(f"{step}: connection is not encrypted")
    count = int(out[1])
    log(step, f"cipher {cipher}, {table} {count} rows, {time.monotonic() - started:.1f}s")
    return {"table": table, "rows": count, "cipher": cipher}


def smoke_logs(month):
    step = "logs"
    started = time.monotonic()
    bucket, _, key_prefix = LOG_PREFIX[len("s3://"):].partition("/")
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
    run(["aws", "s3", "cp", "--only-show-errors", f"s3://{bucket}/{first['Key']}", local], step)
    rows = int(run(
        ["duckdb", "-noheader", "-list", "-c",
         f"SELECT count(*) FROM read_parquet('{local}')"],
        step,
    ).strip())
    os.remove(local)
    log(step, f"{len(objects)} files in the first listing page of {month:%Y/%m}, first file {rows} rows, {time.monotonic() - started:.1f}s")
    return {"month": f"{month:%Y-%m}", "listed_files_first_page": len(objects),
            "first_file_rows": rows, "first_file_bytes": first["Size"]}


def smoke_output(result):
    step = "output"
    if not SMOKE_RESULT_NAME or not SMOKE_PROBE_NAME:
        raise StepFailed(f"{step}: SMOKE_RESULT_NAME and SMOKE_PROBE_NAME must both be set")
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
        "databases": {
            "portal": smoke_db("portal", os.environ["PORTAL_DB_HOST"], os.environ["PORTAL_DB_USER"],
                               os.environ["PORTAL_DB_PASSWORD"], SMOKE_TABLES["portal"]),
            "lara": smoke_db("lara", os.environ["LARA_DB_HOST"], os.environ["LARA_DB_USER"],
                             os.environ["LARA_DB_PASSWORD"], SMOKE_TABLES["lara"]),
        },
        "logs": smoke_logs(month),
    }
    smoke_output(result)
    if os.environ.get("FORCE_FAIL") == "1":
        raise StepFailed("FORCE_FAIL=1: failing on purpose to test the failure email")


def full():
    raise StepFailed("MODE=full is not built yet; run with MODE=smoke")


def main():
    started = time.monotonic()
    mode = os.environ.get("MODE", "full")
    log("start", f"mode {mode}, image {os.environ.get('IMAGE_TAG', 'unknown')}")
    try:
        os.makedirs(WORK_DIR, exist_ok=True)
        check_env()
        if mode == "smoke":
            smoke()
        elif mode == "full":
            full()
        else:
            raise StepFailed(f"unknown MODE {mode!r}")
    except StepFailed as exc:
        log("failed", str(exc))
        return 1
    log("done", f"{time.monotonic() - started:.1f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
