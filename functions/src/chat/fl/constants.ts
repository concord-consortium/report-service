import { FETCH_TIMEOUT_MS } from "../fetch-activity";

export const FL_API_VERSION = "2026-12-01";
// AP's own wait for a reply (activity-player transport-firestore.ts kReplyTimeoutMs).
export const AP_REPLY_TIMEOUT_MS = 75_000;
export const FL_CHAT_TIMEOUT_MS = 50_000;
export const FL_REQUEST_TIMEOUT_MS = 5_000;
// A lease's time for a call that may be tried twice: both tries, and the time to start each after
// the lease is taken.
export const FL_RETRIED_CALL_MS = 2 * FL_REQUEST_TIMEOUT_MS + 1_000;
// A delivery call that errors or times out is made again, identically, up to this many calls in all,
// this long apart.
export const FL_DELIVERY_ATTEMPTS = 3;
export const FL_DELIVERY_RETRY_DELAY_MS = 500;
// The longest a receipt's delivery calls can take, all attempts failing.
export const FL_DELIVERY_BUDGET_MS = FL_DELIVERY_ATTEMPTS * FL_REQUEST_TIMEOUT_MS
  + (FL_DELIVERY_ATTEMPTS - 1) * FL_DELIVERY_RETRY_DELAY_MS;
// The longest one invocation can spend on a ForeverLearning turn: the activity fetch, prepare,
// catalog, then the chat. The status check after a refusal is not counted: a refusal at the door
// answers at once, and one late in a stream can end a turn a few seconds past AP's wait.
export const FL_TURN_BUDGET_MS = FETCH_TIMEOUT_MS + 2 * FL_REQUEST_TIMEOUT_MS + FL_CHAT_TIMEOUT_MS;
// How long after a turn starts its lease waits end: a chat started then still ends inside AP's
// wait. A lease outlives its holder's call by the margin.
export const FL_LEASE_WAIT_MS = AP_REPLY_TIMEOUT_MS - FL_CHAT_TIMEOUT_MS - 3_000;
export const FL_LEASE_MARGIN_MS = 5_000;
// The wait before a chat answered 409 in progress is sent again.
export const FL_IN_PROGRESS_RETRY_MS = 1_000;
// How long logs and answers wait before preparing again a session that failed to prepare, so a queue
// of logs cannot spend the invocation waiting on the lease.
export const FL_PREPARE_RETRY_MS = 30_000;
// How long ForeverLearning keeps uploaded signals; a session's stored answers are relied on for nine
// tenths of it.
export const FL_ATTENTION_RETENTION_DAYS_DEFAULT = 30;
export const CHAT_FUNCTION_TIMEOUT_S = 120;
// Attention uploads: one per student at most this often (ForeverLearning takes 12 a minute), signals
// at most a day old, kept 2 hours past that, and a refused upload's skip.
export const FL_UPLOAD_SPACING_MS = 5_000;
export const FL_SIGNAL_MAX_AGE_MS = 24 * 3_600_000;
export const FL_SIGNAL_TTL_MS = FL_SIGNAL_MAX_AGE_MS + 2 * 3_600_000;
export const FL_UPLOAD_REFUSED_MS = 5 * 60_000;
// how long a recorded Attention safety level is kept
export const FL_SAFETY_RECEIPT_TTL_MS = 90 * 24 * 3_600_000;
// how long a session's kept catalog stays after it was read from ForeverLearning
export const FL_CATALOG_TTL_MS = 30 * 24 * 3_600_000;
// The least time before its deadline an upload is started with; with less left it waits for a later one.
export const FL_UPLOAD_MIN_CALL_MS = 1_000;
// The releases whose sessions take a tutor request's unsaved_answers, for a catalog answer with no accepts list.
// Every later release lists them there, so none is added; the list can go once no kept catalog answer lacks accepts.
export const FL_ATTENTION_RELEASES: readonly string[] = [
  "ap-learn-attention-v1", "ap-learn-task-reference-v1", "ap-learn-round-two-v1", "ap-learn-setting-changes-v1",
];
// How long a tutor request waits for the upload made just before it.
export const FL_ATTENTION_WAIT_MS = 3_000;
// The wait before each later check of an unsettled event turn, the last repeated, and how long after
// the turn checks go on (ForeverLearning refuses receipts after 24 hours).
export const FL_EVENT_RECHECK_MS = [67_000, 193_000, 251_000, 317_000];
export const FL_EVENT_RECHECK_MAX_MS = 24 * 3_600_000;
// How long after its drain starts an event turn, with its recovery, may run: a result fetch or resend
// after a lost answer still ends before the function timeout.
export const FL_EVENT_TURN_DEADLINE_MS = (CHAT_FUNCTION_TIMEOUT_S - 10) * 1000;
// How far into a receipt's invocation a relay that died may still be started: one takes at most a
// reservation's calls, its close and one held final's calls.
export const DEAD_RELAY_WINDOW_MS = CHAT_FUNCTION_TIMEOUT_S * 1000 - 3 * FL_DELIVERY_BUDGET_MS;
// The relays any receipt gets, each of FL_DELIVERY_ATTEMPTS calls, before it is given up.
export const FL_RECEIPT_RELAYS = 3;
// A lock older than this belongs to an invocation the function timeout has already ended.
export const STALE_LOCK_MS = (CHAT_FUNCTION_TIMEOUT_S + 30) * 1000;
