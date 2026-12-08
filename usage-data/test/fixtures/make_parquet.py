"""Writes fixture log months shaped like processed_logs_with_id, with DuckDB."""

import json
import os
import subprocess

from helpers import FIXTURE_KEY

COLUMNS = ["id", "session", "username", "application", "activity", "event", "event_value", "time",
           "parameters", "extras", "run_remote_endpoint", "timestamp"]
LEARNER_KEY = FIXTURE_KEY
FULL_NAME = "Jane Fullname-MUST-NOT-LEAK"


def row(**kw):
    base = {c: None for c in COLUMNS}
    base.update(kw)
    return base


MONTHS = {
    "2025/01": {
        "01/14/a.parquet": [
            row(id="1", session="s-ap", username=FULL_NAME, application="Activity Player",
                activity=f"https://authoring.concord.org/api/v1/activities/2.json?learner={LEARNER_KEY}",
                event="change_activity_page", event_value=f"left page 2 for learner {LEARNER_KEY}",
                parameters=json.dumps({"new_page": 3, "learner": LEARNER_KEY}),
                extras=json.dumps({"url": "https://activity-player.concord.org/?page=page_3",
                                   "activityPage": 2, "appMode": "student",
                                   "runRemoteEndpoint": f"https://learn.concord.org/dataservice/external_activity_data/{LEARNER_KEY}"}),
                run_remote_endpoint=f"https://learn.concord.org/dataservice/external_activity_data/{LEARNER_KEY}",
                time=1736866800, timestamp=1736866800123),
            row(id="2", session="s-codap", username="student 9", application="CODAP", event="addGame",
                event_value='name: "Sampler", url: "https://codap.concord.org/plugins/sampler/index.html?x=42"',
                run_remote_endpoint="https://learn.concord.org/dataservice/external_activity_data/42",
                time=1736866900, timestamp=1736866900456),
        ],
        "02/09/b.parquet": [
            row(id="3", session="s-v3", application="CODAPV3", event="Create component",
                parameters=json.dumps({"tileType": "Graph"}), time=1736950000, timestamp=1736950000789),
        ],
    },
    "2025/02": {
        "03/10/c.parquet": [
            row(id="4", session="s-v3", application="CODAPV3", event="Opened document",
                parameters=json.dumps({"url": "https://codap-resources.concord.org/examples/x.codap?secret=1"}),
                time=1738576800, timestamp=1738576800000),
        ],
    },
}


def write(root, months=MONTHS, empty=None):
    """Writes the months under root/YYYY/MM/...; empty names a relative path to write with no rows."""
    for month, files in months.items():
        for rel, rows in files.items():
            write_file(os.path.join(root, month, rel), rows)
    if empty:
        write_file(os.path.join(root, empty), [])


def write_file(path, rows):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    types = {c: "VARCHAR" for c in COLUMNS}
    types["time"] = types["timestamp"] = "BIGINT"
    jl = path + ".jsonl"
    with open(jl, "w") as fh:
        for r in rows:
            fh.write(json.dumps(r) + "\n")
    cols = ", ".join(f"'{c}': '{t}'" for c, t in types.items())
    subprocess.run(["duckdb", "-c", f"COPY (SELECT * FROM read_json('{jl}', columns = {{{cols}}}, format = 'newline_delimited') "
                    f"{'' if rows else 'LIMIT 0'}) TO '{path}' (FORMAT parquet);"], check=True, capture_output=True)
    os.remove(jl)
