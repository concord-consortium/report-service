-- sessions.py prepends the guide's helper macros and attaches the working database as w.
-- One row per event that has a session, with the per-event facts the sessions table needs and the slice its
-- (application, session) falls in, so each slice of the build reads this narrow table instead of events.
CREATE OR REPLACE TABLE w.session_events AS
WITH e AS (
  SELECT application, session, "timestamp" AS ts, learner_key_hash, learner_host, event_key(event) AS k,
    coalesce(application = 'Activity Player' AND NOT is_ap_own_event(event_key(event)), false) AS forwarded,
    CASE WHEN application = 'Activity Player' THEN jx(extras, '$.appMode') END AS app_mode,
    CASE WHEN application IN ('Activity Player', 'CLUE') THEN jx(extras, '$.role') END AS role,
    CASE WHEN application = 'Activity Player' THEN jx(extras, '$.interactive_url') END AS interactive_url,
    CASE WHEN application = 'CODAP' AND event_key(event) = 'addGame' THEN event_value END AS add_game
  FROM events WHERE session <> ''
)
SELECT (hash(application, session) % __SLICES__)::UTINYINT AS slice,
  application, session, ts, learner_key_hash, learner_host, forwarded,
  app_mode = 'teacher edition' OR role = 'teacher' AS teacher,
  application = 'CODAP' AND (add_game ILIKE '%sage%'
    OR k IN ('relationship formed', 'relationship changed', 'relationship deleted', 'variable added',
             'variable deleted', 'variable name changed', 'set variable value', 'simulate pressed',
             'flow variable status changed')) AS sage,
  forwarded AND regexp_extract(interactive_url, '^https?://([^/?#]+)', 1) ILIKE 'codap%' AS forwarded_codap,
  NOT is_load_event(application, k) AS action
FROM e;
