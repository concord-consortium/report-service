# ForeverLearning test fixtures

- `replays/`: captured. ForeverLearning's own replays, `replays/ap/` in its integration package `concord-integration-20261204-v1`, unchanged.
- `probes/`: captured. Response bodies only (no request headers) from the API probes against ForeverLearning's production AP API on 2026-12-04: the session's pinned catalog, session status active and closed, the message delivery receipts (reserved, rendered, reserved again after rendered), a 400 context refusal and a 403 refusal.
- `requests/`: captured. ForeverLearning's sanitized example request bodies (Terry Boyle, 2026-12-04): a corrected chat turn, a hosted interactive turn, a session preparation and a `system_event` turn.
- `synthetic/`: written by hand until ForeverLearning sends captures. The JSON refusals (409 `REQUEST_FAILED`, 409 `REQUEST_IN_PROGRESS`, 422 `IDEMPOTENCY_KEY_REUSED`, 429 `DEVELOPER_CAPACITY_LIMIT`, 503 `DEVELOPER_UNAVAILABLE`) carry the four fields `learn-guide-errors.md` says are always present; `tour-reply.sse` is `replays/hosted-new-http-1.sse` with a two-step tour directive built from `ap.response.v1`, its steps on two interactives (`reference-interactive`, then `wind-interactive`) so a binding shows which step it came from.
- `activity-14384.json`, `activity-14385.json`: captured. The production authoring API's JSON for the Wildfire activities "Earth, Wind, and Wildfire" and "Growth of a Wildfire" (`https://authoring.concord.org/api/v1/activities/<id>.json`, fetched 2026-12-08), both in sequence 855 of the catalog capture.

No test reads `requests/prepare-session.json`, `replays/manifest.json` or the `replays/isolation-recheck-*.response.json` files; they are kept as ForeverLearning's reference examples alongside the captures the tests replay.
