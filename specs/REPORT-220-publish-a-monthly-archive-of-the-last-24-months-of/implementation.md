# Implementation Plan: Monthly usage data archive

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-220
**Requirements Spec**: [requirements.md](requirements.md)
**Status**: **Closed**

## Shape of the job

A new top-level directory, `usage-data/`, beside `partitioner/`:

```
usage-data/
  Dockerfile               Debian trixie-slim, DuckDB CLI 2.0.1 (pinned), AWS CLI v2, mariadb client, python3
  template.yml             the stack: Batch, IAM, security group and DB ingress, schedule, SNS failure alert, HMAC secret
  README.md                build, push, deploy, run by hand
  src/
    usage_data.py          entrypoint: window, steps, exit codes
    lib/allowlist.json     portal and LARA tables and columns: the one source for export SQL, load SQL and the exact-columns check
    lib/gen_sql.py         allowlist.json -> MySQL export SELECTs and DuckDB load statements
    lib/mysql_export.py    read-only guard, one consistent-snapshot transaction per table, count + rows
    lib/logs.py            per-month sync, load, load_log
    lib/sessions.py        the sessions table, built in slices from a narrow working table
    lib/checks.py          every pre-upload check
    lib/package.py         manifest, snapshot_info, docs rendering, docs table, verify, upload
    sql/schema.sql         events (the raw log less username and time, learner_key_hash in place of the endpoint) and load_log
    sql/load-month.sql     one month's load transaction, from REPORT-209's load-unit.sql.tmpl
    sql/sessions-events.sql  events reduced to the per-event facts sessions need, with each row's slice
    sql/sessions-slice.sql   one slice of the sessions table
    docs/README.md.tmpl    for people
    docs/DATA-GUIDE.md.tmpl  for Claude and SQL writers
    docs/sample-queries.sql  named sample queries: rendered into the guide and run by the checks
  test/
    fixtures/              tiny Parquet builder, MySQL fixture schema with columns outside the allowlist
    test_*.py              unittest, driving the real code against fixtures
.github/workflows/usage-data.yml   tests on push to usage-data/**, against MySQL 8.0 and 8.4
```

Python 3 (standard library only) drives the DuckDB CLI, the `mysql` client and the AWS CLI through `subprocess`, as REPORT-209's shell scripts did. The run's state lives in `/tmp/usage-data` on Fargate ephemeral storage.

Run order (`usage_data.py`):

1. Resolve the window: `LAST_MONTH=YYYY-MM` if set, else the previous UTC month. 24 months end there. The snapshot date is the run's UTC date.
2. Compute the HMAC pads from `HMAC_KEY` and drop `HMAC_KEY` from the environment passed to children.
3. Portal and LARA exports (first, so they finish around 06:05 UTC), then build `portal-lara.duckdb`, keeping the raw `secure_key` set in an ordinary table of a scratch database file (`/tmp/usage-data/scratch.duckdb`, not a `TEMP` table, which would not outlive the build's `duckdb` process), deleted as soon as the leak check finishes.
4. Logs, month by month, into `logs-24mo.duckdb`.
5. Checks. Any failure raises, the process exits 1, Batch marks the job `FAILED`, and the failure email fires.
6. `snapshot_info` in both databases, manifest, docs, verify, then upload the five files in order under constant names.

## Implementation Plan

### Portal and LARA allowlist, read-only export, and `portal-lara.duckdb` build

**Summary**: The privacy-critical half of the job, testable without AWS. One allowlist file generates both the MySQL export statements and the DuckDB load statements, so there is one place a column is admitted.

**Files affected**:
- `usage-data/src/lib/allowlist.json`: new
- `usage-data/src/lib/gen_sql.py`: new
- `usage-data/src/lib/mysql_export.py`: new
- `usage-data/test/fixtures/mysql-fixture.sql`, `usage-data/test/test_portal_lara.py`: new
- `.github/workflows/usage-data.yml`: new, so every later step's tests run in CI from the first commit (see the last code step for its contents)

**Estimated diff size**: ~450 lines

`allowlist.json` entries, one per output table (four shown in full; the full list follows):

```json
{
  "portal_learners": {
    "db": "portal", "source": "portal_learners",
    "columns": [
      {"name": "id", "type": "BIGINT"},
      {"name": "student_id", "type": "BIGINT"},
      {"name": "offering_id", "type": "BIGINT"},
      {"name": "learner_key_hash", "type": "VARCHAR", "from": "secure_key", "transform": "hmac"},
      {"name": "created_at", "type": "TIMESTAMP"},
      {"name": "updated_at", "type": "TIMESTAMP"}
    ]
  },
  "portal_schools": {
    "db": "portal", "source": "portal_schools",
    "columns": [
      {"name": "id", "type": "BIGINT"},
      {"name": "name", "type": "VARCHAR",
       "expr": "CASE WHEN ncessch IS NOT NULL AND TRIM(ncessch) <> '' THEN name ELSE CONCAT('Portal School ', id) END"},
      {"name": "district_id", "type": "BIGINT"},
      {"name": "state", "type": "VARCHAR"},
      {"name": "zipcode", "type": "VARCHAR"},
      {"name": "ncessch", "type": "VARCHAR"},
      {"name": "country_id", "type": "BIGINT"},
      {"name": "created_at", "type": "TIMESTAMP"},
      {"name": "updated_at", "type": "TIMESTAMP"},
      {"name": "is_internal", "type": "BOOLEAN", "expr": "(LOWER(name) LIKE '%concord consortium%')"}
    ]
  },
  "portal_runs": {
    "db": "portal", "source": "portal_runs",
    "columns": [{"name": "id", "type": "BIGINT"}, {"name": "start_time", "type": "TIMESTAMP"}, {"name": "learner_id", "type": "BIGINT"}]
  },
  "lara_managed_interactives": {
    "db": "lara", "source": "managed_interactives",
    "columns": [
      {"name": "id", "type": "BIGINT"},
      {"name": "library_interactive_id", "type": "BIGINT"},
      {"name": "is_hidden", "type": "BOOLEAN"},
      {"name": "url_fragment", "type": "VARCHAR"},
      {"name": "authored_urls", "type": "VARCHAR[]", "from": "authored_state", "transform": "urls"}
    ]
  }
}
```

The full list is `portal-dump`'s 34 tables (`scripts/2-remove-pii.sql`) with their column lists, less `users.current_sign_in_at` and `last_sign_in_at`, plus `external_activities`' LARA link, `portal_schools.is_internal`, `portal_clazzes.logging`, `portal_learners.learner_key_hash`, `portal_students.is_teacher_preview_student` (BOOLEAN), `portal_teachers.teacher_preview_student_id` (BIGINT), and `roles` (`id`, `title`, `position`) with `roles_users` (`role_id`, `user_id`), both all rows; and REPORT-209's 10 LARA exports (`report-209-sql/hbs/lara-*.sql`, which include `lightweight_activities_sequences`). Every masked name is an `expr` in MySQL syntax, portal and LARA alike, so an unmasked private name never leaves the database: `CASE WHEN public = 1 THEN name ELSE CONCAT('Admin Project ', id) END` for portal projects, `CASE WHEN publication_status = 'published' OR is_official = 1 THEN name ELSE CONCAT('External Activity ', id) END` for `external_activities.name` (portal says `'published'` where LARA says `'public'`), and `CASE WHEN publication_status = 'public' OR is_official = 1 THEN name ELSE CONCAT('Activity ', id) END` for LARA activities (sequences and projects likewise, a project's rule reading its activities and sequences). `CONCAT` because SQLite's `||` is OR in MySQL. `VARCHAR` with no `transform` defaults to `b64`. `favorites` reads `favorites` in the source with the same `favoritable_type = 'ExternalActivity'` filter (the original read the output database by mistake). Output tables keep the source names (`portal_learners`, `lara_activities`), not REPORT-209's `p_`/`l_` prefixes.

For the job itself, `gen_sql.py` produces, per table:

- The export SELECT: each column's `expr`, else its `from`, else its `name`, wrapped as `REPLACE(TO_BASE64(x), '\n', '')` for every text column (`b64`, `hmac`, `urls` and `lara_id` all travel base64; numbers, booleans and timestamps travel plain), aliased to a column name; `FROM <source>`, plus the entry's `where` when it has one (only `favorites`' type filter). Generated, never `SELECT *`.
- The DuckDB load: `read_csv` with explicit `columns` (REPORT-209's `tsv` macro), then `CREATE TABLE <name> AS SELECT <transform(col)> AS <name> ...`, where `b64` is `decode(from_base64(x))`, `hmac` is `hmac(decode(from_base64(x)))`, `urls` is `list_distinct(regexp_extract_all(replace(decode(from_base64(x)), '\/', '/'), 'https?://[^"\\\s]+'))` (extraction from REPORT-209 `lara-model.sql:66`), `lara_id:<kind>` (`kind` is `activities` or `sequences`) is `TRY_CAST(regexp_extract(coalesce(TRY(url_decode(u)), u), '/<kind>/(\d+)', 1) AS BIGINT)` on the decoded full URL (REPORT-209 `portal-model.sql:27`), and `BOOLEAN` is `x::INTEGER::BOOLEAN`.

`external_activities` gains `lara_activity_id` and `lara_sequence_id` (`lara_id:activities` and `lara_id:sequences` entries reading `url`), parsed as REPORT-209's `m_runnables` did. URL columns are exported as stored, as REPORT-209 did: they are authored content, not student data. LARA activities and sequences export `publication_status` and `is_official`; projects are public when any of their activities or sequences is.

`mysql_export.py`:

```python
READ_ONLY_SESSION = "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;"
HEAD = [READ_ONLY_SESSION,
        "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY;"]
FORBIDDEN = re.compile(r"\b(insert|update|delete|replace\s+into|create|drop|alter|truncate|rename|grant|revoke|"
                       r"lock|call|load|handler|set|start|begin|commit|rollback|for\s+share|into\s+(outfile|dumpfile)|"
                       r"sleep)\b|\w*_locks?\s*\(|read\s+write|;|/\*|--|#", re.I)

def guard(select_sql):
    # Only one statement, a SELECT, with no write, lock or session keyword and no comment. REPLACE( is allowed.
    if not re.match(r"^\s*SELECT\s", select_sql, re.I) or FORBIDDEN.search(select_sql.replace("REPLACE(", "")):
        raise RuntimeError("refusing a non read-only export statement")

def export_table(conn, select_sql, tsv_path):
    guard(select_sql)
    script = "\n".join(HEAD + [f"SELECT count(*) AS n FROM ({select_sql}) c;", select_sql + ";", "COMMIT;"])
    # mysql --defaults-file=<temporary file holding only the password, deleted after the call>
    # --batch --skip-reconnect -D portal --ssl --ssl-ca=/app/rds-ca.pem --ssl-verify-server-cert; stdout is
    # "n\n<count>\n<header>\n<rows>". Returns the count; writes the rest to tsv_path.
```

The count and the rows come from one snapshot (verified on MySQL 5.7, 8.0 and 8.4, see requirements Background). The TLS flags come from one function, `client_args(host, port, user)`, used for every connection, with the CA path from `DB_CA_FILE` (default `/app/rds-ca.pem`). Before the first export on each database, the job runs `SHOW SESSION STATUS LIKE 'Ssl_cipher'` in a read-only session and fails if it is empty, then logs the cipher. `--defaults-file` keeps a local option file from adding settings, and `--skip-reconnect` makes a dropped connection fail the export instead of carrying on in a new session outside the snapshot. Checked end to end with throwaway code against the local dev portal database: the wrapper's output split into a count of 35 and a 35-row TSV, `secure_key` traveled base64 and loaded through `hmac(decode(from_base64(x)))` into 35 hex hashes, and the `urls` transform turned `{"url":"https:\/\/a.org\/x?y=1","prompt":"Write about your day"}` into `['https://a.org/x?y=1']`. The check that rows written to DuckDB equal that count runs in `checks.py`. The TSV folder, and each `.raw` file the export writes first, is deleted whether the build succeeds or fails; `portal_learners`' TSV holds raw keys for the length of the build only, on the task's own ephemeral disk. DuckDB's errors quote the values they fail on, and a CSV error repeats the whole row, so an error reading the TSVs is reported as its kind and the file it names only (`portal_lara.run_on_exports`), and every DuckDB and MySQL client error is logged as its first line cut at its first quote, with any UUID removed (`duck.loggable`); DuckDB's full text stays on the exception for code that parses it. So no key or student text reaches the job's log.

Tests (`test_portal_lara.py`, against a MySQL from `MYSQL_TEST_HOST`, a container started by the workflow in CI, `docker run mysql:8.0` or `mysql:8.4` locally):

- The fixture schema gives `portal_learners`, `portal_schools`, `managed_interactives` extra columns (`secure_key`, a `notes` text column, a school `name` containing a person's name) and a learner with a known UUID key. A private LARA activity's name and a public activity's name are in the fixture, and likewise a private and a published portal external activity: each private name must not reach the output, and each public name must. An `authored_state` holding prose and an embedded URL yields that URL in `authored_urls` and none of the prose. After a build, `duckdb_columns()` of the output equals `allowlist.json` exactly, and no output value contains the fixture's `notes` text, school name, `authored_state` prose, or the UUID. Removing a column from the allowlist, or switching the generator to `SELECT *`, fails it.
- `learner_key_hash` for the fixture learner equals Python's `hmac.new(key, uuid, sha256).hexdigest()`.
- `client_args` always includes `--ssl`, `--ssl-verify-server-cert` and `--ssl-ca`, and the cipher check raises on an empty `Ssl_cipher`. The MySQL-backed tests connect through `client_args` with `DB_CA_FILE` pointing at the test server's own CA (CI generates a CA and a server certificate for the container's hostname with `openssl` and starts MySQL with `--ssl-ca`, `--ssl-cert` and `--ssl-key`; checked with throwaway code on 8.4: the right name connected over TLS 1.3, the container's IP failed with ERROR 2026), so verified TLS is exercised end to end, and a run against a certificate for another name fails.
- `guard` refuses `UPDATE x SET a=1`, `SELECT 1; DROP TABLE x`, `SELECT * FROM t FOR UPDATE`, `SELECT * FROM t LOCK IN SHARE MODE`, `SELECT id FROM t FOR SHARE`, `INTO OUTFILE` and `INTO DUMPFILE`, lock functions such as `GET_LOCK(...)`, `SLEEP(...)` and `SELECT 1 /* read write */`, and accepts every statement the generator produces from `allowlist.json`. (A throwaway run of the first version of the regex accepted all 24 of REPORT-209's export statements and refused the first five statements listed. It also refuses a string literal `'set'`, an acceptable false positive.)
- The export count equals the fixture row count, and the generated script puts the count and the rows between `START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY` and `COMMIT`. (Interleaving a second writer between the two statements can't be done deterministically from outside one client invocation, so the snapshot itself is MySQL's guarantee, not a test.)

---

### Log load into `logs-24mo.duckdb`

**Summary**: The raw log, month by month, with the learner key hashed in the INSERT, the username never read, and one month of raw Parquet on disk at a time.

**Files affected**:
- `usage-data/src/sql/schema.sql`, `usage-data/src/sql/load-month.sql`: new, from REPORT-209 `schema.sql` and `load-unit.sql.tmpl`
- `usage-data/src/lib/logs.py`: new
- `usage-data/test/fixtures/make_parquet.py`, `usage-data/test/test_logs.py`: new

**Estimated diff size**: ~400 lines

`schema.sql`: `events` is the raw log (Doug, 2026-12-06): `id`, `session`, `application`, `activity`, `event`, `event_value`, `parameters`, `extras` and `timestamp` as stored, `learner_host` and `learner_key_hash` in place of `run_remote_endpoint`, and `source_month` and `source_file`; no `username`, and no `time` (the client's clock; `timestamp` is the ingester's server-receipt time, `cloud-formation/log-ingester.json`). `load_log (source_month VARCHAR, rows BIGINT, files BIGINT, contributing_files BIGINT, parquet_rows BIGINT, loaded_at TIMESTAMP)`.

`load-month.sql` keeps REPORT-209's transaction shape (placeholders `__GLOB__`, `__MONTH__`, `__NFILES__`, `__RAWDIR__`, and `__UUID__`, filled from `keys.UUID_RE`, the pattern the leak check searches for too): delete the month, insert it, fail unless every file contributed rows, and write `load_log` with an independent `count(*)` over the Parquet. `logs.py` prepends `keys.HMAC_MACRO`, so nothing key-related is stored in the file. The key is `nullif(regexp_extract(run_remote_endpoint, '/([^/?#]+)/?$', 1), '')`; `learner_key_hash` is its `hmac()`, and when the key is UUID-shaped every copy of it inside `activity`, `event_value`, `parameters` and `extras` is replaced by the hash too (numeric endpoint ids are not, since replacing them would rewrite unrelated numbers). `source_file` is stored relative to the raw root (`YYYY/MM/DD/HH/name.parquet`).

`logs.py`, per month, oldest first:

1. `aws s3api list-objects-v2` over `processed_logs_with_id/YYYY/MM/`, keeping only `.parquet` keys, gives the expected file count and bytes.
2. `aws s3 sync` that prefix to `/tmp/usage-data/raw/YYYY/MM/ --only-show-errors`; recount files and bytes; one retry on mismatch, then fail.
3. Fill the template (refusing any unfilled `__X__`), run `duckdb -bail logs-24mo.duckdb < load.sql` with `HMAC_IPAD`/`HMAC_OPAD` in that child's environment only; record seconds.
4. Delete the month's raw directory.

Every DuckDB call goes through `duck.CLI`, which passes `-no-init`, so a local `~/.duckdbrc` can't run SQL or add output, and `-no-agent`: DuckDB 2.0's CLI changes its default output when it sees an AI agent's environment variable (`AI_AGENT`, `CLAUDECODE`), and the job's output should not depend on where it runs.

Every DuckDB session, loads, checks and verification alike, starts with the settings `duck.configure` sets at startup: `temp_directory` at `/tmp/usage-data/duckdb-tmp`, and `memory_limit` from `DUCKDB_MEMORY_LIMIT`, or else 60% of the container's cgroup limit (`/sys/fs/cgroup/memory.max`, then the cgroup v1 file, capped at physical memory), so it follows `TaskSize`. DuckDB's own default, 80%, is too high: the first full dry run on 0.0.3 was killed for memory in the checks, whose read-only sessions had no limit or spill directory, because memory DuckDB does not count (strings decompressed from zstd, regular expression results) carried it past the 32 GB container. Loads also set `preserve_insertion_order = false`, as REPORT-209 did. Threads default to the vCPU count. The job logs the largest child process's peak memory (`getrusage(RUSAGE_CHILDREN)`) after the load, after each check and after packaging.

After the last month, `CHECKPOINT`.

Tests (`test_logs.py`): `make_parquet.py` writes two fixture months with DuckDB (`COPY ... TO`), including an AP row with a UUID endpoint that its `extras` repeats, a `username` of a full name, a CODAP row with a numeric-id endpoint and the same number in its `event_value`, and a row with no endpoint. With the S3 list and sync replaced by local copies, the loader produces: exactly the raw columns less `username` and `time`; hashes equal to Python's `hmac`; the repeated key replaced by its hash and the number left alone; no full name or raw key anywhere; `load_log` rows equal per-month counts; an empty file failing its month without leaving rows; a short copy failing after one retry. `duckdb_functions()` of the output has no `hmac`.

---

### Sessions table

`sessions.build` runs after the load and before the checks, so the leak scan covers the table. It prepends the guide's "Helper macros" block, read from `sample-queries.sql`, so the table follows the definitions the guide gives, and runs `sessions-events.sql` into `sessions-work.duckdb`, a working database beside the logs file that is deleted afterwards: one row per event with a session id, holding `application`, `session`, the timestamp, the learner columns, the per-event `forwarded`, `teacher`, `sage`, `forwarded_codap` and `action` flags, and `slice`, `hash(application, session) % 16`. Then `sessions-slice.sql` runs once per slice (the first `CREATE OR REPLACE TABLE sessions AS`, the rest `INSERT INTO sessions`), computing the idle-gap window and the aggregates for that slice only. Each step logs its time; the end logs the row count and the database size. A NULL `application` is a real value here (the guide counts it as "none (no application name)"), so every comparison that could see one is NULL-safe: `forwarded` is false outside the Activity Player rather than NULL, the gap totals join back with `IS NOT DISTINCT FROM`, and the `teacher`, `sage` and `forwarded_codap` flags are coalesced to false, so a reader's `NOT sage` keeps every session. A session made only of forwarded events has `raw_ms` and `active_ms` of 0, as the guide says. A session's `learner_key_hash` and `learner_host` come from one event: a `learn.concord.org` event's hash when there is one, else the greatest hash and that event's host. Tests (`test_sessions.py`): on varied synthetic events, 1 slice and 7 give the same table, every flag is exercised and none is NULL, a 31-minute gap is dropped from `active_ms`, a session with no application name keeps its own events, `raw_ms` and `active_ms`, a session of only forwarded events has both lengths 0, a session with a production and a staging key takes the production pair, and the check below fails on a deleted, a renamed and a duplicated session and passes when no event has a session.

---

### Pre-upload checks

**Summary**: Every check the story lists, each raising with the month or table that failed.

**Files affected**:
- `usage-data/src/lib/checks.py`: new
- `usage-data/test/test_checks.py`: new

**Estimated diff size**: ~300 lines

- **Log counts.** For each month, `load_log.rows = parquet_rows`, and `contributing_files` equals `files`, the listing's count. (`files` alone can't fail: the template's in-transaction check and `load_log.files` both come from `__NFILES__`.) The month list equals the window's 24 months exactly, and so does the set of `events.source_month` values (a NULL month fails), with each month's events and distinct `source_file` count equal to `rows` and `contributing_files`.
- **Portal and LARA counts.** Each table's `count(*)` in `portal-lara.duckdb` equals the export count.
- **Exact columns.** `SELECT table_name, column_name, data_type FROM duckdb_columns()` of `portal-lara.duckdb` of the main schema equals the set from `allowlist.json`; no other schema, view, index, macro or sequence. (The `docs` table is added at packaging, which repeats this check with `docs` included.)
- **Sessions.** `(application, session)` is unique, and a NULL-safe full join of the events with a session id, grouped by `(application, session)`, against `sessions` finds no pair whose count differs from `n_events` (or that is on one side only).
- **Hash shape.** `learner_key_hash` in `events` and `portal_learners` is NULL or matches `^[0-9a-f]{64}$`.
- **Leaks.** Generated from `duckdb_columns()` over every `VARCHAR` column, and every `VARCHAR[]` column as `array_to_string(col, chr(31))`, of each table in both files. Each column is searched on its own rather than joined into one string per row, since a logged document can run to megabytes, and `events` is searched one `source_month` at a time, with a log line per month (shown for `events`):

  ```sql
  SELECT count(*) FROM (
    SELECT unnest(regexp_extract_all("id", '<UUID pattern>')) AS u FROM "events" WHERE source_month = '2026/11'
    UNION ALL SELECT unnest(regexp_extract_all("session", '<UUID pattern>')) AS u FROM "events" WHERE source_month = '2026/11'
    UNION ALL ...
  ) x
  WHERE lower(u) IN (SELECT lower(k) FROM scratch.raw_keys);
  ```

  `scratch.raw_keys` is the decoded `secure_key` column of the `portal_learners` TSV, distinct as stored, with each key's `hmac()` beside it, an ordinary table in `scratch.duckdb`, written when `portal-lara.duckdb` is built, attached `(READ_ONLY)` by the check, and deleted after it. Must be 0 for every table. Before scanning, the check fails unless `raw_keys` is non-empty and its hashes and `portal_learners`' non-NULL hashes are the same set, so an empty or wrong key table can't make the scan pass. The scan covers UUID-shaped keys of the current portal snapshot; other encodings and deleted learners' keys are out of its reach.

Tests (`test_checks.py`): each check against a fixture built to fail it (a month missing a file, a month whose `contributing_files` falls short of `files`, an extra column, a planted UUID in `extras` and another in an `authored_urls` element, a non-hex hash) raises, and a clean fixture passes. Every test asserts the specific exception, so a check that silently returns can't pass.

---

### Manifest, documentation, archive and upload

**Summary**: What users get: five files under constant names in `s3://cc-alldata/usage-data/`, the two DuckDB files each holding the same `snapshot_info` row, the manifest, and the README and DATA-GUIDE rendered from it, replacing last month's.

**Files affected**:
- `usage-data/src/lib/package.py`: new
- `usage-data/src/docs/README.md.tmpl`, `DATA-GUIDE.md.tmpl`, `sample-queries.sql`: new
- `usage-data/test/test_package.py`: new

**Estimated diff size**: ~500 lines (about half is the two templates)

- `manifest.json`: `{"snapshot_date": "YYYY-MM-DD", "window": {"first_month", "last_month", "months": [...]}, "built_at", "image_tag", "duckdb_version", "files": {name: {"bytes", "sha256"}}, "tables": {file: {table: rows}}, "log_months": {month: {"rows", "files", "parquet_rows"}}, "source_counts": {table: n}}`. `IMAGE_TAG` comes from the image's build argument, and `duckdb_version` from `duckdb --version`. The README's minimum version is derived from `duck.STORAGE_VERSION`, since the storage format, not the writing version, decides which DuckDB can read the files.
- Templates use `string.Template` (`${first_month}`, `${files_table}`, `${sample_queries}` and so on); rendering fails on any unfilled placeholder. Sizes are written in GB with one decimal. The README gives `portal-lara.duckdb`'s size as measured before the `docs` table is added, marked approximate. Its `${checksums_block}` (each database's size and sha256) is filled for the uploaded copy and empty for the copy in the `docs` table, since `portal-lara.duckdb` can't contain its own hash.
- `sample-queries.sql` holds named blocks (`-- name: CODAP v3 sessions per month`), rendered into the guide with their expected-shape note and run by the verification below. Session questions read the shipped `sessions` table (see the Sessions table step), and the fields REPORT-209 extracted at load (CODAP plugins, tile types, Activity Player pages) are shown as SQL over `event`, `event_value`, `parameters` and `extras`, taken from its `load-unit.sql.tmpl`, and portal queries derive active students from `portal_runs` with `portal-model.sql`'s exclusions plus `NOT is_teacher_preview_student` and no `admin` row in `roles_users`, as CTEs. The run derivations, as `CREATE TABLE scratch.<name> AS ...` after `ATTACH 'scratch.duckdb' AS scratch (READ_WRITE)`, are named blocks in `sample-queries.sql` too, so the verification runs them; `(READ_WRITE)` is required because under `duckdb -readonly` a plain `ATTACH` opens read-only and fails on a new file (checked with throwaway code). The first sample counts the last 12 months' sessions from the table, since there is no 12-month file. REPORT-209's other derivations are named blocks too, so analysts copy tested SQL rather than rebuild it: `portal-model.sql`'s `m_runnables` (product and LARA activity per external activity), `m_class_school`, `m_class_teachers`, the internal-account exclusions, and `lara-model.sql`'s state cleanup, `m_ap_resolved` and `m_end_page` (Activity Player completion), and `m_embeds` / `m_embed_keys` (embedded products), the last rewritten to read `authored_urls` in place of `authored_state`.
- Guide content beyond REPORT-209's: portal tables, `portal_runs` included, are all-time while the logs cover 24 months; `learner_key_hash` and the `ATTACH` of `portal-lara.duckdb`; months are UTC (REPORT-209 used Eastern months, so its published figures differ slightly); restricting to the last 12 months; numeric endpoint keys that don't join; join logs to the portal only on `learner_host = 'learn.concord.org'`; a table map of the tables REPORT-209 never exported, and which columns are polymorphic (their meaning set by a `*_type` column); `ncessch` joins to public NCES data (Title I, locale and so on); grant project names are mostly masked, so filter by project id; the internal-account exclusion is approximate; sign-in dates are not exported, and `users.created_at`, `sign_in_count` and `portal_runs.start_time` stand in for them; counts under 10 suppressed before sharing.
- README content: the story's outline as amended in the requirements (the five files; Cyberduck to `cc-alldata/usage-data/`; each database's sha256 against the README; no unpacking). Access contact: a template variable filled from the stack parameter `AccessContact` (passed to the job as `ACCESS_CONTACT`), set to Doug.
- `snapshot_info` (one row: `snapshot_date`, `built_at`, `first_month`, `last_month`, `months`, `image_tag`, `duckdb_version`) is added to both databases first. Then the `docs` table, `CREATE TABLE docs (name VARCHAR, content VARCHAR)` in `portal-lara.duckdb`, with `README.md` less its checksum table, `DATA-GUIDE.md`, and `manifest.json` (its `portal-lara.duckdb` entry carries rows but no size or sha256, since the file can't hold its own hash). Then `CHECKPOINT`, then both DuckDB files' sizes and sha256 go into the final `manifest.json` and the uploaded README's checksum table.
- Output: the five files are moved or written into `/tmp/usage-data/out/` (moves, not copies, to save disk).
- Verify (any failure raises before the upload): the folder holds exactly the five files; both databases hold the same single `snapshot_info` row, dated as the manifest says; `portal-lara.duckdb`'s tables are exactly the allowlist plus `docs` and `snapshot_info`; `duckdb -readonly logs-24mo.duckdb` runs every block in `docs/sample-queries.sql` from a scratch directory holding links to the two files, so the queries' `scratch.duckdb` never lands in the output folder. The "Start here" blocks run first, then each other block in its own session after them, with a log line naming it, its time and the peak child memory, and a failure naming the block.
- Upload: `aws s3 cp --only-show-errors --checksum-algorithm SHA256` each file to `s3://cc-alldata/usage-data/<name>`, in the order `logs-24mo.duckdb`, `portal-lara.duckdb`, `manifest.json`, `DATA-GUIDE.md`, `README.md`, each tried twice.
- Nothing is deleted: each upload replaces last month's object of the same name, and the noncurrent-version lifecycle rule removes the replaced versions after 7 days.

Disk at the peak: `logs-24mo.duckdb` (99.93 GB measured on 2026-12-06, for 133.3 GB of Parquet) and `portal-lara.duckdb`, plus the sessions working table and one slice's spill during the build, or the verification queries' spill afterwards, inside 200 GiB.

Tests (`test_package.py`): rendering leaves no `${` placeholder and shows the fixture's row counts and sizes; a missing value fails rendering; the uploaded README has both databases' sha256 and the `docs` copy doesn't; both files hold the same `snapshot_info` row and stay in the zstd format; verification fails on an extra file, differing `snapshot_info`, a snapshot date other than the manifest's, an extra table, or a sample query naming a missing table; with the S3 call replaced by a recorder, the five files upload in order with their content types, one failure is retried, and a second stops before the later files.

---

### Container image and entrypoint

**Summary**: Ties the steps together and gives the job something to run.

**Files affected**:
- `usage-data/Dockerfile`, `usage-data/.dockerignore`: new
- `usage-data/src/usage_data.py`: new

**Estimated diff size**: ~200 lines

Dockerfile: `debian:trixie-slim` (Debian 13, current stable; the partitioner's `bullseye-slim` is past end of life and needs the archive mirror, as commit 89afcca did for the server; trixie's mariadb 11.8 client authenticates against MySQL 8.4's `caching_sha2_password` over verified TLS and refuses a wrong host name, and the DuckDB 2.0.1 binary runs on it, checked 2026-12-06); `apt-get install` `ca-certificates curl unzip python3 mariadb-client openssl`; DuckDB CLI pinned to `v2.0.1` by release URL (`duckdb-cli-linux-amd64.tar.gz`, since 2.0 ships tarballs) with its sha256 checked (the partitioner uses `latest`, which would change the file format users must open); AWS CLI v2; Amazon's RDS CA bundle fetched at build from `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem` into `/app/rds-ca.pem`, the build failing unless `openssl storeutl -noout -certs` reads at least one certificate from it; `ARG IMAGE_TAG` into `ENV IMAGE_TAG`; `CMD ["python3", "/app/usage_data.py"]`.

`usage_data.py`: reads `HMAC_KEY`, `PORTAL_DB_HOST`, `PORTAL_DB_USER`, `PORTAL_DB_PASSWORD`, `LARA_DB_HOST`, `LARA_DB_USER`, `LARA_DB_PASSWORD`, `ACCESS_CONTACT`, and refuses to start if any is missing; `LAST_MONTH` (default the previous UTC month) and `OUTPUT_PREFIX` (default `s3://cc-alldata/usage-data`) are optional; logs one line per step with seconds and counts, never a secret or a value from the data; exits 1 on any exception with the step name. A `DRY_RUN=1` mode skips the upload, for the first run by hand. The work folder is private (0700); a full run first removes any databases and output a previous run left, and a failed run removes its unverified databases, output, raw Parquet and TSVs, leaving only DuckDB's temp folder. The smoke run deletes its Parquet sample whatever happens, and refuses probe and result names that are published file names. `MODE=smoke` (default `full`) proves the deployed job's access without building the files: the injected secrets, verified TLS with a non-empty `Ssl_cipher` and a read-only snapshot `count(*)` on `portal_schools` and `lightweight_activities`, one Parquet file from the log window read with DuckDB, and a put and delete under the output prefix plus a small JSON of those counts (names from `SMOKE_RESULT_NAME` and `SMOKE_PROBE_NAME`); `FORCE_FAIL=1` then exits 1 to test the failure email. It is built and deployed first, before the export and log steps, so the stack and its permissions are proven before the heavy work.

---

### CloudFormation template, deploy README and CI workflow

**Summary**: The stack and how to deploy and test it.

**Files affected**:
- `usage-data/template.yml`, `usage-data/access.yml`, `usage-data/README.md`: new
- `.github/workflows/usage-data.yml`: add the `cfn-lint` step
- `README.md` (repo root): one line listing `usage-data/` beside `partitioner/`, if the root README lists components

**Estimated diff size**: ~400 lines

`template.yml` resources (names prefixed `report-service-usage-data` / `rsud` so nothing collides with the partitioner's `rsp*` roles):

- Parameters: `ContainerImageUri`, `SubnetIds` (the partitioner's two public subnets), `VpcId`, `PortalDbSecurityGroupId` (`sg-2dfba849`), `LaraDbSecurityGroupId` (`sg-1ffba87b`), `SecretsManagerEndpointSecurityGroupId` (`sg-0287848df20238e7e`), `PortalDbHost` (the cluster writer endpoint, `learn-production-aurora2-cluster.cluster-...`), `LaraDbHost` (`lara-vpc....`; DNS names, since TLS verification checks them), `PortalDbUser` and `LaraDbUser` (defaults `learn_read` and `lara_read`, passed as `PORTAL_DB_USER` and `LARA_DB_USER`), `PortalDbPasswordSecretArn`, `LaraDbPasswordSecretArn`, `FailureEmail`, `AccessContact`, `TaskSize` (`4vCPU-30GB`, `8vCPU-32GB`, `8vCPU-60GB`; default `8vCPU-60GB`), `TriggerSchedule` (default `0 6 1 * ? *`), `JobTimeoutSeconds` (default 18000).
- `HmacKeySecret`: `AWS::SecretsManager::Secret` with `GenerateSecretString` (`PasswordLength: 64`, `ExcludePunctuation: true`), `DeletionPolicy: Retain`, `UpdateReplacePolicy: Retain`, so the key outlives stack updates and deletion and the hash stays stable.
- `JobSecurityGroup` in `VpcId`, egress all; `PortalDbIngress` and `LaraDbIngress`: `AWS::EC2::SecurityGroupIngress` on the database groups, TCP 3306, source `JobSecurityGroup`; `SecretsManagerEndpointIngress`: the same on the VPC's Secrets Manager interface endpoint group (parameter `SecretsManagerEndpointSecurityGroupId`, `sg-0287848df20238e7e`), TCP 443. The endpoint has private DNS, so every secret fetch in the VPC goes to it, public IP or not; without the rule ECS can't inject the secrets and the task never starts (found by the first smoke run, 2026-12-06).
- Execution role: `AmazonECSTaskExecutionRolePolicy`, public ECR read, and `secretsmanager:GetSecretValue` on exactly the three secret ARNs (ECS injects them as environment variables through `ContainerProperties.Secrets`, so no value appears in the template or the job definition).
- Job role: `s3:ListBucket` on `log-ingester-production` with `s3:prefix` like `processed_logs_with_id/*`; `s3:GetObject` on `log-ingester-production/processed_logs_with_id/*`; `s3:PutObject`, `s3:AbortMultipartUpload` and `s3:DeleteObject` (for the smoke run's probe file) on `cc-alldata/usage-data/*`. Nothing else; no `s3:DeleteObjectVersion`, so the job can never remove a version permanently.
- Compute environment (`MaxvCpus: 8`, Fargate, `SubnetIds`, `JobSecurityGroup`), queue, job definition (`EphemeralStorage: 200`, `Timeout.AttemptDurationSeconds: !Ref JobTimeoutSeconds`, `RetryStrategy.Attempts: 1`, `AssignPublicIp: ENABLED` as the partitioner, since the subnets have no NAT), log group `/aws/batch/job/report-service-usage-data` with 90-day retention.
- Schedule rule `report-service-usage-data-schedule` targeting the queue, with its invoke role.
- `FailureTopic` (SNS) with an email subscription to `FailureEmail`, a topic policy letting `events.amazonaws.com` publish, and `FailureRule` matching `source: aws.batch`, `detail-type: Batch Job State Change`, `detail.status: [FAILED]`, `detail.jobQueue: [<queue ARN>]`, with an input transformer giving the job name, id, status reason, and the log group and stream.

`access.yml`: parameter-free; `AWS::IAM::Group` `usage-data` and `AWS::IAM::ManagedPolicy` `AllowReadCcAlldataUsageData` attached to it, with the two statements above. Deployed once as stack `report-service-usage-data-access`; members are added in IAM, not in the template. `cfn-lint` covers it too. The `ListBucket` statement is needed to read the files in place: DuckDB's `ATTACH` over S3 first looks for a `.wal` file, and without `ListBucket` S3 answers the missing key with 403, not 404, and the `ATTACH` fails. The README's Access section says so.

`usage-data/README.md`: the retention rule's JSON and how to merge it; build and push (`public.ecr.aws/w4h7v9o3/concord-consortium/report-service-usage-data:TAG`, the partitioner's flow), create or update the stack, run by hand (`aws batch submit-job` with `LAST_MONTH` and `DRY_RUN` overrides), where logs are, and what a failure email means.

`.github/workflows/usage-data.yml` (created in the first step, `cfn-lint` added here): on push to `usage-data/**` and the workflow file; a matrix over `mysql:8.0` and `mysql:8.4` (production's versions), started by `usage-data/test/start-mysql.sh` in a step (a `services:` container starts before any step can make the certificates): it generates a test CA and a server certificate naming `localhost`, runs the container with port 3306 published on `127.0.0.1:33306`, loads the fixture, and exports the `MYSQL_TEST_*` variables the tests read; install the DuckDB CLI at the version and sha256 the Dockerfile's `ARG` lines pin, read from the Dockerfile so the two can't drift; `python3 -m unittest discover usage-data/test`; `cfn-lint usage-data/template.yml usage-data/access.yml`. The test runner fails, rather than skips, when `MYSQL_TEST_HOST` is unset and `CI` is set, so the MySQL-backed tests can't silently drop out in CI.

---

### Rollout and first-run verification (operations, no code)

**Summary**: Getting from merged code to the first real month. Listed so the order of prerequisites is explicit.

1. Prerequisites in place (see the requirements' Prerequisites): `learn_read`'s password reset and both read users' passwords in the job's two new secrets; the database group owners' approval for the two ingress rules; the public ECR repository `concord-consortium/report-service-usage-data` created.
2. Build and push the image; create the `report-service-usage-data` stack; confirm the SNS subscription email.
3. Run by hand with `LAST_MONTH=2026-11` and `DRY_RUN=1` on a weekend; read the log for per-step times, the largest child process's peak memory and the database size per month.
4. Compare per-month `load_log.rows` with the REPORT-209 archive's `load_log` for 2024/12 to 2026/11 (the archive splits November 2026 into day units, so sum `2026/11/%`), 863,014,502 in total, on a machine that has the archive, attached read-only. Sample-query answers are only required to run, not to match HBS.
5. Rerun without `DRY_RUN`; check that `usage-data/` holds the five files, that they download on a Mac, that each database's sha256 matches the README, and that both attach from S3 with `httpfs` and show the same `snapshot_info`.
6. Add the `usage-data/` lifecycle rule (noncurrent versions expire after 7 days; `AbortIncompleteMultipartUpload` with `DaysAfterInitiation: 7`) to `cc-alldata` by hand: read the current configuration, add the rule beside `archive after 1000 days`, write both back, and read it again to confirm both rules are there. The README records the rule's JSON.
7. Create the `report-service-usage-data-access` stack and add `cdorsey` and Doug to the `usage-data` group.
8. Set `JobTimeoutSeconds` to 18000 on the stack, from the measured run.

How it went (2026-12-08; the requirements' "First production run" has the numbers):

- Steps 1 to 4 ran from 2026-12-05 to 2026-12-07. Three full dry runs failed before one passed: one ran out of disk (fixed by the zstd format), one was killed for memory in the checks (fixed by the 60% memory limit and spill directory on every session, the per-column and per-month leak scan, and the 60 GB task), and one ran out of spill in the guide's Sessions block (fixed by the job building `sessions` in slices). The 0.0.5 dry run passed in 2.54 hours.
- Step 5 on 2026-12-08: the real run published the five files, its counts matched REPORT-209's exactly, and both files attached in place from S3 with matching `snapshot_info`. Doing that found the `ListBucket` requirement above.
- Steps 6 and 7 on 2026-12-08: the rule `usage-data noncurrent versions after 7 days` sits beside the unchanged `archive after 1000 days`; the access stack holds the group and its policy, with `cdorsey` and Doug as members (each in 5 groups, under the limit). The smoke run's `smoke-test.json` was removed.
- Step 8 on 2026-12-08, after the real run: a change set on `JobTimeoutSeconds` alone registered a new job definition revision with the 18,000-second timeout, and CloudFormation moved the schedule rule's target to it, so the 2027-01-01 06:00 UTC run uses it.

## Open Questions

### RESOLVED: Judgment call: Python standard library as the driver, not Node or shell
**Options considered**: Node like the partitioner; bash like REPORT-209.
**Decision**: Python 3 standard library. The job is subprocess orchestration plus JSON, templating, hashing and tests; bash handled REPORT-209 but would be fragile at this size and has no test harness here, and Node adds a package install for nothing the job needs. Python is in the Debian base image and on GitHub runners.

### RESOLVED: Judgment call: one allowlist file generating both export and load SQL
**Options considered**: hand-written `portal-*.sql` and `portal-load.sql` as in REPORT-209, with a separate expected-columns list for the check.
**Decision**: One `allowlist.json`. Hand-written files would put each column in three places (export, load, check list), and a check against a list derived from the same SQL can't fail. The exact-columns check compares the built file to the allowlist, which still catches a generator bug or a stray table.

### RESOLVED: Judgment call: secrets injected by ECS, not fetched by the job
**Options considered**: the job role calling `secretsmanager:GetSecretValue` at run time.
**Decision**: `ContainerProperties.Secrets`, read by the execution role. Values never pass through the job's code or logs, and the job role keeps only S3 access. The story's "read only its own secrets" holds: the execution role's grant names exactly three ARNs.

### RESOLVED: `portal_runs` window
**Decision**: Doug, 2026-12-04: all-time, like every other portal table in the 34-table base and like `portal-dump`. A 24-month window would leave older learners with no runs and make the first school year partial. All-time is about 8.9M rows (production `information_schema`, 2026-12-05) against 1.41M windowed, about 60 MB in DuckDB (a synthetic table of that size). The guide says runs go back further than the logs.

## Self-Review

Roles: Commit Reviewer, Test Writer, Security Engineer, Operator.

### Commit Reviewer

#### RESOLVED: The checks step depended on the packaging step
The post-archive check (sha256, read-only open, sample queries) needs the archive and `docs/sample-queries.sql`, both added in the later packaging step. Moved into the packaging step; the checks step keeps the pre-package checks.

#### RESOLVED: Tests written from the first step ran in CI only from the last
The workflow was in the template step. It now lands with the first step, and the template step adds `cfn-lint`.

### Test Writer

#### RESOLVED: The snapshot-interleave test can't be written
A second writer can't be slotted between two statements of one `mysql` client invocation deterministically. Replaced with an assertion on the generated script's transaction structure.

#### RESOLVED: The guard's test list was ambiguous
Rewritten as five concrete statements, and the regex was run against REPORT-209's 24 real export statements (all accepted) and those five (all refused).

### Security Engineer

#### RESOLVED: The exact-columns check ran before the `docs` table existed
As written it would either fail every run once `docs` was added or be loosened to ignore extra tables. Now the pre-package check compares with the allowlist alone, and packaging repeats it with `docs` included.

### Operator

#### RESOLVED: "75% of the task's memory" had no source
The job has no reliable way to read its Fargate size from Batch, but the container's cgroup limit gives it (verified under `docker --memory=2g`). DuckDB's own default, 80% of that, proved too high in the 0.0.3 dry run, so `duck.configure` sets 60% of the cgroup limit, with `DUCKDB_MEMORY_LIMIT` as an override (see the log load step).
