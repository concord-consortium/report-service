# Monthly usage data archive: 24 months of logs plus an anonymized portal and LARA copy

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-220
**Repo**: https://github.com/concord-consortium/report-service
**Implementation Spec**: [implementation.md](implementation.md)
**Status**: **Closed**

## Overview

A scheduled AWS Batch job builds two DuckDB files on the 1st of every month (the last 24 whole months of logs and an anonymized copy of the portal and LARA tables), checks every count against its source, and uploads them with a manifest, a non-engineer's README and a query guide under constant names in a private S3 prefix, replacing the previous month's files. It turns REPORT-209's one-off, hand-built HBS dataset into a monthly product.

## Project Owner Overview

Answering the HBS usage request took days of engineer time and a temporary server: logs were copied by hand, the portal and LARA databases were exported over personal SSH tunnels, and the result was packaged once. The next funder, grant or product question would need the same work again. This story makes it a job that runs by itself on the 1st of each month and leaves fresh files in Concord's private data bucket, replacing the previous month's.

The files are built for people who are not engineers. Each month comes with step-by-step instructions (download with Cyberduck or the AWS CLI, install DuckDB, ask questions directly or through Claude) and a guide Claude can read to answer questions correctly. The logs are the raw logs less usernames and learner keys, so they hold whatever text apps log; the portal and LARA copy holds no student or teacher names, emails, logins or free text. Logs join to portal classes, schools and offerings through a keyed hash of the learner key. A run whose counts don't match the source uploads nothing, and a failed run sends an email. Access is granted per person through an IAM group, as with the HBS data.

## Background

**The story.** REPORT-220 (Jira, authoritative for scope; rewritten 2026-12-04 with the decisions recorded below) asks for a monthly AWS Batch job, built like the nightly log partitioner, that publishes `logs-24mo.duckdb`, `portal-lara.duckdb`, `manifest.json`, `README.md` and `DATA-GUIDE.md` under constant names in `s3://cc-alldata/usage-data/`, replacing the previous month's files. (It first asked for one dated `.tar.gz`; see the resolved question on the archive layout.) Its AI notes name REPORT-209's SQL and `portal-dump`'s allowlist as the starting points and give the checks, the hashing scheme, the IAM scope and the first-run verification. The story first asked for a 12-month file too, a folder per month, and HBS-matching answers; those were dropped.

**REPORT-209.** The HBS dataset (`s3://cc-alldata/hbs-usage-data/hbs-usage-data-2026-12-03.tar.gz`) was built on a temporary EC2 host. Its SQL lives in global oob `streams/sprint-31-misc/report-209-sql/hbs/` and in the archive's `sql/hbs/`. The pieces this story reuses:

- `schema.sql`: the 27-column `events` allowlist and `load_log (source_month, rows, files, loaded_at)`.
- `load-unit.sql.tmpl`: one transaction per month that deletes and inserts the month, checks that every file contributed rows (`error()` under `duckdb -bail`), and writes a `load_log` row. URLs are reduced to hosts and known parameters; raw `parameters` and `extras` never reach the table.
- `portal-*.sql` and `lara-*.sql`: one read-only export per table (`SET SESSION TRANSACTION READ ONLY;` first), with free text base64-encoded out of MySQL and decoded in DuckDB (`portal-load.sql`, `lara-load.sql`).
- `export.sh`'s `ro()` check, which refuses any export file that isn't provably read-only.
- The archive's `DATA-GUIDE.md` (definitions, table map, 11 sample queries) and `README.md`.

**What the REPORT-209 host notes found** (global oob `marvin/handoffs/REPORT-220-files/report-209-server-notes.md`, gathered 2026-12-04 from the still-running host). Several of them contradict the story's AI notes; each conflict is an open question below rather than a silent choice:

- The story's verification count, 903,687,174, is every row in the archive's `events`, including November 2024, the 2024-10-31 edge hours and 2026-12-01 hours 00 to 11. The folders for December 2024 to November 2026 hold **863,014,502 rows in 819,147 files**; by server timestamp in that UTC window it is 863,014,082. Firehose files land by arrival hour, so a closed month's folder never gains late files (checked on 2024/12, 2026/10 and 2026/11).
- REPORT-209's published numbers (CODAP 24-month sessions 5,716,892; 2025-26 active students 99,414) use a **US Eastern** window and the derived `m_*` tables, which the story puts out of scope. (Resolved: the files don't need to reproduce them.)
- `username` was never loaded; Activity Player's `username` is the student's full name.
- The portal export was 13 id-only tables (plus 2 cohort tables), not `portal-dump`'s 34-table allowlist.
- The LARA exports carry activity, sequence and project names, `authored_state`, `url_fragment` and `url`.
- `learn-production-aurora2-cluster` has one instance, so its reader endpoint resolves to the writer. Both databases are writable primaries. The portal exports ran as the admin user because `learn_read`'s password was never found.
- The tunnel route through the bastion isn't documented, and the REPORT-209 host had no route to either database.
- `httpfs` was never tried: REPORT-209 copied the Parquet to disk with `aws s3 sync`. Month-sized loads at `memory_limit = '24GB'` with 4 threads never ran out of memory; one 24-month query over raw Parquet did.

**The pattern to follow.** `partitioner/` in this repo: a Dockerfile (Debian, DuckDB CLI, AWS CLI v2, Node), `src/index.js`, and `template.yml`, a self-contained stack with its own Batch compute environment, queue, job definition, job role, execution role, log group (`/aws/batch/job/report-service-partitioner`) and EventBridge schedule rule (`report-service-partitioner-schedule`). Its image is on public ECR (`public.ecr.aws/w4h7v9o3/concord-consortium/report-service-partitioner:TAG`), and `partitioner/README.md` documents the build and the stack update. It has no tests and no CI workflow.

**What was checked while writing this spec** (2026-12-04, read only):

- Production network: the partitioner stack runs in `subnet-0b6a86fb40289fe47` and `subnet-0f6cf711b2389abab` (public, `vpc-9c9714f9`) with security group `sg-0499d3304790241e8`. The portal cluster (security group `nextgen.db`, `sg-2dfba849`) and `lara-vpc` (`lara.db`, `sg-1ffba87b`) are in the same VPC. Neither database security group admits the partitioner's group on 3306 today. `portal-ecs.yml` and `lara-ecs.yml` in the cloud-formation repo grant their apps access with an `AWS::EC2::SecurityGroupIngress` resource on the database security group, which is the shape this job would use too.
- Secrets Manager has `AthenaJdbcFederation/Production/RDS/LARA` and no portal read-only secret.
- IAM: group `hbs-usage-data` (1 member) with managed policy `AllowReadCcAlldataHbsUsageData` (`s3:ListBucket` on `cc-alldata` with `s3:prefix` like `hbs-usage-data` or `hbs-usage-data/*`, and `s3:GetObject` on `cc-alldata/hbs-usage-data/*`).
- `cc-alldata` has versioning enabled and one lifecycle rule, Deep Archive after 1,000 days, so a replaced or deleted month is kept as a noncurrent version.
- DuckDB (1.5.5 and 2.0.1) has `sha256` but no HMAC function. HMAC-SHA256 computed in SQL from the key's precomputed inner and outer pads, `sha256(unhex(opad) || unhex(sha256(unhex(ipad) || encode(msg))))`, matched Python's `hmac` byte for byte (throwaway test).
- Production runs Aurora MySQL 8.0.42 (portal, Aurora 3.10.3) and MySQL 8.4.8 (LARA). On MySQL 5.7 (the local portal database), 8.0 and 8.4 (throwaway containers, 2026-12-05), `SET SESSION TRANSACTION READ ONLY; START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY;` returned a `count(*)` and the rows from one snapshot in one session, and refused an `UPDATE` even as root; on 8.0 and 8.4 a row inserted by another session between the count and the rows was not seen by either. Debian bookworm's `mariadb-client` 10.11 connects to both with MySQL 8's default `caching_sha2_password`, over TLS (ERROR 1792).
- DuckDB's `mysql` extension: an `ATTACH ... (TYPE mysql, READ_ONLY)` connection still reports `@@session.transaction_read_only = 0` on the MySQL side, and `mysql_execute` (needed to set it) is refused on a read-only attach. It can't give the read-only session or the same-transaction count the story requires, so the export uses the `mysql` client as REPORT-209 did.
- Both databases (not publicly accessible, both in `vpc-9c9714f9`) present `rds-ca-rsa2048-g1` certificates that verify against `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem` and name their endpoints (the portal certificate covers the instance, cluster and `cluster-ro` endpoints); both expire mid-2027 and RDS renews them under the same CA. Bookworm's `mariadb` client with `--ssl --ssl-ca=<bundle> --ssl-verify-server-cert` connected to both over TLS 1.3 (through a tunnel, with the endpoint names mapped to it), and refused a connection whose name wasn't on the certificate (ERROR 2026).
- Every table and column the spec reads exists in production (`information_schema`, 2026-12-05): `portal-dump`'s 34 portal tables plus the added columns (`ncessch`, `public`, `logging`, `secure_key`, `url`, `favoritable_type`), and REPORT-209's 10 LARA tables plus `publication_status` and `is_official`. Checked the same way on 2026-12-05: `roles`, `roles_users`, `portal_students.is_teacher_preview_student`, `portal_teachers.teacher_preview_student_id`, and `external_activities.name`, `publication_status` and `is_official`. Production roles: `admin` 32 users, `author` 240, `member` 1.62M, `guest` 2; 10 preview students so far. Approximate sizes: the portal tables hold about 19.6M rows in 2.5 GB on disk (largest: `report_learners` 1.05 GB, `users` 437 MB, `portal_runs` 351 MB, `portal_learners` 317 MB); the LARA tables about 1.6M rows in 0.34 GB (`managed_interactives` 198 MB).
- Portal secure keys are random UUIDs (`rigse` `Portal::Learner`, `default_value_for :secure_key`), and `run_remote_endpoint` ends in the key, or in the numeric learner id for a learner with no key.

## Requirements

### Schedule and window

- An EventBridge rule submits the job at `cron(0 6 1 * ? *)` (06:00 UTC on the 1st: 1am EST, 2am EDT).
- The window is whole UTC months, selected by S3 folder (`processed_logs_with_id/YYYY/MM/`). A run on the 1st of month M covers months M-24 to M-1.
- The job also runs by hand with an explicit last month (an environment variable or argument), so the first run can target the window ending November 2026.
- A dry-run mode builds and checks everything but uploads nothing, for the first run.
- Database reads happen before 8am Eastern. The job reads the databases before the logs, so a slow log load can't push the reads into school hours.

### Log files

- `logs-24mo.duckdb` holds an `events` table that is the raw log (Doug, 2026-12-06: the point is to give Concord staff the raw logs, not REPORT-209's extracted HBS fields): every column of `processed_logs_with_id` as stored (`id`, `session`, `application`, `activity`, `event`, `event_value`, `parameters`, `extras`, `timestamp`) except `username`, which is dropped, `time`, the client's clock (the ingester's `timestamp`, server receipt in milliseconds, is kept), and `run_remote_endpoint`, which becomes `learner_host` and `learner_key_hash`. It is loaded one month per transaction from the month's Parquet, and a `load_log` row per month (`source_month`, `rows`, `files`, `loaded_at`), where `files` is the listing's count. `events` has no column naming the month or file a row came from (Doug, 2026-12-08: a dump adds no columns); month filters use `timestamp`. A failed month leaves no partial rows.
- `learner_key_hash` is the HMAC-SHA256 of the last path segment of `run_remote_endpoint`, as lowercase hex, and `learner_host` its host. Where a row repeats its own UUID key inside `activity`, `event_value`, `parameters` or `extras`, that copy is replaced by the same hash. No raw key is written anywhere, including temp files that survive the run.
- `username` and `time` are not loaded.
- Each month is copied with `aws s3 sync`, checked against the listing's file count and bytes, loaded, and deleted before the next month, so at most one month of raw Parquet is ever on disk.
- The free-text columns (`activity`, which for CODAP is the document title, `event_value`, `parameters`, `extras`) are kept as logged, so the archive holds whatever text apps log; it is internal data for Concord staff.

### Portal and LARA file

- `portal-lara.duckdb` holds portal tables and LARA authored-content tables, each written with an explicit column list (never `SELECT *`), so a new source column can't reach the output.
- Names and titles: LARA activity, sequence and project names and titles are kept only for items that are `public` or `is_official` (projects: when any of their activities or sequences is), and are otherwise replaced by `Activity <id>`, `Sequence <id>`, `Project <id>`. Portal names follow `2-remove-pii.sql`'s masking (school names only with an NCES id; non-public project, cohort and collection names masked).
- URLs (`external_activities.url`, library interactives' `base_url`, MW interactives' `url`, managed interactives' `url_fragment`) are exported as stored, as REPORT-209 did: they are authored content, not student data, and the archive stays inside Concord (Doug, 2026-12-05). `external_activities` also carries the parsed `lara_activity_id` and `lara_sequence_id`. `authored_state` never reaches the file; the URLs embedded in it arrive as `authored_urls`.
- Portal tables: the 34 tables of `portal-dump`'s `2-remove-pii.sql`, with its column lists, minus `users.current_sign_in_at` and `users.last_sign_in_at`, plus `external_activities`' link to LARA, `portal_schools.is_internal`, `portal_clazzes.logging`, `portal_learners.learner_key_hash`, and the teacher preview student columns `portal_students.is_teacher_preview_student` and `portal_teachers.teacher_preview_student_id` (portal v2.32.0; Doug, 2026-12-05), and `external_activities.name`, masked like LARA names: kept when `publication_status = 'published'` or `is_official = 1`, otherwise `External Activity <id>` (Doug, 2026-12-05), and the role tables `roles` (`id`, `title`, `position`) and `roles_users` (`role_id`, `user_id`), so the guide can exclude staff accounts directly (Doug, 2026-12-05; a staff email-domain flag was rejected as a new derived field from a dropped column). Its name masking (non-public project, cohort and collection names replaced by `<kind> <id>`) is kept, done in MySQL syntax. Every portal table is all-time, `portal_runs` included (Doug, 2026-12-04), not cut to the log window. LARA tables: REPORT-209's 10 exports (which include `lightweight_activities_sequences`). Which name, URL and text columns are allowed is set by the open question on free text.
- `portal_learners` carries `learner_key_hash` (the same HMAC of `secure_key`) and never `secure_key`.
- Every database session is read-only: the export SQL starts with `SET SESSION TRANSACTION READ ONLY;`, and each table is read in one `START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY` transaction. The job sends only the SELECTs it generates from the allowlist.
- The job reads as `learn_read` on the portal database and `lara_read` on LARA, each with `SELECT ON portal.*` (both databases name their schema `portal`) and nothing else, and each password in a new secret of the job's own. Neither user has a known consumer (see the credentials decision), so they stay general-purpose read-only users rather than job-specific ones; what the job reads is limited by `allowlist.json`, the exact-columns check and the leak scan, not by grants. The admin user is never used.
- No LARA runs or answers.

### Anonymization (the acceptance criterion: no usernames, emails or learner keys in either file, and no student or teacher names or free text in the portal and LARA file)

- The HMAC key is a secret in Secrets Manager, stable from month to month, never logged, never passed on a command line, and never written to disk or into any output.
- Secrets reach the job as environment variables injected by ECS from Secrets Manager (the job definition's `Secrets`), read by the execution role and scoped to exactly the job's three secrets. The job role holds only its S3 permissions. This is how the story's "secrets come in at run time" is met.
- Logs join to `portal_learners` through `learner_key_hash`, and from there to offerings, classes, courses and schools by integer id, in every file and across months.
- Integer ids (users, students, teachers, classes, offerings, schools) are kept.
- School names are kept only for schools with an NCES id, as in `2-remove-pii.sql`; other schools become `Portal School <id>`. The internal-school flag is computed in MySQL from the unmasked name, as REPORT-209's `portal-schools.sql` does, so a masked school is still flagged.

### Checks before upload (any failure uploads nothing)

The checks are on the job's own copy and build, not on the data's content (Doug, 2026-12-08; see the resolved question on checks):

- Each MySQL session reports an `Ssl_cipher`, besides the client's certificate verification.
- Each month's local copy has the S3 listing's file count and total bytes (one retry), and the listing is not empty.
- Every `(application, session)` in `events` is one `sessions` row whose `n_events` matches, with no other rows.
- The README and DATA-GUIDE templates leave no placeholder unfilled.
- Every sample query in the guide is run on the finished files; a failing query is logged, not fatal.
- Both databases carry the same `snapshot_info` row, `portal-lara.duckdb` holds exactly the allowlisted tables plus `docs` and `snapshot_info`, and DuckDB opens `logs-24mo.duckdb` read-only, with `portal-lara.duckdb` attached read-only, and runs every sample query in `DATA-GUIDE.md` without error, each block in its own session after the "Start here" blocks, as a reader runs them.
- The `sessions` table accounts for every event with a session id exactly once (its `n_events` sum to that count), and no (application, session) appears twice.
- Any failed check exits non-zero, so the job ends `FAILED` and the failure email fires.

### Output

- Each run publishes five files under constant names in `s3://cc-alldata/usage-data/`: `logs-24mo.duckdb`, `portal-lara.duckdb`, `manifest.json`, `DATA-GUIDE.md` and `README.md`, replacing last month's (Doug, 2026-12-06; see the resolved question on the archive layout). Both database files hold a `snapshot_info` table (`snapshot_date`, `built_at`, `first_month`, `last_month`, `months`, `image_tag`, `duckdb_version`), the same row in both, so a script attaching them in place can tell which snapshot it has and that the two match. Both are written by DuckDB 2.0.1 in the `v1.5.0` storage format with strings compressed with zstd, so DuckDB 1.5.0 or later reads them, and the README gives 1.5.0 as the minimum.
- `logs-24mo.duckdb` also holds `sessions`, one row per (application, session) with the guide's definitions: month of the first event, product, event counts, `raw_ms` and `active_ms`, the learner columns, and the `teacher`, `sage`, `forwarded_codap` and `interacted` flags (the first three true or false, never NULL; `interacted` NULL outside CODAP, as the guide says). A session with no application name is measured like any other. The guide documents every column.
- The uploaded `README.md` gives both database files' size and sha256; the copy in the `docs` table omits that table, which `portal-lara.duckdb` can't hold for itself.
- Upload order: `logs-24mo.duckdb`, `portal-lara.duckdb`, `manifest.json`, `DATA-GUIDE.md`, `README.md`, each with an S3 SHA-256 checksum and tried twice. A run that fails before the upload changes nothing. A failure on `portal-lara.duckdb` leaves the two databases' `snapshot_info` rows different, which the guide's opening block checks and stops on; a failure on a later file leaves last month's docs, whose checksums name the old databases; the bucket's 7-day version history allows a restore.
- A rerun replaces the five files. The bucket's versioning keeps the replaced copies until the noncurrent-version rule clears them, 7 days later (see Prerequisites).
- No 12-month file (Doug, 2026-12-04): everyone downloads the whole archive, so a second file of 42% of the rows would only add size. The DATA-GUIDE shows how to restrict to the last 12 months with a `timestamp` filter.
- `manifest.json` holds the window, the run time and snapshot date, the image tag, row counts per table and per log month (rows and files listed), and each other file's size and sha256.
- `README.md` and `DATA-GUIDE.md` are generated from templates filled from the manifest (window, file names, sizes, row counts), so no number in them is typed by hand.
- `portal-lara.duckdb` contains a `docs` table (`name`, `content`) holding `README.md`, `DATA-GUIDE.md` and `manifest.json`. The sha256 values of that file itself can't be inside it, so the embedded manifest omits `portal-lara.duckdb`'s own hash.
- `README.md` follows the story's outline for a non-engineer on a Mac or Windows laptop: what the two files hold and which questions each answers, their sizes and the months they cover; downloading with Cyberduck (connect with an access key, then *Go > Go to Folder...* to `cc-alldata/usage-data/`, since the bucket root isn't listable) and with the AWS CLI; checking each database file's sha256 against the README (`shasum -a 256` on a Mac, `certutil -hashfile` on Windows); the disk space needed; installing DuckDB and opening a file read-only, with one example query; using Claude Desktop or Claude Code with `DATA-GUIDE.md`, with two or three example questions; who to ask for access (Doug), and that the data stays on Concord machines.
- `DATA-GUIDE.md` is adapted from REPORT-209's for these tables: tables and columns, definitions (session, active student, school year), how the files join through `learner_key_hash`, gotchas, and tested sample queries. It shows how to derive active-student counts in SQL; sessions ship as a table (see the resolved question on the sessions table); its internal-account exclusion adds users holding the `admin` role to the internal-school flag, and says the result is still approximate (production has no `manager` or `researcher` role rows, and `author` is held by people outside Concord too); its active-student definition excludes teacher preview students (`is_teacher_preview_student`), as report-service's own reports do, since each teacher who previews as a student gets a separate user the teacher exclusion can't catch. Its SQL works on files opened read-only (CTEs, `TEMP` tables, or a scratch database attached with `(READ_WRITE)`, since under `duckdb -readonly` a plain `ATTACH` is read-only too and fails on a new file), shows how to `ATTACH` `portal-lara.duckdb` next to the logs file and how to restrict queries to the last 12 months, and warns that counts under 10 must be suppressed before a result leaves Concord, as REPORT-209's `suppress.py` did.

### Infrastructure (a new directory beside `partitioner/`, with its own stack)

- The DuckDB version is pinned in the image (not `latest`), and the README states the minimum DuckDB version needed to open the files.
- Its own Dockerfile, CloudFormation template, Batch compute environment, queue and job definition, job role, log group and schedule rule, modeled on `partitioner/template.yml`. Every named resource gets a name of its own: the partitioner hard-codes IAM role names such as `rspBatchJobRole`, which are unique per account, so a copied template would collide.
- Fargate task of 8 vCPU and 60 GB with 200 GiB ephemeral storage: a run on 32 GB was killed for memory, and the full dry run on 60 GB peaked at 41.4 GB in its largest process.
- A Batch job timeout of 5 hours, about twice the full dry run's 2.54 hours.
- The job role may only: list and get under `log-ingester-production/processed_logs_with_id/*`; put, abort a multipart upload, and delete under `cc-alldata/usage-data/*` (delete only for the smoke run's probe file). The execution role reads exactly the job's three secrets (the HMAC key and the two database passwords).
- Network: the job runs in subnets of `vpc-9c9714f9` with its own security group, which the portal and LARA database security groups admit on 3306.
- Every database connection uses TLS with the server certificate verified against Amazon's RDS CA bundle and the endpoint's hostname, so an unencrypted connection, or one to the wrong server, fails instead of reading. The databases don't require TLS themselves (default parameter groups), so the client enforces it. The job connects by DNS endpoint (the portal cluster's writer endpoint, the LARA instance endpoint), never by IP.
- A failed or timed-out job publishes to an SNS topic with an email subscription, through an EventBridge rule on the Batch job state change to `FAILED`, filtered to this job's queue so other Batch jobs in the account don't trigger it.

### Access

- Group `usage-data` and managed policy `AllowReadCcAlldataUsageData`, defined in `usage-data/access.yml` and deployed as their own stack, separate from the job's: `s3:ListBucket` on `cc-alldata` with `s3:prefix` like `usage-data` or `usage-data/*`, and `s3:GetObject` on `cc-alldata/usage-data/*`, mirroring `AllowReadCcAlldataHbsUsageData`. Members are added in IAM, starting with `cdorsey` and Doug. A user at IAM's 10-group limit gets the same policy attached directly. The README names Doug as the person to ask.
- Reading the files in place over S3 (DuckDB `ATTACH 's3://...'`) needs the prefix-limited `s3:ListBucket` statement as well as `s3:GetObject`: DuckDB first looks for the database's `.wal` file, and without `ListBucket` S3 answers that missing key with 403 instead of 404, so the `ATTACH` fails (checked 2026-12-08 with credentials limited to each permission set).

### Verification and tests

- A fixture test, runnable locally and in CI, shows that: a portal column missing from the allowlist does not reach `portal-lara.duckdb`; a log row's key comes out hashed and joins to the matching `portal_learners` row; and no raw key or username reaches either file. Each assertion fails if the code it guards is removed.
- The first run is started by hand for the window ending November 2026, and its per-month event counts are compared with the REPORT-209 archive's `load_log` (863,014,502 in total). Sample-query answers are not compared with the HBS report.

### First production run (2026-12-08)

- Batch job `3d5ca9a7-e33a-4323-9b67-e9dde9a99c2e`, image 0.0.5, 8 vCPU and 60 GB, window 2024/12 to 2026/11, run by hand on Doug's go. 2 hours 32 minutes in all: portal and LARA export and load 47 seconds, logs 1 hour 54 minutes, sessions table 12 minutes, checks 12 minutes (the leak scan, since removed, 11 of them), packaging 6 minutes, sample-query verification 22 seconds, upload 6 minutes. The largest child process peaked at 9.9 GB during the loads and 41.2 GB in the sessions build.
- Every check passed, and all 19 sample-query blocks ran. `events` holds 863,014,502 rows from 819,147 files, every month equal to its Parquet count and the total equal to REPORT-209's `load_log`; `sessions` holds 9,769,887 rows. `logs-24mo.duckdb` is 100.68 GB and `portal-lara.duckdb` 0.45 GB.
- Attached in place from S3 with DuckDB 2.0.1 and the reader policy's permissions: both files attached in about 4 seconds, their `snapshot_info` rows matched, and the counts above read back.
- Afterwards the job timeout was set to 5 hours (a new job definition revision, which the schedule rule now targets for 06:00 UTC on 2027-01-01), the lifecycle rule and the access stack were added (see Prerequisites and Access), and the smoke run's `smoke-test.json` was removed from `usage-data/`.

## Technical Notes

- **REPORT-209 sources.** global oob `streams/sprint-31-misc/report-209-sql/hbs/`: `schema.sql`, `load-unit.sql.tmpl`, `load-all.sh`, `portal-*.sql`, `lara-*.sql`, `portal-load.sql`, `lara-load.sql`, `logs-model.sql`, `portal-model.sql`, `lara-model.sql`, and `../export.sh`. Copy what is needed into this repo; the job must not depend on oob. Never start from the archive's database files: they hold raw learner keys and CODAP document titles.
- **Measured costs** (4 vCPU, 32 GiB, local disk): S3 copy of 24 months 91 min (125 GB, 804,796 files); load 48 min (2.5 to 3.3 s per million rows); portal export 1 min 50 s (`portal_learners` 2.63M rows in 51 s); LARA export 1 min (`managed_interactives` 172 MB with `authored_state`); single-threaded `tar czf` 24 min for 29.8 GB to 12.5 GB; `COPY FROM DATABASE` compaction saved only 4%. Month sizes 0.8 GB (July) to 12.3 GB (February); rows 4.6M to 65M per month.
- **Edges.** A folder can hold events up to about a minute past its last hour (`2026/11/30` runs to 2026-12-01 00:00:46 UTC); over 24 months the folder window and the timestamp window differ by 420 rows. Learner keys arrive asynchronously in CODAP-in-portal sessions, so a session's first rows may lack one. A window starting in December makes the first school year partial. The NGSS assessment portal was separate until 2026-05-14. CODAP v3 is in production logs from late May 2026. CLUE reaches production logs only for learn.concord.org users.
- **Numeric endpoint keys.** A learner with no `secure_key` has an endpoint ending in its integer id. The job hashes whatever the last segment is; such rows won't join through `learner_key_hash` (the portal side hashes `secure_key`). The DATA-GUIDE notes it.
- **MySQL output.** `mysql --batch` writes a header row, `NULL` as the literal `NULL`, and no escaping, so every text or URL column is exported as `REPLACE(TO_BASE64(col), '\n', '')` and decoded in DuckDB. Wrap `url_decode` in `TRY`.
- **Fargate sizes.** 8 vCPU allows 16 to 60 GB in 4 GB steps; ephemeral storage tops out at 200 GiB.
- **Disk budget without raw Parquet:** the window is 133.3 GB of Parquet (measured 2026-12-06), so the logs file is about 135 GB in the zstd format, plus the portal file, one month's raw copy (at most 12.4 GB) and DuckDB spill, inside the 200 GiB maximum. No archive or unpacked copy is made.
- **No `.tar.gz`:** the zstd-compressed files gain almost nothing from gzip, and an archive would need a second and third copy on disk for packing and verifying, and twice the disk on every user's machine to unpack.
- **Checked by throwaway code (2026-12-04).** REPORT-209's `load-unit.sql.tmpl` with `learner_key` wrapped in an HMAC macro loaded a fixture Parquet, passed its file check, and produced the same hashes as Python's `hmac` for a UUID key and a numeric-id key; the AP URL's `token` never reached `events`. The macro must be `CREATE TEMP MACRO`: a plain `CREATE MACRO` is stored in the database file. The leak check, generated from `duckdb_columns()` over every `VARCHAR` column of `events`, found 0 leaks on clean rows and caught both a key planted as a column value and one embedded in a URL.

## Prerequisites (actions by people, before the first production run)

- `learn_read`'s password reset by Doug and stored in a new secret; `lara_read`'s existing password stored in a second new secret, so rotating the Athena federation secret can't break the job.
- Approval from the owner of `nextgen.db` (`sg-2dfba849`) and `lara.db` (`sg-1ffba87b`) for the stack's 3306 ingress rules, and of `AccessSecretsManager` (`sg-0287848df20238e7e`, the VPC's Secrets Manager endpoint) for its 443 rule (Doug, 2026-12-06).
- The public ECR repository `concord-consortium/report-service-usage-data`.
- IAM rights, for whoever creates the stack, to create roles, a secret, a security group, and ingress on the database groups.
- Doug's address as the stack's `FailureEmail`, and Doug confirming the SNS subscription.
- The first production run on a weekend (Doug, 2026-12-04), outside school hours, since the database reads go to the writer instance.
- A lifecycle rule on `cc-alldata` for prefix `usage-data/`: expire noncurrent versions after 7 days, so archives the job replaces or deletes are really removed (and recoverable for a week), and abort incomplete multipart uploads after 7 days, so a run killed mid-upload leaves no hidden parts. It's added by hand, keeping the existing `archive after 1000 days` rule in the same configuration. Added 2026-12-08 as rule `usage-data noncurrent versions after 7 days`, the JSON `usage-data/README.md` records, beside the unchanged `archive after 1000 days` rule.

## Out of Scope

- REPORT-209's other derived tables (per-app aggregates, the catalog mapping); the guide shows how to derive them. `sessions` is the one derived table shipped.
- Fields extracted from the raw log columns (REPORT-209's plugin, tile and page fields); the guide shows how to extract them in SQL.
- LARA runs and answers, report-service Firestore, CLUE documents, and any other source.
- Dashboards or published statistics.
- Changes to the log ingester or the partitioner.
- Creating the read-only database users, resetting passwords, and editing the database security groups by hand: these are prerequisites (see Prerequisites); the template owns the ingress rules.

## Open Questions

### RESOLVED: Doug: no HBS match
**Context**: The acceptance criterion asked for sample answers that match the HBS report for December 2024 to November 2026. REPORT-209's numbers use a US Eastern window and its derived tables; on the REPORT-209 host (read-only, 2026-12-04) a UTC window moves the CODAP 24-month count from 5,716,892 to about 5,713,565 (-3,552 at the end, +225 at the start).
**Decision**: Doug, 2026-12-04: there is no need to match the HBS data. The files are a dump of the portal and LARA databases plus the logs, for other people's future analysis. Windows stay UTC by folder, the guide's sample queries are tested for running correctly on the files, not for reproducing HBS figures, and nothing is compared with the archive beyond the per-month event counts. The story was updated to match (2026-12-04).

### RESOLVED: The verification count is 863,014,502, not 903,687,174
**Context**: The story's 903,687,174 is the archive's whole `events` table, which also holds November 2024 (39,183,304 rows), 2024-10-31 16:00 to 23:00 UTC (1,135,170) and 2026-12-01 00:00 to 11:00 UTC (354,198). The December 2024 to November 2026 folders total 863,014,502 rows in 819,147 files; by server timestamp in the UTC window it's 863,014,082. Today's listing shows no files added to closed months since REPORT-209 copied them, because Firehose files by arrival hour, so the story's "rows that arrived after the December 1 pull" caveat doesn't apply.
**Options considered**:
- A) Verify against 863,014,502 by folder, per month against the archive's `load_log`, with no late-arrival allowance.
- B) Verify against the timestamp window (863,014,082) and filter `events` by timestamp instead of folder.

**Recommendation**: A, and update the story's AI notes.

**Decision**: A. Rechecked 2026-12-04 on the REPORT-209 host (read-only): the archive's `load_log` for `source_month` 2024/12 to 2026/11 sums to 863,014,502 rows from 819,147 files. Verify per month against those rows, with no late-arrival allowance. The story's AI notes were corrected (2026-12-04).

### RESOLVED: Doug: which portal shape, the 34-table `2-remove-pii.sql` allowlist or REPORT-209's id-only exports?
**Context**: The story names `portal-dump`'s allowlist as the starting point, but the DATA-GUIDE's tables and sample queries assume REPORT-209's 13 id-only exports (`portal-clazzes`, `-courses`, `-countries`, `-external-activities`, `-learners`, `-offerings`, `-runs`, `-school-memberships`, `-schools`, `-students`, `-teacher-clazzes`, `-teachers`, `-tools`) plus the two cohort tables. The 34-table allowlist conflicts with the privacy criterion and can't support the guide: it keeps school names for schools with an NCES id, district names and zip codes, public project, cohort and collection names, `users.current_sign_in_at` and `last_sign_in_at` (the draft story's open question), and `report_learners.teachers_state`; and it drops `external_activities.url` (which `m_runnables` needs for product and LARA activity ids) and has no internal-school flag. It also has a bug (`favorites` reads from the output database, not `pii_db`).
**Options considered**:
- A) REPORT-209's 15 id-only tables as the allowlist, with `portal_runs` unwindowed or limited to the 24-month window, and nothing from the 34-table list.
- B) A: plus id, flag and date columns from the 34-table list that carry no names (for example `portal_student_clazzes`, `portal_grade_levels`, `portal_grades`, `admin_project_materials`), each added only with a stated use.
- C) The 34-table allowlist as the story says, converted to DuckDB, with `external_activities.url` and the internal flag added and names removed.

**Decision**: Doug, 2026-12-04: the 34-table list as the base, since the files are a general dump for future analysis. Added: the external-activity URL linkage to LARA (its form is the free-text question), the internal-school flag computed in SQL, `portal_clazzes.logging`, and `portal_learners.learner_key_hash`. Dropped: `users.current_sign_in_at` and `last_sign_in_at` (re-identification risk; `sign_in_count` and `created_at` stay). The `favorites` bug is fixed, and the SQLite name-masking expressions (`'Admin Project ' || id`, which means OR in MySQL) are rewritten. All 34 SELECTs ran against the current portal schema (local dev database, `LIMIT 0`, 2026-12-04).

### RESOLVED: Doug: does "no free text" cover authored LARA and portal content?
**Context**: REPORT-209's 10 LARA exports carry activity names, sequence and project titles, `library_interactives.name` and `base_url`, `managed_interactives.url_fragment` and `authored_state`, and `mw_interactives.url` and `authored_state`; the portal side carries `external_activities.url`, `tools.name`, `portal_countries.name` and `admin_cohorts.name`. This is authored or reference content, not student data, but the criterion says "no ... free text". The names and URLs answer "which activity" questions (DATA-GUIDE sample 8). `authored_state` (172 MB) is only used by `lara-model.sql` to pull embedded interactive URLs out with a regex; it can hold an author's prompt text.
**Options considered**:
- A) Keep authored names, titles and URLs; replace each `authored_state` with an `authored_urls` list extracted in the job, so `authored_state` never reaches the file; drop cohort names (`admin_cohorts.name` can name a research group). Reword the criterion to "no student or teacher free text".
- B) Drop every text column except URLs reduced to host and path, and keep ids only.
- C) Keep everything REPORT-209 exported, `authored_state` included.

**Decision**: Doug, 2026-12-04: mask names by publication. (URLs were first reduced to known parts too; on 2026-12-05 Doug chose to export them as stored, since the story asks for URL reduction only in the logs and REPORT-209 shipped them raw.) LARA has `publication_status` (default `private`) and `user_id` on activities and sequences, and anyone can author, so private names can be teacher-written text. REPORT-209's 3,546 external activity URLs (counted read-only, no URL printed) include 2 shared-document links and 1 token-like parameter. The criterion reads "no student or teacher names, emails, logins, student free text, or learner keys": authored content (public names, URLs) is allowed.

### RESOLVED: Drop `username` rather than hash it
**Context**: The story says to replace `username` with an HMAC. REPORT-209 never loaded it: Activity Player's `username` is the student's full name (`activity-player/src/components/app.tsx:261`), and a keyed hash of a name joins nothing the learner key doesn't already join. Hashing adds a column and a check for no analytic use.
**Options considered**:
- A) Drop `username`; the fixture test asserts no username value reaches either file.
- B) Hash it as the story says.

**Recommendation**: A, and update the story's AI notes and the fixture test wording.

**Decision**: A. REPORT-209's `schema.sql` never had the column, so the shape the story says to use already drops it. The fixture test asserts that no username value reaches either file (the column is never selected). The story's AI notes and fixture-test wording were updated (2026-12-04).

### RESOLVED: Doug: read-only database credentials and secrets (a prerequisite)
**Context**: The job must not run as an admin user. `lara_read` exists with `SELECT ON portal.*`, and its password is in `AthenaJdbcFederation/Production/RDS/LARA`. `learn_read` exists with `SELECT ON portal.*` but its password was never found, so the REPORT-209 portal exports ran as `master2`. There's no Aurora reader instance: reads hit the writer, so the off-hours schedule is the only protection for load.
**Options considered**:
- A) Reset `learn_read`'s password and store it in a new secret for this job; give the job read access to the existing LARA secret.
- B) A, plus a new dedicated LARA secret, so rotating the Athena federation secret can't break this job.
- C) Add an Aurora reader instance for the job.

**Recommendation**: B. C costs a running instance for 3 minutes of reads a month and isn't needed. Who owns the reset needs naming.

**Decision**: Doug, 2026-12-05: B. Checked read-only on 2026-12-05: on the portal database, `performance_schema` (on, auto-sized, `Performance_schema_accounts_lost` 0) shows no `learn_read` connection since the last restart about 2026-03-24, and its password last changed 2023-02-16, so a reset breaks nothing. `lara_read`'s password is known (REPORT-209's LARA exports used it) and its secret's one recorded consumer, the `lara_production` Athena connector, had no invocations in the 90 days before. No reader instance.

### RESOLVED: Database security group ingress (a prerequisite)
**Context**: The job's tasks need port 3306 on `nextgen.db` (`sg-2dfba849`, portal) and `lara.db` (`sg-1ffba87b`). REPORT-209 deliberately avoided changing these groups and went through Doug's own tunnel, whose bastion route isn't written down; a Batch job can't use it.
**Options considered**:
- A) The new stack creates its own security group and two `AWS::EC2::SecurityGroupIngress` resources on the database groups (as `portal-ecs.yml` and `lara-ecs.yml` do), approved by whoever owns those groups before the stack is created.
- B) Someone adds the two ingress rules by hand, and the stack takes the job's security group as a parameter.

**Recommendation**: A: the rule lives and dies with the stack and is reviewable in the template.

**Decision**: A. The stack owns its security group and the two `AWS::EC2::SecurityGroupIngress` rules, as `portal-ecs.yml` and `lara-ecs.yml` do. The owner of `nextgen.db` and `lara.db` must approve before the stack is created (see Prerequisites).

### RESOLVED: Doug: who gets access, and is it a new group?
**Context**: `hbs-usage-data` has 1 member and grants only `hbs-usage-data/`. The story says copy it for `usage-data/`. Some users are at the 10-group limit.
**Options considered**:
- A) New group and managed policy (`usage-data`, `AllowReadCcAlldataUsageData`) created by the stack or by hand, members named by Doug; inline policy for users at the limit.
- B) Widen `AllowReadCcAlldataHbsUsageData` to both prefixes and rename nothing.

**Decision**: Doug, 2026-12-04: A, in `usage-data/access.yml`, a stack separate from the job's, mirroring `AllowReadCcAlldataHbsUsageData` statement for statement with the prefix swapped. First members: `cdorsey` (the HBS group's one member, in 4 groups, checked 2026-12-04) and Doug. The bucket stays `cc-alldata`. `hbs-usage-data` is unchanged.

### RESOLVED: Doug: who receives the failure email?
**Context**: The SNS email subscription needs an address, and someone has to click the confirmation link before any alert arrives.
**Options considered**:
- A) A stack parameter for the address, defaulting to none; Doug supplies it at stack creation and confirms the subscription.
- B) A shared list address.

**Decision**: Doug, 2026-12-04: A. The job's own topic, with Doug's concord.org address as `FailureEmail`; more subscribers can be added to the topic later. The partitioner has no failure alert to reuse (its only EventBridge rule is the schedule), and `WebmasterAlarms` goes to the webmaster recipient, not the job's owner.

### RESOLVED: Doug: how many months to keep?
**Context**: Each month is about 12 to 15 GB compressed (REPORT-209's tarball was 12.5 GB). `cc-alldata` is versioned, and its only lifecycle rule moves objects to Deep Archive after 1,000 days, so every month is kept forever unless a rule says otherwise. (Draft story question 2.)
**Options considered**:
- A) Keep every month.
- B) Expire `usage-data/` objects after about 100 days (the latest three months), and noncurrent versions after a few days.
- C) Keep the latest month plus each January as a yearly snapshot.

**Decision**: Doug, 2026-12-04: keep none. (First as a dated archive that each run uploaded before deleting the previous ones; since the archive layout decision, each run replaces five files under constant names and deletes nothing.) A lifecycle rule on prefix `usage-data/` expires noncurrent versions after 7 days, since the bucket is versioned and a delete only hides the old copy. `cc-alldata` isn't managed by CloudFormation and its lifecycle configuration is replaced whole on every write, so the rule is added by hand, merged with the existing `archive after 1000 days` rule (checked 2026-12-04).

### RESOLVED: Judgment call: read MySQL through the `mysql` client, not DuckDB's `mysql` extension
**Options considered**: DuckDB's `mysql` extension would avoid base64 and TSV parsing.
**Decision**: The `mysql` client. Verified on MySQL 5.7: the extension's read-only attach still opens a read-write MySQL session and refuses `mysql_execute`, so it can't set the session read-only or return a count from the same snapshot; the client does both and is what REPORT-209 ran.

### RESOLVED: Judgment call: HMAC computed in DuckDB SQL from precomputed pads
**Options considered**: hashing in a Node or Python pass over the data; a plain `sha256(secret || key)`.
**Decision**: DuckDB has no HMAC function, but HMAC-SHA256 built from `sha256`, `unhex` and the key's inner and outer pads (computed once in the entrypoint and passed through the environment, read with `getenv`) matched Python's `hmac` exactly, and keeps the hash inside the single load query. A true HMAC rather than a prefix hash, since the story names HMAC-SHA256.

### RESOLVED: Judgment call: folder-based UTC months
**Options considered**: filtering by server timestamp.
**Decision**: Folders, loaded one month per transaction exactly as REPORT-209's `load_log` recorded them. The 420-row difference over 24 months goes in the DATA-GUIDE.

### RESOLVED: Copy one month at a time instead of reading with `httpfs`
**Context**: The story says to read the Parquet in S3 with `httpfs` and not download it. REPORT-209 never tried `httpfs`; it copied with `aws s3 sync` (about 23 MB/s, no throttling, `sync-errors.log` empty) and loaded from local disk. A month is 26K to 43K files of about 150 KB, so a 24-month build makes at least 820K GETs plus LISTs, and nothing is known about `httpfs`'s speed or memory at that file count. The story's concern, 131 GB of Parquet on disk, is also met by copying one month (12.3 GB at most), loading it, and deleting it before the next.
**Options considered**:
- A) `httpfs` as the story says, untested.
- B) Per-month `aws s3 sync` to ephemeral storage, load, delete; the file-count check compares the copy with the listing, as REPORT-209's `sync-all.sh` did.
- C) B by default, with `httpfs` as a switch measured on the first manual run and adopted if it's faster.

**Recommendation**: B. It is the measured path, and only one month is ever on disk. Adopting `httpfs` later is a one-line change to the glob.

**Decision**: B. It is the measured path (no throttling or errors over 804,796 files). It meets the story's concern, 131 GB of raw Parquet on disk, because only one month (12.3 GB at most) is ever on disk. Switching to `httpfs` later only changes the glob, if a measured run shows it is faster.

### RESOLVED: Low confidence: the job's run time against the Batch timeout and the off-hours window
**Context**: From REPORT-209: about 3 min of database reads, 91 min copy plus 48 min load at 4 vCPU, checks, compressing about 30 GB into one archive (24 min single-threaded in REPORT-209; `pigz` divides that by the vCPU count), test unpacks and upload. Roughly 3 to 4 hours at 4 vCPU. Only the database reads need to finish by 8am Eastern, and they run first, at about 06:05 UTC.
**Options considered**:
- A) A Batch timeout of 8 hours, database reads first.
- B) Measure on the first run and set the timeout to twice the measured time.

**Decision**: A, then tighten to twice the measured time after the first run. A timeout reaching 8 hours still ends well before the next month, and a timed-out job is `FAILED`, so the email fires. Measured on the 0.0.5 dry run (2026-12-07, 8 vCPU and 60 GB): 2.54 hours in all, of which the portal and LARA build took about a minute, the logs 1 hour 47 minutes, the sessions table 18 minutes, the checks 16 minutes, and packaging and verification 10 minutes; the timeout is 18,000 seconds. The first production run (2026-12-08) took 2 hours 32 minutes, upload included.

### RESOLVED: Archive layout after the first dry run
**Context**: The first dry run (2026-12-06) filled the 200 GiB disk at month 12. DuckDB's default storage format holds the raw logs at 4.2 times their Parquet size (2025/02: 7.02 GB of Parquet became 29.7 GB), leaving `parameters` uncompressed; the window is 133.3 GB of Parquet.
**Options considered**:
- A) The `v1.5.0` storage format with zstd forced for strings, one dated `.tar.gz` as before.
- B) The same format, five files under dated folder names, no tarball.
- C) The same format, five files under constant names, each database holding a `snapshot_info` table.

**Decision**: Doug, 2026-12-06: C. Measured on 2025/02, the zstd format is 6.94 GB (0.99 times the Parquet), loads faster (104 s against 145 s), and a group-by query takes 1.4 s against 0.6 s. Forcing zstd on the default format stores strings uncompressed and is larger, so both files are created in the `v1.5.0` format, which needs DuckDB 1.5 or later to read. `force_compression` is a debug setting, so writes use two supported ones instead, `disabled_compression_methods = 'dict_fsst,fsst,dictionary'` and `zstd_min_string_length = 1`, which leave zstd as DuckDB's own choice and gave a byte-identical file on test data. DuckDB 2.0 (2026-10-21) lists no new string compression in its release notes. The job runs DuckDB 2.0.1 (Doug, 2026-12-06) and keeps writing the `v1.5.0` format: on test data 2.0.1 passed the whole suite with zstd strings, and its files opened in 1.5.5, while a file in 2.0's own default format does not. Constant names let scripts attach the files in place from S3 and read `snapshot_info` to see what they hold; a tarball would need about 400 GB of disk to pack and verify and about 270 GB on a user's machine.

### RESOLVED: The sessions table, after the third full dry run
**Context**: The 0.0.4 dry run (2026-12-06) loaded all 24 months (860 million events, a 99.93 GB logs file) and passed every check, then failed verification: the guide's Sessions building block sorts every event by session for the idle gaps and needed more than the 92.5 GiB of spill space DuckDB allows itself beside the logs file. A reader's laptop would fail the same way.
**Options considered**:
- A) The job builds `sessions` and ships it in `logs-24mo.duckdb`.
- B) Readers build it themselves with SQL that works in slices.

**Decision**: Doug, 2026-12-06: A. The job reduces events to a narrow working table in one pass, then builds the sessions in 16 slices by a hash of (application, session), each slice's sort about a sixteenth of the whole; every event of a session falls in one slice, so the result is exact, and on 400,000 varied synthetic events the sliced build matched the guide's single query on every column of all 20,000 sessions. The guide's one-pass query also had two `teacher` columns, the raw one NULL for every product but the Activity Player and CLUE, so every `NOT teacher` filter returned no rows; the table's `teacher` is the coalesced flag. The 12-month session question now reads the table too, and the replay question reads events only from the session's first month on.

### RESOLVED: Doug, 2026-12-08: which checks does a dump job need?
**Context**: The job ran row counts per month and per table, an exact-columns comparison, a hash-shape check, a scan of every text value for raw learner keys, an export statement guard, and checks of the packaged files. None is in the story, and each compares the job with itself: a count from the same transaction, columns the job itself selected, hashes it computed, statements it generated. A failure they could catch would already fail the export or the load.
**Options considered**:
- A) Keep them all.
- B) Keep only checks of things that can go wrong silently: the S3 copy (a short `aws s3 sync` exits 0), TLS, and the derived `sessions` table; run the sample queries, logging a failure rather than stopping the upload.

**Decision**: B. The leak scan went too ("nobody logs that"), along with `source_month` and `source_file` on `events`, which existed for the count checks.

## Self-Review

Roles: Security and Privacy Engineer, QA Engineer, DevOps Engineer, Data Analyst (the non-engineer and Claude using the files).

### Security and Privacy Engineer

#### RESOLVED: The leak check would fail on every Activity Player session
The draft checked for "UUID-shaped" values, which Activity Player session ids also are (`activity-player/src/lib/logger.ts:162`). The check became an exact match against the portal keys read during the run, and was later removed with the other content checks (see the resolved question on checks).

### QA Engineer

#### RESOLVED: The guide's sample queries couldn't run on a read-only file
"Open read-only and run every sample query" conflicts with derivation SQL that creates tables. The guide's SQL now uses CTEs, `TEMP` tables or an attached scratch database, and shows the cross-file `ATTACH`.

#### RESOLVED: A failed check must reach the email
The story's email fires on `FAILED`. The requirements now say a failed check exits non-zero.

### DevOps Engineer

#### RESOLVED: Copying the partitioner template collides on IAM role names
`partitioner/template.yml` names its roles explicitly (`rspBatchExecutionRole`, `rspBatchJobRole`, `rspBatchServiceRole`, `rspEventBridgeInvokeBatchRole`); IAM names are account-wide. Added a requirement for distinct names.

#### RESOLVED: The failure rule must be scoped to this job
An unfiltered Batch state-change rule would email on any Batch job in the account. Filtered to the job's queue.

### Data Analyst

#### RESOLVED: Small counts leaving Concord
REPORT-209 suppressed counts under 10 before anything left Concord (`suppress.py`, `audit.py`). People answering funder questions from these files need the same warning; added to the guide's requirements.
