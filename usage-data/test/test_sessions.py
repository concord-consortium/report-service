import os
import unittest

from helpers import TempDir, quiet_log

from lib import checks, duck, sessions

SCHEMA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "sql", "schema.sql")

# 300 sessions across eight applications (one in 37 rows has no session id), events a minute apart except in
# every third session, whose gaps are 40 minutes, teacher and CODAP extras, SageModeler values and learner keys on
# a quarter of the rows.
EVENTS = """
INSERT INTO events (id, session, application, activity, event, event_value, parameters, extras, "timestamp",
                    learner_host, learner_key_hash, source_month, source_file)
SELECT i::VARCHAR,
  CASE WHEN i % 37 = 0 THEN '' ELSE 's' || (i % 300)::VARCHAR END,
  ['CODAP', 'CODAPV3', 'Activity Player', 'CLUE', 'GeniStarDev', 'portal-report', NULL, ''][1 + (i % 300) % 8],
  'a',
  ['addGame', 'relationship formed', 'change_activity_page', 'Create component', 'select tile', 'session started',
   'interactive event: x', 'Add Plugin', 'DocumentLoaded', 'open'][1 + (i * 7) % 10],
  CASE WHEN i % 5 = 0 THEN 'name: "SageModeler"' ELSE 'v' END,
  '{}',
  CASE (i * 13) % 6 WHEN 0 THEN '{"appMode":"teacher edition"}' WHEN 1 THEN '{"role":"teacher"}'
       WHEN 2 THEN '{"interactive_url":"https://codap.concord.org/x"}' WHEN 3 THEN 'not json' ELSE '{}' END,
  1700000000000 + (i % 300) * 100000000 + (i // 300) * (CASE WHEN i % 3 = 0 THEN 2400000 ELSE 60000 END),
  CASE WHEN i % 4 = 0 THEN 'learn.concord.org' END,
  CASE WHEN i % 4 = 0 THEN md5(i::VARCHAR) || md5(i::VARCHAR) END,
  '2025/01', 'f'
FROM range(6000) r(i);
"""


class SessionsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = TempDir()
        self.d = self.tmp.__enter__()
        self.db = os.path.join(self.d, "logs.duckdb")
        duck.create(self.db)
        with open(SCHEMA) as fh:
            duck.run(self.db, fh.read())
        duck.run(self.db, EVENTS)
        self.work = os.path.join(self.d, "work")

    def tearDown(self):
        self.tmp.__exit__(None, None, None)

    def table(self):
        return duck.run(self.db, "FROM sessions ORDER BY application, session;", readonly=True)

    def test_slicing_changes_nothing(self):
        self.assertEqual(sessions.build(self.db, self.work, quiet_log, slices=1), 300)
        whole = self.table()
        sessions.build(self.db, self.work, quiet_log, slices=7)
        self.assertEqual(self.table(), whole)
        self.assertEqual(os.listdir(self.work), [])

    def test_the_data_exercises_every_flag(self):
        sessions.build(self.db, self.work, quiet_log)
        flags = duck.run(self.db, "SELECT count(DISTINCT product), count(*) FILTER (WHERE teacher), "
                                  "count(*) FILTER (WHERE NOT teacher), count(*) FILTER (WHERE sage), "
                                  "count(*) FILTER (WHERE forwarded_codap), count(*) FILTER (WHERE portal), "
                                  "count(*) FILTER (WHERE interacted), count(*) FILTER (WHERE active_ms < raw_ms), "
                                  "count(*) FILTER (WHERE own_events < n_events) FROM sessions;", readonly=True)[0]
        self.assertEqual(flags[0], "8")
        for n in flags[1:]:
            self.assertGreater(int(n), 0, flags)

    def test_flags_are_never_null(self):
        sessions.build(self.db, self.work, quiet_log)
        nulls = duck.run(self.db, "SELECT count(*) FILTER (WHERE teacher IS NULL), count(*) FILTER (WHERE sage IS NULL), "
                                  "count(*) FILTER (WHERE forwarded_codap IS NULL), count(*) FILTER (WHERE portal IS NULL), "
                                  "count(*) FILTER (WHERE product = 'CODAP v2') FROM sessions;", readonly=True)[0]
        self.assertGreater(int(nulls[4]), 0)
        self.assertEqual(nulls[:4], ["0", "0", "0", "0"])

    def test_idle_gaps_over_30_minutes_are_dropped(self):
        duck.run(self.db, "DELETE FROM events; INSERT INTO events (session, application, event, \"timestamp\", source_month) "
                          "VALUES ('x', 'CODAPV3', 'a', 0, '2025/01'), ('x', 'CODAPV3', 'b', 60000, '2025/01'), "
                          "('x', 'CODAPV3', 'c', 60000 + 31 * 60000, '2025/01'), ('x', 'CODAPV3', 'd', 60000 + 33 * 60000, '2025/01');")
        sessions.build(self.db, self.work, quiet_log)
        self.assertEqual(duck.run(self.db, "SELECT raw_ms, active_ms FROM sessions;", readonly=True),
                         [[str(34 * 60000), str(3 * 60000)]])

    def test_a_session_of_only_forwarded_events_has_zero_lengths(self):
        duck.run(self.db, "DELETE FROM events; INSERT INTO events (session, application, event, \"timestamp\", source_month) "
                          "VALUES ('x', 'Activity Player', 'interactive event: a', 0, '2025/01'), "
                          "('x', 'Activity Player', 'interactive event: b', 60000, '2025/01');")
        sessions.build(self.db, self.work, quiet_log)
        self.assertEqual(duck.run(self.db, "SELECT n_events, own_events, raw_ms, active_ms FROM sessions;", readonly=True),
                         [["2", "0", "0", "0"]])

    def test_a_session_with_no_application_keeps_its_active_time(self):
        duck.run(self.db, "DELETE FROM events; INSERT INTO events (session, application, event, \"timestamp\", source_month) "
                          "VALUES ('x', NULL, 'a', 0, '2025/01'), ('x', NULL, 'b', 60000, '2025/01');")
        sessions.build(self.db, self.work, quiet_log)
        self.assertEqual(duck.run(self.db, "SELECT product, own_events, raw_ms, active_ms FROM sessions;", readonly=True),
                         [["none (no application name)", "2", "60000", "60000"]])

    def test_a_production_hash_and_host_come_from_the_same_event(self):
        duck.run(self.db, "DELETE FROM events; INSERT INTO events (session, application, \"timestamp\", learner_host, "
                          "learner_key_hash, source_month, source_file) VALUES "
                          "('x', 'CODAPV3', 0, 'learn.concord.org', 'aaaa', '2025/01', 'f'), "
                          "('x', 'CODAPV3', 1, 'learn.staging.concord.org', 'ffff', '2025/01', 'f'), "
                          "('y', 'CODAPV3', 0, 'learn.staging.concord.org', 'ffff', '2025/01', 'f');")
        sessions.build(self.db, self.work, quiet_log)
        self.assertEqual(duck.run(self.db, "SELECT session, learner_host, learner_key_hash, portal FROM sessions "
                                           "ORDER BY session;", readonly=True),
                         [["x", "learn.concord.org", "aaaa", "true"], ["y", "learn.staging.concord.org", "ffff", "true"]])

    def test_check_passes_on_a_clean_build(self):
        sessions.build(self.db, self.work, quiet_log)
        checks.sessions(self.db)

    def test_check_fails_on_a_missing_session(self):
        sessions.build(self.db, self.work, quiet_log)
        duck.run(self.db, "DELETE FROM sessions WHERE session = 's1';")
        with self.assertRaisesRegex(checks.CheckFailed, "1 \\(application, session\\) pairs differ"):
            checks.sessions(self.db)

    def test_check_fails_on_a_session_renamed_with_the_same_count(self):
        sessions.build(self.db, self.work, quiet_log)
        duck.run(self.db, "UPDATE sessions SET session = 'invented' WHERE session = 's1';")
        with self.assertRaisesRegex(checks.CheckFailed, "2 \\(application, session\\) pairs differ"):
            checks.sessions(self.db)

    def test_check_passes_when_no_event_has_a_session(self):
        duck.run(self.db, "UPDATE events SET session = '';")
        sessions.build(self.db, self.work, quiet_log)
        checks.sessions(self.db)

    def test_check_fails_on_a_session_listed_twice(self):
        sessions.build(self.db, self.work, quiet_log)
        duck.run(self.db, "INSERT INTO sessions SELECT * REPLACE (0 AS n_events) FROM sessions WHERE session = 's1';")
        with self.assertRaisesRegex(checks.CheckFailed, "distinct"):
            checks.sessions(self.db)


if __name__ == "__main__":
    unittest.main()
