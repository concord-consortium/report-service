"""The check that must pass before anything is uploaded."""

from lib import duck


class CheckFailed(Exception):
    pass


def sessions(logs_db):
    """Every (application, session) of the events that have a session is one
    sessions row counting exactly its events, and there are no other rows."""
    differing, rows, pairs = (int(v) for v in duck.run(logs_db,
        "SELECT (SELECT count(*) FROM (SELECT application, session, count(*) AS n FROM events WHERE session <> '' "
        "GROUP BY ALL) e FULL JOIN sessions s ON s.application IS NOT DISTINCT FROM e.application "
        "AND s.session = e.session WHERE e.n IS DISTINCT FROM s.n_events), "
        "(SELECT count(*) FROM sessions), (SELECT count(*) FROM (SELECT DISTINCT application, session FROM sessions));",
        readonly=True)[0])
    if pairs != rows:
        raise CheckFailed(f"sessions: {rows} rows but {pairs} distinct (application, session) pairs")
    if differing:
        raise CheckFailed(f"sessions: {differing} (application, session) pairs differ from the events they count")
