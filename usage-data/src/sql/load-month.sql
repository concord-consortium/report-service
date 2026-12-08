-- logs.py prepends keys.HMAC_MACRO, the TEMP hmac() used for learner_key_hash below.
SET preserve_insertion_order = false;
SET temp_directory = '__TMP__';
__MEMORY__
BEGIN;
DELETE FROM events WHERE source_month = '__MONTH__';
INSERT INTO events
WITH r AS (
  SELECT *,
    CASE WHEN json_valid(extras) THEN extras::JSON END AS x,
    CASE WHEN json_valid(parameters) THEN parameters::JSON END AS pj,
    split_part(event, ':', 1) AS ek0
  FROM read_parquet('__GLOB__', filename = true)
), u AS (
  SELECT *,
    -- AP page URL with HTML-escaped separators normalized; only two query values are ever kept from it
    replace(replace(coalesce(json_extract_string(x, '$.url'), ''), 'amp%3B', ''), '&amp;', '&') AS ap_url
  FROM r
)
SELECT
  application, session, "timestamp", "time",
  ek0[1:80],
  nullif(regexp_extract(run_remote_endpoint, '^https?://([^/]+)', 1), ''),
  hmac(nullif(regexp_extract(run_remote_endpoint, '/([^/?#]+)/?$', 1), '')),
  CASE
    WHEN application = 'CODAPV3' AND ek0 IN ('WebView initialized', 'Add Plugin')
      THEN nullif(regexp_extract(json_extract_string(pj, '$.url'), '^([^?#]*)', 1), '')
    WHEN application = 'CODAP' AND ek0 = 'addGame'
      THEN nullif(regexp_extract(event_value, 'url:\s*"?(https?://[^"?#,} ]+)', 1), '')
  END,
  CASE
    WHEN application = 'CODAPV3' AND ek0 = 'Add Plugin' THEN json_extract_string(pj, '$.name')[1:80]
    WHEN application = 'CODAP' AND ek0 = 'addGame' THEN nullif(regexp_extract(event_value, 'name:\s*"?([^",}]+)', 1), '')[1:80]
  END,
  CASE WHEN application = 'CODAP' AND ek0 = 'addGame' THEN length(event_value) >= 255 END,
  CASE WHEN application = 'CODAPV3' AND ek0 = 'Opened document' THEN
    CASE
      WHEN regexp_matches(coalesce(json_extract_string(pj, '$.url'), ''), '^https?://(codap-resources\.concord\.org|codap\.concord\.org|concord-consortium\.github\.io|models-resources\.concord\.org)/')
        THEN regexp_extract(json_extract_string(pj, '$.url'), '^https?://([^?#]*)', 1)
      WHEN coalesce(json_extract_string(pj, '$.url'), '') = '' THEN NULL
      ELSE 'other'
    END
  END,
  lower(CASE
    WHEN application = 'CODAPV3' AND ek0 = 'Create component' THEN json_extract_string(pj, '$.tileType')
    WHEN application = 'CODAP' AND regexp_matches(event, '^Create \w+ component') THEN regexp_extract(event, '^Create (\w+) component', 1)
  END),
  CASE WHEN application = 'CODAPV3' AND ek0 = 'GA status' THEN json_extract_string(pj, '$.status') END,
  CASE WHEN application = 'Activity Player' THEN activity END,
  CASE WHEN application = 'Activity Player' THEN TRY_CAST(json_extract_string(x, '$.activityPage') AS INTEGER) END,
  CASE WHEN application = 'Activity Player' THEN TRY_CAST(json_extract_string(x, '$.sequenceActivityIndex') AS INTEGER) END,
  CASE WHEN application = 'Activity Player' AND event = 'change_activity_page' THEN TRY_CAST(json_extract_string(pj, '$.new_page') AS INTEGER) END,
  CASE WHEN application = 'Activity Player' AND event = 'change_sequence_activity' THEN TRY_CAST(json_extract_string(pj, '$.new_activity_index') AS INTEGER) END,
  CASE WHEN application = 'Activity Player' THEN json_extract_string(x, '$.appMode') END,
  CASE WHEN application IN ('Activity Player', 'CLUE') THEN json_extract_string(x, '$.role') END,
  CASE WHEN application = 'Activity Player' THEN nullif(regexp_extract(ap_url, '[?&]page=([^&#]+)', 1), '')[1:40] END,
  CASE WHEN application = 'Activity Player' THEN nullif(regexp_extract(ap_url, '[?&]sequenceActivity=([^&#]+)', 1), '')[1:40] END,
  CASE WHEN application = 'Activity Player' THEN nullif(regexp_extract(json_extract_string(x, '$.interactive_url'), '^https?://([^?#]*)', 1), '') END,
  CASE WHEN application = 'Activity Player' THEN json_extract_string(x, '$.interactive_id')[1:80] END,
  CASE WHEN application = 'Activity Player' THEN event NOT IN (
    'change_sequence_activity', 'change_activity_page', 'show_sequence_intro_page', 'toggle_modal_dialog',
    'iframe_interaction', 'toggle_sidebar', 'toggle_collapsible_column', 'create_report', 'toggle_hint',
    'show_idle_warning', 'go_back_to_portal', 'continue_session', 'session_timeout', 'toggle_read_aloud',
    'read_aloud', 'read_aloud_canceled', 'click_summary_page_question_link', 'click_show_feedback_button',
    'EMBEDDABLE_VISIBILITY_CHANGE') END,
  '__MONTH__', replace(filename, '__RAWDIR__/', '')
FROM u;
-- every downloaded file must have contributed rows; error() aborts the transaction under -bail
SELECT CASE WHEN (SELECT count(DISTINCT source_file) FROM events WHERE source_month = '__MONTH__') = __NFILES__
            THEN 'ok' ELSE error('file count mismatch __MONTH__') END AS file_check;
INSERT INTO load_log SELECT '__MONTH__', (SELECT count(*) FROM events WHERE source_month = '__MONTH__'), __NFILES__,
  (SELECT count(DISTINCT source_file) FROM events WHERE source_month = '__MONTH__'),
  (SELECT count(*) FROM read_parquet('__GLOB__')), now();
COMMIT;
