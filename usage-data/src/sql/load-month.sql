-- logs.py prepends keys.HMAC_MACRO, the TEMP hmac() used for learner_key_hash below.
SET preserve_insertion_order = false;
-- events' columns name their own compression, and a disabled method would override dict_fsst.
SET disabled_compression_methods = 'fsst,dictionary';
BEGIN;
INSERT INTO events
WITH r AS (
  SELECT *, nullif(regexp_extract(regexp_replace(run_remote_endpoint, '[?#].*$', ''), '/([^/?#]+)/?$', 1), '') AS k
  FROM read_parquet('__GLOB__')
), h AS (
  SELECT *, hmac(k) AS kh,
    CASE WHEN regexp_full_match(k, '__UUID__') THEN k END AS uuid_k
  FROM r
)
SELECT
  session, application,
  CASE WHEN uuid_k IS NULL THEN activity ELSE replace(activity, uuid_k, kh) END,
  event,
  CASE WHEN uuid_k IS NULL THEN event_value ELSE replace(event_value, uuid_k, kh) END,
  CASE WHEN uuid_k IS NULL THEN parameters ELSE replace(parameters, uuid_k, kh) END,
  CASE WHEN uuid_k IS NULL THEN extras ELSE replace(extras, uuid_k, kh) END,
  "timestamp",
  nullif(regexp_extract(run_remote_endpoint, '^https?://([^/]+)', 1), ''),
  kh
FROM h;
INSERT INTO load_log SELECT '__MONTH__',
  (SELECT count(*) FROM events) - (SELECT coalesce(sum(rows), 0) FROM load_log), __NFILES__, now();
COMMIT;
