-- logs.py prepends keys.HMAC_MACRO, the TEMP hmac() used for learner_key_hash below.
SET preserve_insertion_order = false;
SET temp_directory = '__TMP__';
__MEMORY__
BEGIN;
DELETE FROM events WHERE source_month = '__MONTH__';
INSERT INTO events
WITH r AS (
  SELECT *, nullif(regexp_extract(run_remote_endpoint, '/([^/?#]+)/?$', 1), '') AS k
  FROM read_parquet('__GLOB__', filename = true)
), h AS (
  SELECT *, hmac(k) AS kh,
    CASE WHEN regexp_full_match(k, '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}') THEN k END AS uuid_k
  FROM r
)
SELECT
  id, session, application,
  CASE WHEN uuid_k IS NULL THEN activity ELSE replace(activity, uuid_k, kh) END,
  event,
  CASE WHEN uuid_k IS NULL THEN event_value ELSE replace(event_value, uuid_k, kh) END,
  CASE WHEN uuid_k IS NULL THEN parameters ELSE replace(parameters, uuid_k, kh) END,
  CASE WHEN uuid_k IS NULL THEN extras ELSE replace(extras, uuid_k, kh) END,
  "timestamp",
  nullif(regexp_extract(run_remote_endpoint, '^https?://([^/]+)', 1), ''),
  kh,
  '__MONTH__', replace(filename, '__RAWDIR__/', '')
FROM h;
-- every downloaded file must have contributed rows; error() aborts the transaction under -bail
SELECT CASE WHEN (SELECT count(DISTINCT source_file) FROM events WHERE source_month = '__MONTH__') = __NFILES__
            THEN 'ok' ELSE error('file count mismatch __MONTH__') END AS file_check;
INSERT INTO load_log SELECT '__MONTH__', (SELECT count(*) FROM events WHERE source_month = '__MONTH__'), __NFILES__,
  (SELECT count(DISTINCT source_file) FROM events WHERE source_month = '__MONTH__'),
  (SELECT count(*) FROM read_parquet('__GLOB__')), now();
COMMIT;
