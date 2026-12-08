-- sessions.py attaches the working database as w. Every event of a session falls in the same slice, so each
-- slice yields complete sessions.
__INTO__
WITH e AS (
  FROM w.session_events WHERE slice = __SLICE__
), g AS (
  SELECT application, session, ts - lag(ts) OVER (PARTITION BY application, session ORDER BY ts) AS gap
  FROM e WHERE NOT forwarded
), len AS (
  SELECT application AS len_application, session AS len_session,
    coalesce(sum(gap) FILTER (WHERE gap <= 30 * 60 * 1000), 0) AS active_ms
  FROM g GROUP BY 1, 2
), s AS (
  SELECT application, session,
    min(ts) AS first_ts, max(ts) AS last_ts, count(*) AS n_events,
    count(*) FILTER (WHERE NOT forwarded) AS own_events,
    max(ts) FILTER (WHERE NOT forwarded) - min(ts) FILTER (WHERE NOT forwarded) AS raw_ms,
    max(learner_key_hash) AS learner_key_hash, max(learner_host) AS learner_host,
    bool_or(teacher) AS teacher, bool_or(sage) AS sage, bool_or(forwarded_codap) AS forwarded_codap,
    count(*) FILTER (WHERE action) AS action_events
  FROM e GROUP BY 1, 2
)
SELECT application, session,
  date_trunc('month', epoch_ms(first_ts))::DATE AS month,
  CASE
    WHEN application = 'CODAP' AND sage THEN 'SageModeler (CODAP v2)'
    WHEN application = 'CODAP' THEN 'CODAP v2'
    WHEN application = 'CODAPV3' THEN 'CODAP v3'
    WHEN application IN ('CLUE', 'CLUE Basic', 'MothEd') THEN 'CLUE'
    WHEN application = 'GeniStarDev' THEN 'Geniventure'
    WHEN application = 'portal-report' THEN 'Class Dashboard'
    WHEN application IS NULL OR application = '' THEN 'none (no application name)'
    ELSE application
  END AS product,
  first_ts, last_ts, n_events, own_events, coalesce(raw_ms, 0) AS raw_ms, coalesce(len.active_ms, 0) AS active_ms,
  learner_key_hash, learner_host, learner_key_hash IS NOT NULL AS portal,
  coalesce(teacher, false) AS teacher, coalesce(sage, false) AS sage,
  coalesce(forwarded_codap, false) AS forwarded_codap, action_events,
  CASE WHEN application IN ('CODAP', 'CODAPV3') THEN action_events > 0 END AS interacted
FROM s LEFT JOIN len ON len_application IS NOT DISTINCT FROM application AND len_session = session;
