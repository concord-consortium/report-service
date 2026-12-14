import { FETCH_TIMEOUT_MS } from "../fetch-activity";

export const FL_API_VERSION = "2026-12-01";
// AP's own wait for a reply (activity-player transport-firestore.ts kReplyTimeoutMs).
export const AP_REPLY_TIMEOUT_MS = 75_000;
export const FL_CHAT_TIMEOUT_MS = 50_000;
export const FL_REQUEST_TIMEOUT_MS = 5_000;
// The longest one invocation can spend on a ForeverLearning turn: the activity fetch, prepare,
// catalog, then the chat. The status check after a refusal is not counted: a refusal at the door
// answers at once, and one late in a stream can end a turn a few seconds past AP's wait.
export const FL_TURN_BUDGET_MS = FETCH_TIMEOUT_MS + 2 * FL_REQUEST_TIMEOUT_MS + FL_CHAT_TIMEOUT_MS;
// How long after a turn starts its lease waits end: a chat started then still ends inside AP's
// wait. A lease outlives its holder's call by the margin.
export const FL_LEASE_WAIT_MS = AP_REPLY_TIMEOUT_MS - FL_CHAT_TIMEOUT_MS - 3_000;
export const FL_LEASE_MARGIN_MS = 5_000;
export const CHAT_FUNCTION_TIMEOUT_S = 120;
// A lock older than this belongs to an invocation the function timeout has already ended.
export const STALE_LOCK_MS = (CHAT_FUNCTION_TIMEOUT_S + 30) * 1000;
