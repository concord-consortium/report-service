-- section: Start here
-- name: Open both files
-- note: Run once per session, after opening logs-24mo.duckdb read-only from the folder holding both files. It
--   attaches portal-lara.duckdb read-only so both files' tables can be named without a prefix, stops if the two files
--   come from different snapshots, and attaches a scratch file you can write to, since the snapshot's files can't be
--   changed.
ATTACH 'portal-lara.duckdb' AS portal_lara (READ_ONLY);
SET search_path = 'main,portal_lara.main';
SELECT CASE WHEN (SELECT snapshot_date FROM main.snapshot_info) = (SELECT snapshot_date FROM portal_lara.snapshot_info)
            THEN 'same snapshot' ELSE error('logs-24mo.duckdb and portal-lara.duckdb come from different snapshots') END
       AS snapshot_check;
ATTACH 'scratch.duckdb' AS scratch (READ_WRITE);

-- name: Helper macros
-- note: Session-only macros the queries below use. They live in memory, so run this block again in each session.
CREATE OR REPLACE TEMP MACRO jx(s, path) AS CASE WHEN json_valid(s) THEN json_extract_string(s, path) END;
CREATE OR REPLACE TEMP MACRO event_key(e) AS split_part(e, ':', 1);
CREATE OR REPLACE TEMP MACRO last12_month() AS
  (SELECT min(source_month) FROM (SELECT source_month FROM load_log ORDER BY source_month DESC LIMIT 12));
CREATE OR REPLACE TEMP MACRO last12_date() AS strptime(last12_month() || '/01', '%Y/%m/%d')::DATE;
CREATE OR REPLACE TEMP MACRO latest_month() AS (SELECT max(source_month) FROM load_log);
CREATE OR REPLACE TEMP MACRO school_year(t) AS
  CASE WHEN month(t) >= 8 THEN year(t) || '-' || right((year(t) + 1)::VARCHAR, 2)
       ELSE (year(t) - 1) || '-' || right(year(t)::VARCHAR, 2) END;
CREATE OR REPLACE TEMP MACRO clean_state(st) AS
  CASE WHEN st IS NULL OR trim(st) = '' OR regexp_matches(trim(st), '^[0-9]+$') THEN 'unknown' ELSE trim(st) END;
CREATE OR REPLACE TEMP MACRO is_load_event(app, k) AS CASE
  WHEN app = 'CODAP' THEN k IN ('addGame', 'initGame', 'warn', 'error', 'laraData', 'Show webView') OR k LIKE 'Create % component'
  WHEN app = 'CODAPV3' THEN k IN ('GA status', 'Opened document', 'WebView initialized', 'Announcement banner shown')
  ELSE false END;
CREATE OR REPLACE TEMP MACRO is_ap_own_event(k) AS k IN (
  'change_sequence_activity', 'change_activity_page', 'show_sequence_intro_page', 'toggle_modal_dialog',
  'iframe_interaction', 'toggle_sidebar', 'toggle_collapsible_column', 'create_report', 'toggle_hint',
  'show_idle_warning', 'go_back_to_portal', 'continue_session', 'session_timeout', 'toggle_read_aloud',
  'read_aloud', 'read_aloud_canceled', 'click_summary_page_question_link', 'click_show_feedback_button',
  'EMBEDDABLE_VISIBILITY_CHANGE');
CREATE OR REPLACE TEMP MACRO url_host(u) AS
  CASE WHEN lower(regexp_extract(u, '^(?:https?:)?//([^/?#:]+)', 1)) IN ('d3ocfuftubu79i.cloudfront.net', 'models-resources.s3.amazonaws.com')
       THEN 'models-resources.concord.org'
       ELSE lower(regexp_extract(u, '^(?:https?:)?//([^/?#:]+)', 1)) END;
CREATE OR REPLACE TEMP MACRO embed_key(u) AS
  CASE WHEN url_host(u) IS NULL OR url_host(u) = '' THEN NULL
       WHEN url_host(u) IN ('models-resources.concord.org', 'concord-consortium.github.io', 'codap-resources.concord.org', 'building-models-resources.concord.org')
         THEN url_host(u) || '/' || regexp_extract(u, '^(?:https?:)?//[^/?#]+/([^/?#]*)', 1)
       ELSE url_host(u) END;
CREATE OR REPLACE TEMP MACRO embed_product(k) AS
  CASE WHEN k ILIKE '%sagemodeler%' OR k ILIKE 'building-models%' THEN 'SageModeler'
       WHEN k ILIKE '%codap%' THEN 'CODAP'
       WHEN k ILIKE 'collaborative-learning%' THEN 'CLUE'
       ELSE k END;
CREATE OR REPLACE TEMP MACRO is_product_key(k) AS
  regexp_matches(k, '(codap|sagemodeler|building-models|collaborative-learning|lab\.concord\.org|models-resources|geni|connected-bio|mw\.concord\.org|energy)');

-- section: Building blocks
-- name: Sessions
-- note: One row per (application, session): a session is one page load of a product. Its month is the UTC month of
--   its first event. own_events and the lengths leave out rows an embedded interactive posted through the Activity
--   Player; active_ms drops idle gaps over 30 minutes. teacher marks Activity Player Teacher Edition and CLUE teacher
--   sessions; interacted (CODAP only) means at least one event beyond loading. Takes several minutes over 24 months.
CREATE OR REPLACE TABLE scratch.sessions AS
WITH e AS (
  SELECT application, session, "timestamp" AS ts, learner_key_hash, learner_host, event_key(event) AS k,
    application = 'Activity Player' AND NOT is_ap_own_event(event_key(event)) AS forwarded,
    CASE WHEN application = 'Activity Player' THEN jx(extras, '$.appMode') END AS app_mode,
    CASE WHEN application IN ('Activity Player', 'CLUE') THEN jx(extras, '$.role') END AS role,
    CASE WHEN application = 'Activity Player' THEN jx(extras, '$.interactive_url') END AS interactive_url,
    CASE WHEN application = 'CODAP' AND event_key(event) = 'addGame' THEN event_value END AS add_game
  FROM events WHERE session <> ''
), g AS (
  SELECT application, session, ts - lag(ts) OVER (PARTITION BY application, session ORDER BY ts) AS gap
  FROM e WHERE NOT forwarded
), len AS (
  SELECT application, session, coalesce(sum(gap) FILTER (WHERE gap <= 30 * 60 * 1000), 0) AS active_ms
  FROM g GROUP BY 1, 2
), s AS (
  SELECT application, session,
    min(ts) AS first_ts, max(ts) AS last_ts, count(*) AS n_events,
    count(*) FILTER (WHERE NOT forwarded) AS own_events,
    max(ts) FILTER (WHERE NOT forwarded) - min(ts) FILTER (WHERE NOT forwarded) AS raw_ms,
    max(learner_key_hash) AS learner_key_hash, max(learner_host) AS learner_host,
    bool_or(app_mode = 'teacher edition' OR role = 'teacher') AS teacher,
    bool_or(application = 'CODAP' AND (add_game ILIKE '%sage%'
        OR k IN ('relationship formed', 'relationship changed', 'relationship deleted', 'variable added',
                 'variable deleted', 'variable name changed', 'set variable value', 'simulate pressed',
                 'flow variable status changed'))) AS sage,
    bool_or(forwarded AND regexp_extract(interactive_url, '^https?://([^/?#]+)', 1) ILIKE 'codap%') AS forwarded_codap,
    count(*) FILTER (WHERE NOT is_load_event(application, k)) AS action_events
  FROM e GROUP BY 1, 2
)
SELECT s.*, coalesce(len.active_ms, 0) AS active_ms,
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
  learner_key_hash IS NOT NULL AS portal,
  coalesce(teacher, false) AS teacher,
  CASE WHEN application IN ('CODAP', 'CODAPV3') THEN action_events > 0 END AS interacted
FROM s LEFT JOIN len USING (application, session);

-- name: Runnables
-- note: Every portal external activity with its product (the tool when it has one, else the URL's host) and the
--   LARA activity or sequence it launches.
CREATE OR REPLACE TABLE scratch.runnables AS
SELECT ea.id AS runnable_id, ea.name, t.name AS tool, ea.logging, ea.lara_activity_id, ea.lara_sequence_id,
  lower(regexp_extract(ea.url, '^https?://([^/?#]+)', 1)) AS host,
  CASE
    WHEN t.name = 'ActivityPlayer' OR host LIKE 'activity-player%' THEN 'Activity Player'
    WHEN host LIKE 'collaborative-learning%' THEN 'CLUE'
    WHEN host LIKE 'codap%' THEN 'CODAP'
    WHEN t.name = 'LARA' THEN 'LARA'
    WHEN host LIKE '127.0.0.1%' OR host LIKE 'localhost%' THEN 'development link (not a product)'
    WHEN host LIKE '%surveymonkey.com' OR host LIKE '%surveygizmo.com' THEN 'survey link (not a product)'
    WHEN host IS NULL OR host = '' THEN 'unknown'
    ELSE host
  END AS product
FROM external_activities ea LEFT JOIN tools t ON t.id = ea.tool_id;

-- name: Classes, teachers and schools
-- note: Every teacher of a class (co-teachers included), and each class's school: the course's school, else the
--   class teacher's school membership.
CREATE OR REPLACE TABLE scratch.class_teachers AS
SELECT clazz_id, teacher_id FROM portal_teacher_clazzes
UNION SELECT id, teacher_id FROM portal_clazzes WHERE teacher_id IS NOT NULL;
CREATE OR REPLACE TABLE scratch.class_school AS
SELECT c.id AS clazz_id,
  coalesce(co.school_id, (SELECT min(sm.school_id) FROM portal_school_memberships sm
                           WHERE sm.member_type = 'Portal::Teacher' AND sm.member_id = c.teacher_id)) AS school_id
FROM portal_clazzes c LEFT JOIN portal_courses co ON co.id = c.course_id;

-- name: Internal accounts to exclude
-- note: Approximate. Classes taught by a member of an internal school or by a user with the admin role, and students
--   who are also teachers, are teacher preview students, or hold the admin role.
CREATE OR REPLACE TABLE scratch.admin_users AS
SELECT ru.user_id FROM roles_users ru JOIN roles r ON r.id = ru.role_id WHERE r.title = 'admin';
CREATE OR REPLACE TABLE scratch.excluded_clazzes AS
WITH internal_teachers AS (
  SELECT sm.member_id AS teacher_id
  FROM portal_school_memberships sm JOIN portal_schools s ON s.id = sm.school_id
  WHERE sm.member_type = 'Portal::Teacher' AND s.is_internal
  UNION SELECT id FROM portal_teachers WHERE user_id IN (SELECT user_id FROM scratch.admin_users)
)
SELECT DISTINCT clazz_id FROM scratch.class_teachers WHERE teacher_id IN (SELECT teacher_id FROM internal_teachers);
CREATE OR REPLACE TABLE scratch.excluded_students AS
SELECT id AS student_id FROM portal_students
WHERE is_teacher_preview_student
   OR user_id IN (SELECT user_id FROM portal_teachers WHERE user_id IS NOT NULL)
   OR user_id IN (SELECT user_id FROM scratch.admin_users);

-- name: Runs
-- note: One row per Run a student pressed, all time, with the internal accounts left out. A student is active in a
--   month if they have a run that month; a class is active if it has an active student, a teacher if they teach one.
--   Months and school years (August to July) are UTC.
CREATE OR REPLACE TABLE scratch.runs AS
SELECT r.id AS run_id, r.learner_id, l.student_id, l.offering_id, o.clazz_id, o.runnable_id,
  coalesce(ru.product, 'unknown') AS product, r.start_time AS t,
  date_trunc('month', r.start_time)::DATE AS month, school_year(r.start_time) AS school_year
FROM portal_runs r
JOIN portal_learners l ON l.id = r.learner_id
JOIN portal_offerings o ON o.id = l.offering_id
LEFT JOIN scratch.runnables ru ON ru.runnable_id = o.runnable_id AND o.runnable_type = 'ExternalActivity'
WHERE NOT EXISTS (SELECT 1 FROM scratch.excluded_clazzes x WHERE x.clazz_id = o.clazz_id)
  AND NOT EXISTS (SELECT 1 FROM scratch.excluded_students x WHERE x.student_id = l.student_id);

-- name: LARA pages and what is embedded on them
-- note: Visible pages numbered as the Activity Player numbers them, the page that counts as an activity's end (the
--   first visible completion page, else the last visible page), and the products embedded on each page, found from
--   the interactive's own URL, a wrappedInteractive parameter, or a product URL in its authored_urls.
CREATE OR REPLACE TABLE scratch.pages AS
SELECT id AS page_id, lightweight_activity_id AS activity_id, position, is_hidden, is_completion,
  CASE WHEN NOT is_hidden THEN count(*) FILTER (WHERE NOT is_hidden) OVER (
    PARTITION BY lightweight_activity_id ORDER BY position, id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) END AS visible_n
FROM lara_pages;
CREATE OR REPLACE TABLE scratch.end_page AS
SELECT activity_id, coalesce(min(visible_n) FILTER (WHERE is_completion), max(visible_n)) AS end_n
FROM scratch.pages GROUP BY 1;
CREATE OR REPLACE TABLE scratch.seq_activities AS
SELECT sequence_id, lightweight_activity_id AS activity_id,
  row_number() OVER (PARTITION BY sequence_id ORDER BY position, lightweight_activity_id) AS seq_n
FROM lara_activity_sequences;
CREATE OR REPLACE TABLE scratch.embeds AS
SELECT s.interactive_page_id AS page_id, pi.embeddable_type, pi.embeddable_id,
  CASE pi.embeddable_type WHEN 'ManagedInteractive' THEN li.base_url || coalesce(mi.url_fragment, '') WHEN 'MwInteractive' THEN mw.url END AS url,
  CASE pi.embeddable_type WHEN 'ManagedInteractive' THEN mi.authored_urls WHEN 'MwInteractive' THEN mw.authored_urls END AS authored_urls
FROM lara_page_items pi
JOIN lara_sections s ON s.id = pi.section_id
LEFT JOIN lara_managed_interactives mi ON pi.embeddable_type = 'ManagedInteractive' AND mi.id = pi.embeddable_id
LEFT JOIN lara_library_interactives li ON li.id = mi.library_interactive_id
LEFT JOIN lara_mw_interactives mw ON pi.embeddable_type = 'MwInteractive' AND mw.id = pi.embeddable_id
WHERE s."show" AND pi.embeddable_type IN ('ManagedInteractive', 'MwInteractive')
  AND NOT coalesce(mi.is_hidden, mw.is_hidden, false);
CREATE OR REPLACE TABLE scratch.embed_keys AS
WITH u AS (
  SELECT page_id, embeddable_type, embeddable_id, 'direct' AS via, url AS u FROM scratch.embeds
  UNION ALL
  SELECT page_id, embeddable_type, embeddable_id, 'wrapped',
    coalesce(TRY(url_decode(regexp_extract(url, '[?&]wrappedInteractive=([^&#]+)', 1))), regexp_extract(url, '[?&]wrappedInteractive=([^&#]+)', 1))
  FROM scratch.embeds
  UNION ALL
  SELECT page_id, embeddable_type, embeddable_id, 'wrapped', unnest(authored_urls) FROM scratch.embeds
)
SELECT DISTINCT page_id, embeddable_type, embeddable_id, via, embed_key(u) AS key, embed_product(embed_key(u)) AS product
FROM u WHERE embed_key(u) IS NOT NULL AND embed_key(u) <> '' AND (via = 'direct' OR is_product_key(embed_key(u)));

-- name: Activity Player pages visited, latest month
-- note: Each Activity Player navigation event of the latest month resolved to a LARA activity and visible page, with
--   at_end true on the activity's end page. Change latest_month() to a range to widen it; a whole year takes minutes.
CREATE OR REPLACE TABLE scratch.ap_resolved AS
WITH e AS (
  SELECT session, activity, event_key(event) AS k, parameters, extras,
    replace(replace(coalesce(jx(extras, '$.url'), ''), 'amp%3B', ''), '&amp;', '&') AS ap_url
  FROM events WHERE application = 'Activity Player' AND source_month = latest_month()
), i AS (
  SELECT DISTINCT session,
    regexp_extract(activity, '^https://authoring\.concord\.org/api/v\d+/(activities|sequences)/\d+\.json$', 1) AS kind,
    TRY_CAST(regexp_extract(activity, '^https://authoring\.concord\.org/api/v\d+/(?:activities|sequences)/(\d+)\.json$', 1) AS BIGINT) AS top_id,
    TRY_CAST(regexp_extract(regexp_extract(ap_url, '[?&]sequenceActivity=([^&#]+)', 1), '^activity_(\d+)$', 1) AS BIGINT) AS sa_id,
    TRY_CAST(regexp_extract(ap_url, '[?&]sequenceActivity=([^&#]+)', 1) AS INTEGER) AS sa_pos,
    TRY_CAST(jx(extras, '$.sequenceActivityIndex') AS INTEGER) AS seq_idx,
    CASE WHEN k = 'change_activity_page' THEN TRY_CAST(jx(parameters, '$.new_page') AS INTEGER) END AS new_page,
    TRY_CAST(regexp_extract(regexp_extract(ap_url, '[?&]page=([^&#]+)', 1), '^page_(\d+)$', 1) AS BIGINT) AS page_raw,
    TRY_CAST(jx(extras, '$.activityPage') AS INTEGER) AS activity_page
  FROM e
), a AS (
  SELECT i.*,
    CASE
      WHEN kind = 'activities' THEN top_id
      WHEN kind = 'sequences' AND sa_id IS NOT NULL THEN sa_id
      WHEN kind = 'sequences' AND sa_pos IS NOT NULL THEN (SELECT activity_id FROM scratch.seq_activities q WHERE q.sequence_id = top_id AND q.seq_n = sa_pos)
      WHEN kind = 'sequences' AND seq_idx > 0 THEN (SELECT activity_id FROM scratch.seq_activities q WHERE q.sequence_id = top_id AND q.seq_n = seq_idx)
    END AS activity_id
  FROM i
), n AS (
  SELECT a.*,
    CASE
      WHEN new_page IS NOT NULL THEN new_page
      WHEN page_raw IS NOT NULL THEN coalesce(
        (SELECT p.position FROM scratch.pages p WHERE p.page_id = page_raw AND p.activity_id = a.activity_id), page_raw)
      ELSE activity_page
    END AS n
  FROM a
)
SELECT n.session, n.activity_id, n.n, p.page_id, (n.n = ep.end_n) AS at_end
FROM n
LEFT JOIN scratch.pages p ON p.activity_id = n.activity_id AND p.visible_n = n.n
LEFT JOIN scratch.end_page ep ON ep.activity_id = n.activity_id;

-- section: Sample questions
-- name: Sessions by application per month, last 12 months
-- note: Straight from events, with no building block: the last 12 months are a source_month filter.
WITH s AS (
  SELECT application, session, date_trunc('month', epoch_ms(min("timestamp")))::DATE AS month,
    bool_or(learner_key_hash IS NOT NULL) AS portal
  FROM events WHERE session <> '' AND source_month >= last12_month()
  GROUP BY 1, 2
)
SELECT month, application, count(*) AS sessions, count(*) FILTER (WHERE portal) AS portal_sessions
FROM s GROUP BY 1, 2 ORDER BY 1, sessions DESC;

-- name: CODAP v3 sessions per month and the share where someone did something
-- note: Needs the Sessions building block. Teacher sessions are left out.
SELECT month, count(*) AS sessions,
  round(100.0 * count(*) FILTER (WHERE interacted) / count(*), 1) AS pct_interacted
FROM scratch.sessions WHERE product = 'CODAP v3' AND NOT teacher GROUP BY month ORDER BY month;

-- name: Active students and classes per month and per school year
-- note: Needs the Runs building block. Portal tables are all-time, so these go back before the log window.
SELECT month, count(DISTINCT student_id) AS students, count(DISTINCT clazz_id) AS classes
FROM scratch.runs GROUP BY month ORDER BY month;
SELECT school_year, count(DISTINCT student_id) AS students FROM scratch.runs GROUP BY 1 ORDER BY 1;

-- name: Active students by US state, latest school year
-- note: Needs the Runs and Classes building blocks. States are as schools entered them; unknown is a large group.
SELECT clean_state(s.state) AS state, count(DISTINCT r.student_id) AS students, count(DISTINCT r.clazz_id) AS classes
FROM scratch.runs r
JOIN scratch.class_school cs ON cs.clazz_id = r.clazz_id
JOIN portal_schools s ON s.id = cs.school_id
JOIN portal_countries c ON c.id = s.country_id
WHERE r.school_year = (SELECT max(school_year) FROM scratch.runs) AND c.two_letter = 'US'
GROUP BY 1 ORDER BY students DESC;

-- name: Median active session length by product
-- note: Needs the Sessions building block. No product logs a session end, so lengths are approximate.
SELECT product, round(quantile_cont(active_ms, 0.5) / 60000, 1) AS median_active_min, count(*) AS sessions
FROM scratch.sessions WHERE own_events > 1 AND NOT teacher GROUP BY product ORDER BY sessions DESC;

-- name: Products shown inside the Activity Player, latest month
-- note: Needs the two LARA building blocks. One Activity Player session that showed CODAP counts here and as an
--   Activity Player session, so these rows can't be added to session counts.
SELECT k.product, count(DISTINCT a.session) AS ap_sessions
FROM scratch.ap_resolved a JOIN scratch.embed_keys k ON k.page_id = a.page_id
GROUP BY 1 ORDER BY 2 DESC;

-- name: Activity Player sessions that reached an activity's end page, latest month
-- note: Needs the two LARA building blocks.
SELECT activity_id, count(DISTINCT session) AS sessions, count(DISTINCT session) FILTER (WHERE at_end) AS reached_end
FROM scratch.ap_resolved WHERE activity_id IS NOT NULL GROUP BY 1 ORDER BY sessions DESC LIMIT 20;

-- name: CODAP plugins used in the latest month
-- note: Straight from events: the plugin name is in parameters for CODAP v3 and in event_value for CODAP v2.
SELECT application,
  CASE WHEN application = 'CODAPV3' THEN jx(parameters, '$.name')
       ELSE nullif(regexp_extract(event_value, 'name:\s*"?([^",}]+)', 1), '') END AS plugin,
  count(DISTINCT session) AS sessions
FROM events
WHERE source_month = latest_month()
  AND ((application = 'CODAPV3' AND event_key(event) = 'Add Plugin') OR (application = 'CODAP' AND event_key(event) = 'addGame'))
GROUP BY 1, 2 ORDER BY sessions DESC;

-- name: CODAP components created in the latest month
-- note: Straight from events: CODAP v3 names the tile type in parameters, CODAP v2 in the event name. CODAP v2 also
--   logs a create when it rebuilds a saved document, so its counts include document loads.
SELECT application,
  lower(CASE WHEN application = 'CODAPV3' THEN jx(parameters, '$.tileType')
             ELSE regexp_extract(event, '^Create (\w+) component', 1) END) AS component,
  count(*) AS creates, count(DISTINCT session) AS sessions
FROM events
WHERE source_month = latest_month()
  AND ((application = 'CODAPV3' AND event_key(event) = 'Create component')
    OR (application = 'CODAP' AND regexp_matches(event, '^Create \w+ component')))
GROUP BY 1, 2 ORDER BY creates DESC;

-- name: Assignments that reached the most students, last 12 months
-- note: Needs the Runs building block. Names of unpublished activities are masked as Activity <id>.
SELECT coalesce(a.name, sq.title, ru.name, ru.host) AS name,
  count(DISTINCT r.student_id) AS students, count(DISTINCT r.clazz_id) AS classes
FROM scratch.runs r
JOIN scratch.runnables ru USING (runnable_id)
LEFT JOIN lara_activities a ON a.id = ru.lara_activity_id
LEFT JOIN lara_sequences sq ON sq.id = ru.lara_sequence_id
WHERE r.month >= last12_date()
GROUP BY 1 ORDER BY students DESC LIMIT 20;

-- name: Portal students by product from the logs side, last 12 months
-- note: Needs the Sessions building block. Joins logs to the portal through learner_key_hash, on production portal
--   sessions only.
SELECT s.product, count(DISTINCT l.student_id) AS students, count(*) AS sessions
FROM scratch.sessions s JOIN portal_learners l ON l.learner_key_hash = s.learner_key_hash
WHERE s.learner_host = 'learn.concord.org' AND s.month >= last12_date()
GROUP BY 1 ORDER BY 2 DESC;

-- name: Replay one session's events in order
-- note: Put a session id in place of the subquery. Order by timestamp, never by row order.
SELECT epoch_ms("timestamp") AS utc_time, event, event_value, parameters
FROM events
WHERE application = 'CODAPV3'
  AND session = (SELECT session FROM events WHERE application = 'CODAPV3' AND session <> ''
                 AND source_month = latest_month() LIMIT 1)
ORDER BY "timestamp";
