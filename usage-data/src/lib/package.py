"""Turns the two checked DuckDB files into the published archive: manifest,
README and DATA-GUIDE rendered from it, the docs table, one .tar.gz verified
by unpacking it, the upload, and removal of the previous archives."""

import datetime
import hashlib
import json
import os
import re
import shutil
import string
import subprocess

from lib import checks, duck, logs

DOCS_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "docs")
LOGS_FILE = "logs-24mo.duckdb"
PORTAL_LARA_FILE = "portal-lara.duckdb"
ARCHIVE_FILES = [LOGS_FILE, PORTAL_LARA_FILE, "manifest.json", "README.md", "DATA-GUIDE.md"]
DOCS_COLUMNS = {("docs", "name"): "VARCHAR", ("docs", "content"): "VARCHAR"}
ARCHIVE_KEY = re.compile(r"^usage-data-[0-9]{4}-[0-9]{2}-[0-9]{2}\.tar\.gz$")


class PackageError(Exception):
    pass


def archive_name(run_date):
    return f"usage-data-{run_date:%Y-%m-%d}"


def file_info(path):
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
    return {"bytes": os.path.getsize(path), "sha256": digest.hexdigest()}


def duckdb_version():
    out = subprocess.run(["duckdb", "--version"], capture_output=True, text=True, check=True).stdout
    return out.split()[0].lstrip("v")


def table_rows(db_path):
    names = [r[0] for r in duck.run(db_path, "SELECT table_name FROM duckdb_tables() WHERE NOT internal "
                                             "ORDER BY table_name;", readonly=True)]
    if not names:
        return {}
    sql = " UNION ALL ".join(f"SELECT '{t}', count(*) FROM \"{t}\"" for t in names) + ";"
    return {t: int(n) for t, n in duck.run(db_path, sql, readonly=True)}


def build_manifest(name, months, built_at, image_tag, version, logs_db, portal_lara_db, source_counts):
    log_months = {m: {"rows": int(n), "files": int(f), "parquet_rows": int(p)} for m, n, f, p in duck.run(
        logs_db, "SELECT source_month, rows, files, parquet_rows FROM load_log ORDER BY source_month;", readonly=True)}
    return {
        "archive": name,
        "window": {"first_month": logs.month_key(months[0]), "last_month": logs.month_key(months[-1]),
                   "months": [logs.month_key(m) for m in months]},
        "built_at": built_at,
        "image_tag": image_tag,
        "duckdb_version": version,
        "files": {},
        "tables": {LOGS_FILE: table_rows(logs_db), PORTAL_LARA_FILE: table_rows(portal_lara_db)},
        "log_months": log_months,
        "source_counts": source_counts,
    }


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


def doc_values(manifest, allowlist, access_contact, portal_lara_bytes, archive=None):
    """Template values. archive, {"bytes", "sha256"} of the .tar.gz, fills the
    block that only the README beside the archive carries."""
    logs_bytes = manifest["files"][LOGS_FILE]["bytes"]
    unpacked = logs_bytes + portal_lara_bytes
    log_rows = "\n".join(f"| {m} | {v['rows']:,} | {v['files']:,} |" for m, v in manifest["log_months"].items())
    pl_tables = manifest["tables"][PORTAL_LARA_FILE]
    table_rows_md = "\n".join(
        f"| `{t}` | {pl_tables[t]:,} | {', '.join(c['name'] for c in allowlist[t]['columns'])} |" for t in allowlist)
    archive_block = ""
    if archive:
        archive_block = (f"**This month's archive:** `{manifest['archive']}.tar.gz`, {gb(archive['bytes'])}, "
                         f"sha256 `{archive['sha256']}`.\n\n")
    return {
        "archive": manifest["archive"],
        "archive_block": archive_block,
        "first_month": month_label(manifest["window"]["first_month"]),
        "last_month": month_label(manifest["window"]["last_month"]),
        "months": len(manifest["window"]["months"]),
        "built_at": manifest["built_at"],
        "duckdb_version": manifest["duckdb_version"],
        "logs_size": gb(logs_bytes),
        "portal_lara_size": gb(portal_lara_bytes),
        "unpacked_size": gb(unpacked),
        "disk_needed": gb(unpacked * 1.5),
        "event_rows": f"{manifest['tables'][LOGS_FILE]['events']:,}",
        "log_months_table": log_rows,
        "portal_lara_tables": table_rows_md,
        "sample_queries": sample_queries_md(parse_sample_queries(read_doc("sample-queries.sql"))),
        "access_contact": access_contact,
    }


def render_docs(values):
    return render(read_doc("README.md.tmpl"), values), render(read_doc("DATA-GUIDE.md.tmpl"), values)


def add_docs_table(portal_lara_db, docs):
    rows = ", ".join("('{}', '{}')".format(n, c.replace("'", "''")) for n, c in docs.items())
    duck.run(portal_lara_db, f"CREATE TABLE docs (name VARCHAR, content VARCHAR);\nINSERT INTO docs VALUES {rows};\n"
                             "CHECKPOINT;\n")


def build(work_dir, logs_db, portal_lara_db, manifest, allowlist, access_contact, log):
    """Writes the archive and the README for beside it; returns (archive_path, outside_readme)."""
    started = datetime.datetime.now()
    manifest["files"][LOGS_FILE] = file_info(logs_db)
    portal_lara_bytes = os.path.getsize(portal_lara_db)
    values = doc_values(manifest, allowlist, access_contact, portal_lara_bytes)
    readme, guide = render_docs(values)
    docs = {"README.md": readme, "DATA-GUIDE.md": guide, "manifest.json": json.dumps(manifest, indent=2)}
    add_docs_table(portal_lara_db, docs)
    checks.exact_columns(portal_lara_db, allowlist, extra=DOCS_COLUMNS)
    manifest["tables"][PORTAL_LARA_FILE]["docs"] = len(docs)
    manifest["files"][PORTAL_LARA_FILE] = file_info(portal_lara_db)

    folder = os.path.join(work_dir, "out", manifest["archive"])
    os.makedirs(folder)
    shutil.move(logs_db, os.path.join(folder, LOGS_FILE))
    shutil.move(portal_lara_db, os.path.join(folder, PORTAL_LARA_FILE))
    for name, text in (("README.md", readme), ("DATA-GUIDE.md", guide)):
        with open(os.path.join(folder, name), "w") as fh:
            fh.write(text)
        manifest["files"][name] = file_info(os.path.join(folder, name))
    with open(os.path.join(folder, "manifest.json"), "w") as fh:
        json.dump(manifest, fh, indent=2)
    archive_path = os.path.join(work_dir, "out", f"{manifest['archive']}.tar.gz")
    subprocess.run(["tar", "-I", "pigz", "-cf", archive_path, "-C", os.path.dirname(folder), manifest["archive"]],
                   check=True)
    log("package:archive", f"{gb(os.path.getsize(archive_path))}, "
                           f"{(datetime.datetime.now() - started).total_seconds():.0f}s")

    verify(archive_path, manifest, allowlist, os.path.join(work_dir, "verify"), log)
    outside = render(read_doc("README.md.tmpl"), doc_values(manifest, allowlist, access_contact, portal_lara_bytes,
                                                            archive=file_info(archive_path)))
    return archive_path, outside


def verify(archive_path, manifest, allowlist, scratch_dir, log):
    """Unpacks the archive and checks it is what the manifest says, runs every
    sample query on it, then deletes the unpacked copy."""
    started = datetime.datetime.now()
    shutil.rmtree(scratch_dir, ignore_errors=True)
    os.makedirs(scratch_dir)
    try:
        subprocess.run(["tar", "-I", "pigz", "-xf", archive_path, "-C", scratch_dir], check=True)
        folder = os.path.join(scratch_dir, manifest["archive"])
        if os.listdir(scratch_dir) != [manifest["archive"]] or sorted(os.listdir(folder)) != sorted(ARCHIVE_FILES):
            raise PackageError(f"archive does not unpack to exactly {ARCHIVE_FILES} in {manifest['archive']}/")
        with open(os.path.join(folder, "manifest.json")) as fh:
            if json.load(fh) != manifest:
                raise PackageError("manifest.json in the archive differs from the one written")
        for name, want in manifest["files"].items():
            got = file_info(os.path.join(folder, name))
            if got != want:
                raise PackageError(f"{name}: unpacked size and sha256 {got} differ from the manifest's {want}")
        checks.exact_columns(os.path.join(folder, PORTAL_LARA_FILE), allowlist, extra=DOCS_COLUMNS)
        try:
            duck.run(LOGS_FILE, read_doc("sample-queries.sql"), readonly=True, cwd=folder)
        except duck.DuckError as e:
            raise PackageError(f"a sample query failed on the unpacked archive: {e}") from e
    finally:
        shutil.rmtree(scratch_dir, ignore_errors=True)
    log("package:verify", f"{(datetime.datetime.now() - started).total_seconds():.0f}s")


class S3:
    """The AWS CLI calls publish makes, so tests can replace them."""

    def cp(self, local, uri, content_type=None):
        args = ["aws", "s3", "cp", "--only-show-errors", local, uri]
        if content_type:
            args += ["--content-type", content_type]
        subprocess.run(args, check=True, capture_output=True, text=True)

    def keys(self, prefix_uri):
        bucket, prefix = logs.split_s3(prefix_uri)
        out = subprocess.run(["aws", "s3api", "list-objects-v2", "--bucket", bucket, "--prefix", f"{prefix}/",
                              "--query", "Contents[].Key", "--output", "json"],
                             check=True, capture_output=True, text=True).stdout
        return json.loads(out) or []

    def rm(self, uri):
        subprocess.run(["aws", "s3", "rm", "--only-show-errors", uri], check=True, capture_output=True, text=True)


def publish(archive_path, outside_readme, output_prefix, work_dir, log, s3=None):
    """Uploads the archive, then the README beside it, then deletes every other
    dated archive under the prefix. Returns the deleted keys."""
    s3 = s3 or S3()
    bucket, prefix = logs.split_s3(output_prefix)
    archive_file = os.path.basename(archive_path)
    s3.cp(archive_path, f"{output_prefix}/{archive_file}")
    readme_path = os.path.join(work_dir, "README.md")
    with open(readme_path, "w") as fh:
        fh.write(outside_readme)
    s3.cp(readme_path, f"{output_prefix}/README.md", content_type="text/markdown; charset=utf-8")
    log("upload", f"{archive_file} and README.md")
    deleted = []
    for key in s3.keys(output_prefix):
        name = key[len(prefix) + 1:] if key.startswith(prefix + "/") else None
        if name and name != archive_file and ARCHIVE_KEY.match(name):
            s3.rm(f"s3://{bucket}/{key}")
            deleted.append(key)
    log("delete-previous", f"{len(deleted)} archives: {deleted}")
    return deleted

