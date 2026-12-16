"""allowlist.json -> MySQL export SELECTs and DuckDB load statements.

allowlist.json is the one place a portal or LARA column is admitted: the
export, the load and the exact-columns check are all generated from it.
Every text value travels base64, so the TSV between MySQL and DuckDB never
holds a tab, newline or backslash from the data.
"""

import json
import os
import re

ALLOWLIST_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "allowlist.json")

TEXT_TRANSFORMS = {"b64", "hmac", "urls", "lara_id:activities", "lara_id:sequences"}
PLAIN_TYPES = {"BIGINT", "BOOLEAN", "TIMESTAMP", "DATE"}
IDENT = re.compile(r"^[a-z_][a-z0-9_]*$")


def load_allowlist(path=ALLOWLIST_PATH):
    with open(path) as fh:
        allowlist = json.load(fh)
    for table, entry in allowlist.items():
        check_ident(table)
        check_ident(entry["source"])
        if entry["db"] not in ("portal", "lara"):
            raise ValueError(f"{table}: unknown db {entry['db']!r}")
        for col in entry["columns"]:
            check_ident(col["name"])
            transform(col)
    return allowlist


def check_ident(name):
    if not IDENT.match(name):
        raise ValueError(f"not a plain identifier: {name!r}")


def transform(col):
    """The column's transport transform: a text transform, or None for a
    number, boolean, date or timestamp that travels plain."""
    if "transform" in col:
        if col["transform"] not in TEXT_TRANSFORMS:
            raise ValueError(f"{col['name']}: unknown transform {col['transform']!r}")
        return col["transform"]
    if col["type"] == "VARCHAR":
        return "b64"
    if col["type"] in PLAIN_TYPES:
        return None
    raise ValueError(f"{col['name']}: type {col['type']} needs a transform")


def tables_for(allowlist, db):
    return [t for t, e in allowlist.items() if e["db"] == db]


def source_expr(col):
    if "expr" in col:
        return col["expr"]
    return f"`{col.get('from', col['name'])}`"


def export_select(entry):
    """The MySQL SELECT for one table: explicit columns, never SELECT *."""
    parts = []
    for col in entry["columns"]:
        expr = source_expr(col)
        if transform(col) is not None:
            expr = f"REPLACE(TO_BASE64({expr}), '\\n', '')"
        parts.append(f"{expr} AS `{col['name']}`")
    sql = f"SELECT {', '.join(parts)} FROM `{entry['source']}`"
    if entry.get("where"):
        sql += f" WHERE {entry['where']}"
    return sql


def tsv_type(col):
    if transform(col) is not None:
        return "VARCHAR"
    if col["type"] == "BOOLEAN":
        return "INTEGER"
    return col["type"]


def load_expr(col):
    name = f'"{col["name"]}"'
    t = transform(col)
    decoded = f"decode(from_base64({name}))"
    if t == "b64":
        return decoded
    if t == "hmac":
        return f"hmac({decoded})"
    if t == "urls":
        return f"list_distinct(regexp_extract_all(replace({decoded}, '\\/', '/'), 'https?://[^\"\\\\\\s]+'))"
    if t and t.startswith("lara_id:"):
        kind = t.split(":", 1)[1]
        return (f"TRY_CAST(regexp_extract(coalesce(TRY(url_decode({decoded})), {decoded}), "
                f"'https?://authoring\\.concord\\.org/(?:api/v1/)?{kind}/(\\d+)', 1) AS BIGINT)")
    if col["type"] == "BOOLEAN":
        return f"{name}::INTEGER::BOOLEAN"
    return name


def read_tsv(entry, tsv_path):
    """The read_csv call that reads one table's export TSV, as every reader of it must."""
    cols = ", ".join(f"'{c['name']}': '{tsv_type(c)}'" for c in entry["columns"])
    path = tsv_path.replace("'", "''")
    return (f"read_csv('{path}', delim = '\\t', quote = '', escape = '', nullstr = 'NULL', header = true, "
            f"auto_detect = false, columns = {{{cols}}})")


def load_sql(table, entry, tsv_path):
    """DuckDB statement creating one output table from its export TSV.
    hmac() must already exist as a TEMP macro in the session."""
    select = ", ".join(f'{load_expr(c)} AS "{c["name"]}"' for c in entry["columns"])
    return f"CREATE TABLE \"{table}\" AS SELECT {select} FROM {read_tsv(entry, tsv_path)};"


def expected_columns(allowlist):
    """{(table, column): duckdb data_type} for the exact-columns check."""
    return {(t, c["name"]): c["type"] for t, e in allowlist.items() for c in e["columns"]}
