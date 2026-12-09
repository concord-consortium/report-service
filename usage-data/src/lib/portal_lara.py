"""Builds portal-lara.duckdb from the allowlisted portal and LARA tables."""

import os
import re
import shutil
import time

from lib import duck, gen_sql, keys, mysql_export

class LoadError(Exception):
    pass


def run_on_exports(db_path, sql, **kw):
    """duck.run for SQL that reads the export TSVs. DuckDB's errors quote the
    values they fail on, and those can be raw keys or private text, so the
    error is reduced to its kind and the file it names."""
    try:
        return duck.run(db_path, sql, **kw)
    except duck.DuckError as e:
        kind = re.search(r"^([A-Za-z ]+ Error):", e.stderr.strip())
        file = re.search(r"^\s*file = (\S+)", e.stderr, re.M)
        raise LoadError(f"DuckDB failed reading the exports ({kind.group(1) if kind else 'error'}"
                        f"{', in ' + os.path.basename(file.group(1)) if file else ''})") from None


def build(conns, out_path, work_dir, hmac_key, log, allowlist=None):
    """conns: {"portal": DbConn, "lara": DbConn}."""
    allowlist = allowlist or gen_sql.load_allowlist()
    tsv_dir = os.path.join(work_dir, "tsv")
    os.makedirs(tsv_dir, exist_ok=True)
    try:
        for db, conn in conns.items():
            cipher = mysql_export.check_tls(conn, work_dir)
            log(f"db:{db}", f"connected over TLS, cipher {cipher}")
            for table in gen_sql.tables_for(allowlist, db):
                started = time.monotonic()
                tsv = os.path.join(tsv_dir, f"{table}.tsv")
                mysql_export.export_table(conn, gen_sql.export_select(allowlist[table]), tsv, work_dir)
                log(f"export:{table}", f"{time.monotonic() - started:.1f}s")

        started = time.monotonic()
        statements = [keys.HMAC_MACRO]
        for table, entry in allowlist.items():
            statements.append(gen_sql.load_sql(table, entry, os.path.join(tsv_dir, f"{table}.tsv")))
        statements.append("CHECKPOINT;")
        duck.create(out_path)
        run_on_exports(out_path, "\n".join(statements) + "\n", env_extra=keys.pad_env(hmac_key))
        log("load:portal-lara", f"{len(allowlist)} tables, {time.monotonic() - started:.1f}s")
    finally:
        shutil.rmtree(tsv_dir, ignore_errors=True)

