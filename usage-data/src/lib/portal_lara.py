"""Builds portal-lara.duckdb from the allowlisted portal and LARA tables, and
the scratch table of raw learner keys the leak check matches against."""

import os
import time

from lib import duck, gen_sql, keys, mysql_export

RAW_KEYS_SOURCE = ("portal_learners", "learner_key_hash")


def build(conns, out_path, scratch_path, work_dir, hmac_key, log, allowlist=None):
    """conns: {"portal": DbConn, "lara": DbConn}. Returns {table: export count}."""
    allowlist = allowlist or gen_sql.load_allowlist()
    tsv_dir = os.path.join(work_dir, "tsv")
    os.makedirs(tsv_dir, exist_ok=True)
    counts = {}
    for db, conn in conns.items():
        cipher = mysql_export.check_tls(conn, work_dir)
        log(f"db:{db}", f"connected over TLS, cipher {cipher}")
        for table in gen_sql.tables_for(allowlist, db):
            started = time.monotonic()
            tsv = os.path.join(tsv_dir, f"{table}.tsv")
            counts[table] = mysql_export.export_table(conn, gen_sql.export_select(allowlist[table]), tsv, work_dir)
            log(f"export:{table}", f"{counts[table]} rows, {time.monotonic() - started:.1f}s")

    started = time.monotonic()
    statements = [keys.HMAC_MACRO]
    for table, entry in allowlist.items():
        statements.append(gen_sql.load_sql(table, entry, os.path.join(tsv_dir, f"{table}.tsv")))
    statements.append("CHECKPOINT;")
    duck.create(out_path)
    duck.run(out_path, "\n".join(statements) + "\n", env_extra=keys.pad_env(hmac_key))
    log("load:portal-lara", f"{len(allowlist)} tables, {time.monotonic() - started:.1f}s")

    if RAW_KEYS_SOURCE[0] in allowlist:
        save_raw_keys(allowlist, tsv_dir, scratch_path)
    for table in allowlist:
        os.remove(os.path.join(tsv_dir, f"{table}.tsv"))
    return counts


def save_raw_keys(allowlist, tsv_dir, scratch_path):
    """Keeps the decoded secure keys in an ordinary table of the scratch file
    for the leak check; the scratch file is deleted after that check."""
    table, column = RAW_KEYS_SOURCE
    entry = allowlist[table]
    col = next(c for c in entry["columns"] if c["name"] == column)
    tsv = os.path.join(tsv_dir, f"{table}.tsv").replace("'", "''")
    cols = ", ".join(f"'{c['name']}': '{gen_sql.tsv_type(c)}'" for c in entry["columns"])
    duck.run(scratch_path,
             f"CREATE OR REPLACE TABLE raw_keys AS SELECT DISTINCT lower(decode(from_base64(\"{col['name']}\"))) AS k "
             f"FROM read_csv('{tsv}', delim = '\\t', quote = '', escape = '', nullstr = 'NULL', header = true, "
             f"auto_detect = false, columns = {{{cols}}}) WHERE \"{col['name']}\" IS NOT NULL;\n")
