"""The checks that must all pass before anything is uploaded. Each raises
CheckFailed naming the month or table that failed."""

import time

from lib import duck, gen_sql, keys, logs

HASH_RE = "^[0-9a-f]{64}$"


class CheckFailed(Exception):
    pass


def log_counts(logs_db, months):
    """Each month's events equal its Parquet row count, every listed file
    contributed rows, and the months, in load_log and in events alike, are
    exactly the window."""
    rows = duck.run(logs_db, "SELECT source_month, rows, files, contributing_files, parquet_rows FROM load_log "
                             "ORDER BY source_month;", readonly=True)
    got = [r[0] for r in rows]
    want = [logs.month_key(m) for m in months]
    if got != want:
        raise CheckFailed(f"load_log months {got} are not the window {want}")
    actual = {m: (int(n), int(f)) for m, n, f in duck.run(
        logs_db, "SELECT coalesce(source_month, 'NULL'), count(*), count(DISTINCT source_file) FROM events "
                 "GROUP BY 1 ORDER BY 1;", readonly=True)}
    if sorted(actual) != want:
        raise CheckFailed(f"events months {sorted(actual)} are not the window {want}")
    for month, *counts in rows:
        n, files, contributing, parquet_rows = (int(c) for c in counts)
        if n != parquet_rows:
            raise CheckFailed(f"{month}: {n} events loaded but the Parquet holds {parquet_rows} rows")
        if contributing != files:
            raise CheckFailed(f"{month}: {contributing} files contributed rows but {files} were listed")
        if actual[month] != (n, contributing):
            raise CheckFailed(f"{month}: events holds {actual[month][0]} rows from {actual[month][1]} files "
                              f"but load_log says {n} from {contributing}")


def sessions(logs_db):
    """Every (application, session) of the events that have a session is one
    sessions row counting exactly its events, and there are no other rows."""
    differing, rows, pairs = (int(v) for v in duck.run(logs_db,
        "SELECT (SELECT count(*) FROM (SELECT application, session, count(*) AS n FROM events WHERE session <> '' "
        "GROUP BY ALL) e FULL JOIN sessions s ON s.application IS NOT DISTINCT FROM e.application "
        "AND s.session = e.session WHERE e.n IS DISTINCT FROM s.n_events), "
        "(SELECT count(*) FROM sessions), (SELECT count(*) FROM (SELECT DISTINCT application, session FROM sessions));",
        readonly=True)[0])
    if pairs != rows:
        raise CheckFailed(f"sessions: {rows} rows but {pairs} distinct (application, session) pairs")
    if differing:
        raise CheckFailed(f"sessions: {differing} (application, session) pairs differ from the events they count")


def table_counts(portal_lara_db, export_counts):
    for table, n in export_counts.items():
        got = int(duck.scalar(portal_lara_db, f'SELECT count(*) FROM "{table}";', readonly=True))
        if got != n:
            raise CheckFailed(f"{table}: {got} rows written but {n} were read")


def exact_columns(portal_lara_db, allowlist, extra=None):
    """Tables and columns of the main schema equal the allowlist (plus extra),
    with no other schema, view, index, macro or sequence."""
    want = gen_sql.expected_columns(allowlist)
    want.update(extra or {})
    got = {(t, c): ty for t, c, ty in duck.run(
        portal_lara_db, "SELECT table_name, column_name, data_type FROM duckdb_columns() "
                        "WHERE NOT internal AND schema_name = 'main';",
        readonly=True)}
    if got != want:
        added = sorted(set(got) - set(want))
        missing = sorted(set(want) - set(got))
        changed = sorted(k for k in set(got) & set(want) if got[k] != want[k])
        raise CheckFailed(f"columns differ from the allowlist: extra {added}, missing {missing}, retyped {changed}")
    others = duck.run(portal_lara_db,
                      "SELECT 'schema ' || schema_name FROM duckdb_schemas() WHERE NOT internal "
                      "UNION ALL SELECT 'index ' || index_name FROM duckdb_indexes() "
                      "UNION ALL SELECT 'view ' || view_name FROM duckdb_views() WHERE NOT internal "
                      "UNION ALL SELECT 'function ' || function_name FROM duckdb_functions() "
                      "WHERE NOT internal AND function_type IN ('macro', 'table_macro') "
                      "UNION ALL SELECT 'sequence ' || sequence_name FROM duckdb_sequences();", readonly=True)
    if others:
        raise CheckFailed(f"unexpected objects: {[r[0] for r in others]}")


def hash_shape(logs_db, portal_lara_db):
    for db, table in ((logs_db, "events"), (portal_lara_db, "portal_learners")):
        bad = int(duck.scalar(db, f"SELECT count(*) FROM {table} WHERE learner_key_hash IS NOT NULL "
                                  f"AND NOT regexp_matches(learner_key_hash, '{HASH_RE}');", readonly=True))
        if bad:
            raise CheckFailed(f"{table}: {bad} learner_key_hash values are not 64 lowercase hex characters")


def leak_sql(table, columns, where=""):
    """Counts UUID-shaped substrings of the table's text that are raw keys.
    Each column is searched on its own, so no row's text is joined into one
    string: a logged document can run to megabytes."""
    texts = [f'"{name}"' if dtype == "VARCHAR" else f'array_to_string("{name}", chr(31))' for name, dtype in columns]
    union = "\n  UNION ALL ".join(f"SELECT unnest(regexp_extract_all({t}, '{keys.UUID_RE}')) AS u FROM \"{table}\"{where}"
                                  for t in texts)
    return f"SELECT count(*) FROM (\n  {union}\n) x WHERE lower(u) IN (SELECT lower(k) FROM scratch.raw_keys);"


def leaks(db_paths, scratch_path, log=None):
    """No text value, list elements included, in any table of any file holds a
    raw secure key. events is searched one source_month at a time, so no
    query covers more than a month of it."""
    scratch = scratch_path.replace("'", "''")
    for db in db_paths:
        has_learners = duck.run(db, "SELECT count(*) FROM duckdb_tables() WHERE table_name = 'portal_learners';",
                                readonly=True)[0][0] != "0"
        if has_learners:
            keys_saved, unmatched_keys, unmatched_hashes = (int(v) for v in duck.run(db,
                f"ATTACH '{scratch}' AS scratch (READ_ONLY);\n"
                "SELECT (SELECT count(*) FROM scratch.raw_keys), "
                "(SELECT count(*) FROM (SELECT h FROM scratch.raw_keys EXCEPT "
                "SELECT learner_key_hash FROM portal_learners)), "
                "(SELECT count(*) FROM (SELECT learner_key_hash FROM portal_learners WHERE learner_key_hash IS NOT NULL "
                "EXCEPT SELECT h FROM scratch.raw_keys));",
                readonly=True)[-1])
            if not keys_saved or unmatched_keys or unmatched_hashes:
                raise CheckFailed(f"raw_keys holds {keys_saved} keys, {unmatched_keys} not hashed in portal_learners, "
                                  f"and portal_learners has {unmatched_hashes} hashes of no saved key, "
                                  "so the leak scan can't be trusted")
        cols = duck.run(db, "SELECT table_name, column_name, data_type FROM duckdb_columns() "
                            "WHERE NOT internal AND data_type IN ('VARCHAR', 'VARCHAR[]') ORDER BY table_name, column_index;",
                        readonly=True)
        by_table = {}
        for table, column, dtype in cols:
            by_table.setdefault(table, []).append((column, dtype))
        for table, columns in by_table.items():
            parts = [("", "")]
            if table == "events":
                months = duck.run(db, "SELECT DISTINCT source_month FROM events ORDER BY 1;", readonly=True)
                parts = [(f" {m[0]}", f" WHERE source_month = '{m[0]}'") for m in months]
            for label, where in parts:
                started = time.monotonic()
                n = int(duck.scalar(db, f"ATTACH '{scratch}' AS scratch (READ_ONLY);\n{leak_sql(table, columns, where)}",
                                    readonly=True))
                if n:
                    raise CheckFailed(f"{table}{label}: {n} values contain a raw learner key")
                if log and label:
                    log("check:leaks", f"{table}{label} clean, {time.monotonic() - started:.0f}s")
