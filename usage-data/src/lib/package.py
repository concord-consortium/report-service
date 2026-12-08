"""Turns the two checked DuckDB files into the published snapshot: a
snapshot_info table in both, the manifest, README and DATA-GUIDE rendered from
it, the docs table, a verification run of every sample query, and the upload
of the five files under constant names, replacing last month's."""

import datetime
import hashlib
import json
import os
import re
import shutil
import string
import subprocess
import time

from lib import checks, duck, logs

DOCS_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "docs")
LOGS_FILE = "logs-24mo.duckdb"
PORTAL_LARA_FILE = "portal-lara.duckdb"
UPLOAD_ORDER = [LOGS_FILE, PORTAL_LARA_FILE, "manifest.json", "DATA-GUIDE.md", "README.md"]
CONTENT_TYPES = {".md": "text/markdown; charset=utf-8", ".json": "application/json"}
SNAPSHOT_COLUMNS = {
    ("snapshot_info", "snapshot_date"): "DATE",
    ("snapshot_info", "built_at"): "TIMESTAMP",
    ("snapshot_info", "first_month"): "VARCHAR",
    ("snapshot_info", "last_month"): "VARCHAR",
    ("snapshot_info", "months"): "INTEGER",
    ("snapshot_info", "image_tag"): "VARCHAR",
    ("snapshot_info", "duckdb_version"): "VARCHAR",
}
EXTRA_TABLES = {("docs", "name"): "VARCHAR", ("docs", "content"): "VARCHAR", **SNAPSHOT_COLUMNS}


class PackageError(Exception):
    pass


def file_info(path):
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
    return {"bytes": os.path.getsize(path), "sha256": digest.hexdigest()}


def duckdb_version():
    out = subprocess.run(duck.CLI + ["--version"], capture_output=True, text=True, check=True).stdout
    return out.split()[0].lstrip("v")


def table_rows(db_path):
    names = [r[0] for r in duck.run(db_path, "SELECT table_name FROM duckdb_tables() WHERE NOT internal "
                                             "ORDER BY table_name;", readonly=True)]
    if not names:
        return {}
    sql = " UNION ALL ".join(f"SELECT '{t}', count(*) FROM \"{t}\"" for t in names) + ";"
    return {t: int(n) for t, n in duck.run(db_path, sql, readonly=True)}


def build_manifest(built_at, months, image_tag, version, logs_db, portal_lara_db, source_counts):
    """built_at is the run's start, a UTC datetime; its date is the snapshot date."""
    log_months = {m: {"rows": int(n), "files": int(f), "parquet_rows": int(p)} for m, n, f, p in duck.run(
        logs_db, "SELECT source_month, rows, files, parquet_rows FROM load_log ORDER BY source_month;", readonly=True)}
    return {
        "snapshot_date": f"{built_at:%Y-%m-%d}",
        "built_at": f"{built_at:%Y-%m-%dT%H:%M:%SZ}",
        "window": {"first_month": logs.month_key(months[0]), "last_month": logs.month_key(months[-1]),
                   "months": [logs.month_key(m) for m in months]},
        "image_tag": image_tag,
        "duckdb_version": version,
        "files": {},
        "tables": {LOGS_FILE: table_rows(logs_db), PORTAL_LARA_FILE: table_rows(portal_lara_db)},
        "log_months": log_months,
        "source_counts": source_counts,
    }


def snapshot_values(manifest):
    built_at = datetime.datetime.strptime(manifest["built_at"], "%Y-%m-%dT%H:%M:%SZ")
    w = manifest["window"]
    return (f"DATE '{manifest['snapshot_date']}', TIMESTAMP '{built_at:%Y-%m-%d %H:%M:%S}', "
            f"'{w['first_month']}', '{w['last_month']}', {len(w['months'])}, "
            f"'{manifest['image_tag'].replace(chr(39), chr(39) * 2)}', '{manifest['duckdb_version']}'")


def add_snapshot_info(db_path, manifest):
    cols = ", ".join(f"{c} {t}" for (_, c), t in SNAPSHOT_COLUMNS.items())
    duck.run(db_path, f"CREATE TABLE snapshot_info ({cols});\n"
                      f"INSERT INTO snapshot_info VALUES ({snapshot_values(manifest)});\nCHECKPOINT;\n")


def render(template, values):
    try:
        return string.Template(template).substitute(values)
    except (KeyError, ValueError) as e:
        raise PackageError(f"template placeholder unfilled or malformed: {e}") from e


def read_doc(name):
    with open(os.path.join(DOCS_DIR, name)) as fh:
        return fh.read()


def parse_sample_queries(text):
    """[{section, name, note, sql}] from the named blocks of sample-queries.sql."""
    blocks, section, current = [], None, None
    for line in text.splitlines():
        if line.startswith("-- section:"):
            section = line.split(":", 1)[1].strip()
        elif line.startswith("-- name:"):
            current = {"section": section, "name": line.split(":", 1)[1].strip(), "note": [], "sql": []}
            blocks.append(current)
        elif current is not None and not current["sql"] and line.startswith("--"):
            current["note"].append(re.sub(r"^--\s*(note:)?\s*", "", line))
        elif current is not None and (current["sql"] or line.strip()):
            current["sql"].append(line)
    for b in blocks:
        b["note"] = " ".join(b["note"]).strip()
        b["sql"] = "\n".join(b["sql"]).strip()
        if not b["sql"]:
            raise PackageError(f"sample query {b['name']!r} has no SQL")
    return blocks


def sample_queries_md(blocks):
    out, section = [], None
    for b in blocks:
        if b["section"] != section:
            section = b["section"]
            out.append(f"### {section}\n")
        out.append(f"**{b['name']}.** {b['note']}\n\n```sql\n{b['sql']}\n```\n")
    return "\n".join(out).rstrip() + "\n"


def gb(n):
    return f"{n / 1e9:.1f} GB"


def month_label(key):
    return datetime.datetime.strptime(key, "%Y/%m").strftime("%B %Y")


def doc_values(manifest, allowlist, access_contact, output_prefix, portal_lara_bytes, with_checksums=False):
    """Template values. with_checksums fills the block naming both database
    files' sha256, which the README inside portal-lara.duckdb can't carry."""
    logs_bytes = manifest["files"][LOGS_FILE]["bytes"]
    log_rows = "\n".join(f"| {m} | {v['rows']:,} | {v['files']:,} |" for m, v in manifest["log_months"].items())
    pl_tables = manifest["tables"][PORTAL_LARA_FILE]
    table_rows_md = "\n".join(
        f"| `{t}` | {pl_tables[t]:,} | {', '.join(c['name'] for c in allowlist[t]['columns'])} |" for t in allowlist)
    checksums = ""
    if with_checksums:
        checksums = "".join(f"| `{f}` | {gb(manifest['files'][f]['bytes'])} | `{manifest['files'][f]['sha256']}` |\n"
                            for f in (LOGS_FILE, PORTAL_LARA_FILE))
        checksums = f"| File | Size | sha256 |\n|---|---|---|\n{checksums}\n"
    return {
        "snapshot_date": manifest["snapshot_date"],
        "checksums_block": checksums,
        "first_month": month_label(manifest["window"]["first_month"]),
        "last_month": month_label(manifest["window"]["last_month"]),
        "months": len(manifest["window"]["months"]),
        "built_at": manifest["built_at"],
        "min_duckdb_version": duck.STORAGE_VERSION.lstrip("v"),
        "logs_size": gb(logs_bytes),
        "portal_lara_size": gb(portal_lara_bytes),
        "total_size": gb(logs_bytes + portal_lara_bytes),
        "event_rows": f"{manifest['tables'][LOGS_FILE]['events']:,}",
        "session_rows": f"{manifest['tables'][LOGS_FILE]['sessions']:,}",
        "log_months_table": log_rows,
        "portal_lara_tables": table_rows_md,
        "sample_queries": sample_queries_md(parse_sample_queries(read_doc("sample-queries.sql"))),
        "access_contact": access_contact,
        "output_uri": f"{output_prefix}/",
        "output_folder": f"{output_prefix.removeprefix('s3://')}/",
        "file_names": " ".join(UPLOAD_ORDER),
    }


def add_docs_table(portal_lara_db, docs):
    rows = ", ".join("('{}', '{}')".format(n, c.replace("'", "''")) for n, c in docs.items())
    duck.run(portal_lara_db, f"CREATE TABLE docs (name VARCHAR, content VARCHAR);\nINSERT INTO docs VALUES {rows};\n"
                             "CHECKPOINT;\n")


def build(work_dir, logs_db, portal_lara_db, manifest, allowlist, access_contact, output_prefix, log):
    """Writes the five files into work_dir/out and verifies them; returns that folder."""
    started = datetime.datetime.now()
    for db, name in ((logs_db, LOGS_FILE), (portal_lara_db, PORTAL_LARA_FILE)):
        add_snapshot_info(db, manifest)
        manifest["tables"][name]["snapshot_info"] = 1
    manifest["files"][LOGS_FILE] = file_info(logs_db)
    portal_lara_bytes = os.path.getsize(portal_lara_db)
    values = doc_values(manifest, allowlist, access_contact, output_prefix, portal_lara_bytes)
    docs = {"README.md": render(read_doc("README.md.tmpl"), values),
            "DATA-GUIDE.md": render(read_doc("DATA-GUIDE.md.tmpl"), values), "manifest.json": json.dumps(manifest, indent=2)}
    add_docs_table(portal_lara_db, docs)
    checks.exact_columns(portal_lara_db, allowlist, extra=EXTRA_TABLES)
    manifest["tables"][PORTAL_LARA_FILE]["docs"] = len(docs)
    manifest["files"][PORTAL_LARA_FILE] = file_info(portal_lara_db)
    readme = render(read_doc("README.md.tmpl"),
                    doc_values(manifest, allowlist, access_contact, output_prefix, portal_lara_bytes, with_checksums=True))

    out = os.path.join(work_dir, "out")
    os.makedirs(out)
    shutil.move(logs_db, os.path.join(out, LOGS_FILE))
    shutil.move(portal_lara_db, os.path.join(out, PORTAL_LARA_FILE))
    for name, text in (("README.md", readme), ("DATA-GUIDE.md", docs["DATA-GUIDE.md"])):
        with open(os.path.join(out, name), "w") as fh:
            fh.write(text)
        manifest["files"][name] = file_info(os.path.join(out, name))
    with open(os.path.join(out, "manifest.json"), "w") as fh:
        json.dump(manifest, fh, indent=2)
    log("package:build", f"{(datetime.datetime.now() - started).total_seconds():.0f}s")
    verify(out, manifest, allowlist, os.path.join(work_dir, "verify"), log)
    return out


def verify(out, manifest, allowlist, scratch_dir, log):
    """The folder holds exactly the five files, both databases carry the same
    snapshot_info, and every sample query runs on them. The queries run in
    scratch_dir, beside links to the files, so the scratch database they
    create never lands in the output folder. Each block runs in its own
    session after the first section's blocks, as a reader runs them, and gets
    its own log line."""
    started = datetime.datetime.now()
    if sorted(os.listdir(out)) != sorted(UPLOAD_ORDER):
        raise PackageError(f"output folder holds {sorted(os.listdir(out))}, not exactly {sorted(UPLOAD_ORDER)}")
    logs_db, pl_db = os.path.join(out, LOGS_FILE), os.path.join(out, PORTAL_LARA_FILE)
    infos = [duck.run(db, "SELECT * FROM snapshot_info;", readonly=True) for db in (logs_db, pl_db)]
    if infos[0] != infos[1] or len(infos[0]) != 1 or infos[0][0][0] != manifest["snapshot_date"]:
        raise PackageError(f"snapshot_info differs between the files or from the manifest: {infos}")
    checks.exact_columns(pl_db, allowlist, extra=EXTRA_TABLES)
    shutil.rmtree(scratch_dir, ignore_errors=True)
    os.makedirs(scratch_dir)
    try:
        for name in (LOGS_FILE, PORTAL_LARA_FILE):
            os.symlink(os.path.join(out, name), os.path.join(scratch_dir, name))
        blocks = parse_sample_queries(read_doc("sample-queries.sql"))
        first = [b for b in blocks if b["section"] == blocks[0]["section"]]
        preamble = "\n".join(b["sql"] for b in first)
        runs = [(blocks[0]["section"], preamble)] + [(b["name"], preamble + "\n" + b["sql"])
                                                      for b in blocks if b not in first]
        for name, sql in runs:
            block_started = time.monotonic()
            try:
                duck.run(LOGS_FILE, sql, readonly=True, cwd=scratch_dir)
            except duck.DuckError as e:
                raise PackageError(f"sample query {name!r} failed: {e}") from e
            log("package:verify", f"{name}: {time.monotonic() - block_started:.0f}s, "
                                  f"largest child process so far {duck.peak_child_gb():.1f} GB")
    finally:
        shutil.rmtree(scratch_dir, ignore_errors=True)
    log("package:verify", f"{(datetime.datetime.now() - started).total_seconds():.0f}s")


class S3:
    """The AWS CLI call publish makes, so tests can replace it."""

    def put(self, local, uri, content_type=None):
        args = ["aws", "s3", "cp", "--only-show-errors", "--checksum-algorithm", "SHA256", local, uri]
        if content_type:
            args += ["--content-type", content_type]
        subprocess.run(args, check=True, capture_output=True, text=True)


def publish(out, output_prefix, log, s3=None):
    """Uploads the five files in UPLOAD_ORDER, each replacing last month's
    object of the same name; each upload is tried twice before the run fails."""
    s3 = s3 or S3()
    for name in UPLOAD_ORDER:
        started = datetime.datetime.now()
        args = (os.path.join(out, name), f"{output_prefix}/{name}", CONTENT_TYPES.get(os.path.splitext(name)[1]))
        try:
            s3.put(*args)
        except subprocess.CalledProcessError as e:
            log(f"upload:{name}", f"failed ({e.stderr.strip()[:300] if e.stderr else e}), retrying")
            s3.put(*args)
        log(f"upload:{name}", f"{(datetime.datetime.now() - started).total_seconds():.0f}s")
