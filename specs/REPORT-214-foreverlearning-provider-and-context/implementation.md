# Implementation Plan: ForeverLearning provider and context in the chat backend

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-214
**Requirements Spec**: [requirements.md](requirements.md)
**Status**: **In Development**

## Implementation Plan

The plan builds on REPORT-213's code, which this branch sits on (local branch `REPORT-213`; the "Chat tutor" section of `functions/README.md` describes it), all under `functions/src/chat/`: `codes.ts` (`ChatErrorCode`, `ChatTurnError`, `errorCodeOf`, `asProviderError`), `owner.ts` (`pickOwnerFields`, `sameOwner`), `conversation.ts` (`Conversation`, `placeOf`), `session.ts` (`SessionDoc`, `sessionRef`, `addSessionWrite`), `learner.ts` (`learnerRef`, `ensureLearner`, `providerStateWrite`), `provider.ts` (`TutorProvider`, `ChatTurn`, `TurnResult`, `RecoveryRequest`, `RecoveryResult`, `createProviderRegistry`), `assistants.ts` (`resolveAssistant`), `normalize.ts` (`normalizeResourceUrl`, `activityKey`), `find-page.ts`, `handle-create.ts` (`handleMessageCreate`, `handleWake`, and `lockAndDrain(conversation, ownerFields, deps, trigger)`), `recovery.ts` (`runRecovery`, `consumeControl`) and `drain.ts` (`processAndDrain`, `acquireLock`, the per-provider turn cap with `chatTutorWake`, and recovery controls taken in the loop in `createdAt` order with the turns, a control unconsumed until it has `processedAt`). Where this plan changes one of those files it says so; everything new lives under `functions/src/chat/fl/`. Code follows the repo's brace style (every `if` and `return` in braces).

Run the unit tests with `cd functions && npx jest <file>`; the emulator tests (`*.emulator.test.ts`, as REPORT-213's) with `npx firebase emulators:exec --only firestore "cd functions && npx jest <file>"`.

### Contract files, SSE parser, fixtures and the test environment

**Summary**: The pieces every later step uses and none of which touches the drain: the vendored ForeverLearning schemas with their `ajv` validators, the SSE parser ported from CLUE, the replay and probe fixtures, and a jest environment with Node 22's `fetch`. Nothing is wired in yet.

**Files affected**:
- `functions/package.json`: `ajv` `^6.12.6` as a direct dependency (today only transitive; 6.12.6 is the version the throwaway check validated with); jest `testEnvironment` set to the new environment.
- `functions/src/chat/fl/schemas/` (new): `ap.context.v1.schema.json`, `ap.response.v1.schema.json`, `ap.delivery-request.v1.schema.json`, `ap.delivery-receipt.v1.schema.json`, copied byte for byte from the package's `contracts/ap/schemas/`, plus `README.md` naming the package (`concord-integration-20261204-v1`) and each file's sha256.
- `functions/src/chat/fl/validate.ts`, `validate.test.ts` (new).
- `functions/src/chat/fl/sse.ts`, `sse.test.ts` (new).
- `functions/src/chat/fl/__fixtures__/` (new): `replays/` (the package's `replays/ap/*`), `probes/` (the response bodies only, no request headers, of the probe captures for catalog, session status active and closed, delivery reserved, rendered and reserved-after-rendered, the 400 context refusal and the 403), `requests/` (Terry's `corrected-chat.json`, `hosted-interactive-chat.sanitized.json`, `prepare-session.json`, `system-event-chat.sanitized.json`), and `synthetic/` (JSON refusals for 409 `REQUEST_FAILED`, 409 `REQUEST_IN_PROGRESS`, 422 `IDEMPOTENCY_KEY_REUSED`, 429 `DEVELOPER_CAPACITY_LIMIT`, 503 `DEVELOPER_UNAVAILABLE`, built from `learn-guide-errors.md`'s four always-present fields, and a tour reply built from `ap.response.v1`), with a `README.md` saying which files are captured and which are synthetic, to be replaced when ForeverLearning sends captures.
- `functions/test-env/node22-environment.js` (new).

**Estimated diff size**: ~330 lines of code and tests, plus the copied fixtures and schemas.

```js
// test-env/node22-environment.js
// jest 24's node environment runs tests in a fresh context without Node's fetch API; the
// ForeverLearning client and its stub tests need the real one.
const NodeEnvironment = require("jest-environment-node");

class Node22Environment extends NodeEnvironment {
  async setup() {
    await super.setup();
    for (const name of ["fetch", "Response", "Request", "Headers", "AbortController", "ReadableStream"]) {
      this.global[name] = globalThis[name];
    }
  }
}

module.exports = Node22Environment;
```

`fetch-activity.test.ts` stubs `global.fetch` per test and keeps doing so; its header note about jest lacking `fetch` is updated to say the environment now supplies Node's, which the test replaces. Its no-op `AbortController` fallback (`fetch-activity.test.ts:15`) and the one in `stubActivityFetch` (`test-helpers.ts:15-17`, with its note at `:6`) are deleted with their comments, since the environment always supplies the real one; so are `fetch-activity.test.ts`'s `TextEncoder`/`TextDecoder` polyfill, `package.json`'s jest `testURL`, and the per-file `@jest-environment node` docblocks in the seven tests that had them.

```ts
// fl/validate.ts
import Ajv from "ajv";
import contextSchema from "./schemas/ap.context.v1.schema.json";
import responseSchema from "./schemas/ap.response.v1.schema.json";

export const MAX_CONTEXT_BYTES = 24_576;

const ajv = new Ajv({ allErrors: true });
const contextValidator = ajv.compile(contextSchema);
const responseValidator = ajv.compile(responseSchema);

export interface Validation {
  ok: boolean;
  errors: string[];
}

function result(valid: boolean, errors: Ajv.ErrorObject[] | null | undefined): Validation {
  return { ok: valid, errors: (errors ?? []).map(e => `${e.dataPath || "/"} ${e.message}`) };
}

export function validateContext(packet: unknown): Validation {
  const bytes = Buffer.byteLength(JSON.stringify(packet), "utf8");
  if (bytes > MAX_CONTEXT_BYTES) {
    return { ok: false, errors: [`context is ${bytes} bytes, over ${MAX_CONTEXT_BYTES}`] };
  }
  return result(contextValidator(packet) as boolean, contextValidator.errors);
}

export function validateResponse(packet: unknown): Validation {
  return result(responseValidator(packet) as boolean, responseValidator.errors);
}
```

`functions/tsconfig.json` already sets `resolveJsonModule` and `esModuleInterop` (and `lift.test.ts` imports a JSON file the same way), so `tsc` emits the imported schemas into `lib/` with no build change.

`sse.ts` is `SseParser` and `SseEvent` from collaborative-learning `shared/fl-packet/sse.ts` (the class and `parseBlock` only), with its header rewritten for the AP stream: one `display` content part holding the whole `ap.response_packet.v1`, no `conversation` part, no token streaming. Its CLUE header text about two interleaved parts is not carried over, since it describes a stream the AP contract does not send.

Tests:
- `validate.test.ts`: Terry's `corrected-chat.json` context validates; the same with a 1501-character `task_prompt`, a 65-character detail string, an object detail, a missing `between_turn_activity` and a 13-event list each fail with a message naming the path; a packet padded past 24,576 bytes fails on size; every replay's display packet validates against the response schema.
- `sse.test.ts`: each replay file fed whole, fed one byte at a time and fed in CRLF form yields the same event list (`metadata` through `done`); a malformed `data:` line is skipped without losing the next event; `injected-post-publication-error.sse` yields `metadata`, `content`, `error`.

---

### ForeverLearning client and delivery mapping

**Summary**: The HTTP client for the AP lifecycle (R7), the stream collector (R9) and the mapping from ForeverLearning's refusals to AP-156's delivery states (R24), tested against fake `fetch` responses built from the fixtures. No Firestore.

**Files affected**:
- `functions/src/chat/fl/constants.ts` (new): API version, timeouts, the lease's wait, function timeout and the stale-lock window.
- `functions/src/chat/fl/errors.ts`, `errors.test.ts` (new).
- `functions/src/chat/fl/client.ts`, `client.test.ts` (new).
- `functions/src/chat/codes.ts`: `CONTEXT_INVALID`, `CATALOG_MISMATCH` and `SESSION_BUSY` added to `ChatErrorCode`.

**Estimated diff size**: ~470 lines

```ts
// fl/constants.ts
export const FL_API_VERSION = "2026-12-01";
// AP's own wait for a reply (activity-player transport-firestore.ts kReplyTimeoutMs).
export const AP_REPLY_TIMEOUT_MS = 75_000;
export const FL_CHAT_TIMEOUT_MS = 50_000;
export const FL_REQUEST_TIMEOUT_MS = 5_000;
// The longest one invocation can spend on a ForeverLearning turn: the activity fetch
// (fetch-activity.ts FETCH_TIMEOUT_MS), prepare, catalog, then the chat; the status check after a
// 403 follows a refusal that answered at once, so it never adds to a long chat.
export const FL_TURN_BUDGET_MS = 8_000 + 2 * FL_REQUEST_TIMEOUT_MS + FL_CHAT_TIMEOUT_MS;
// How long after a turn starts its lease waits end (R31, R36): a chat started then still ends
// inside AP's wait. A lease outlives its holder's call by the margin.
export const FL_LEASE_WAIT_MS = AP_REPLY_TIMEOUT_MS - FL_CHAT_TIMEOUT_MS - 3_000;
export const FL_LEASE_MARGIN_MS = 5_000;
export const CHAT_FUNCTION_TIMEOUT_S = 120;
export const STALE_LOCK_MS = (CHAT_FUNCTION_TIMEOUT_S + 30) * 1000;
```

`drain.ts`'s `STALE_LOCK_MS` and its comment (`drain.ts:21-25`) are replaced by an import of this one, and `fetch-activity.ts` exports `FETCH_TIMEOUT_MS` so `constants.test.ts` can assert the 8,000 it adds is that value. `constants.test.ts` asserts the chain R31 states: `FL_CHAT_TIMEOUT_MS < FL_TURN_BUDGET_MS < AP_REPLY_TIMEOUT_MS`, `FL_TURN_BUDGET_MS - FL_CHAT_TIMEOUT_MS < FL_LEASE_WAIT_MS` (a turn that never waits starts its chat before the deadline), `FL_LEASE_WAIT_MS + FL_CHAT_TIMEOUT_MS < AP_REPLY_TIMEOUT_MS`, `FL_TURN_BUDGET_MS < CHAT_FUNCTION_TIMEOUT_S * 1000 < STALE_LOCK_MS`, and `FETCH_TIMEOUT_MS === 8_000`.

```ts
// fl/errors.ts
export type DeliveryState = "retryable" | "unknown" | "blocked" | "failed" | "closed";

// A turn whose outcome the conversation must record as a delivery (AP-156 C3, C5): the drain
// writes it on the parent with a notice and stops draining; it is never stepped over.
export class DeliveryFailure extends Error {
  constructor(public readonly state: DeliveryState, public readonly code: string,
              public readonly requestId?: string) {
    super(`ForeverLearning delivery ${state} (${code})`);
    this.name = "DeliveryFailure";
    Object.setPrototypeOf(this, DeliveryFailure.prototype);
  }
}

// A 403 DEVELOPER_OPERATION_REFUSED: closed or blocked only once the session status is known (R6).
export class SessionRefused extends Error {
  constructor(public readonly requestId?: string) {
    super("ForeverLearning refused the session (DEVELOPER_OPERATION_REFUSED)");
    this.name = "SessionRefused";
    Object.setPrototypeOf(this, SessionRefused.prototype);
  }
}

const FAILED = new Set(["DEVELOPER_POLICY_BLOCKED", "DEVELOPER_INVALID_REQUEST"]);
const RETRYABLE = new Set(["DEVELOPER_WORKLOAD_REVIEW_REQUIRED", "REQUEST_FAILED"]);
const UNKNOWN = new Set(["REQUEST_IN_PROGRESS", "DEVELOPER_UNAVAILABLE"]);
const BLOCKED = new Set(["DEVELOPER_WORKSPACE_NOT_READY", "IDEMPOTENCY_KEY_REUSED"]);

// AP-156 C5's table: by ForeverLearning's code, never by the HTTP status alone. A refusal is
// "before acceptance" when ForeverLearning answered with an error body and no stream began.
export function refusalFailure(status: number, code: string | undefined, requestId?: string): DeliveryFailure | SessionRefused {
  if (code === "DEVELOPER_OPERATION_REFUSED") {
    return new SessionRefused(requestId);
  }
  if (code && FAILED.has(code)) {
    return new DeliveryFailure("failed", code, requestId);
  }
  if (status === 402 || (code && BLOCKED.has(code))) {
    return new DeliveryFailure("blocked", code ?? `HTTP_${status}`, requestId);
  }
  if (code && UNKNOWN.has(code)) {
    return new DeliveryFailure("unknown", code, requestId);
  }
  if (code && (RETRYABLE.has(code) || status < 500)) {
    return new DeliveryFailure("retryable", code, requestId);
  }
  return new DeliveryFailure("unknown", code ?? `HTTP_${status}`, requestId);
}

export const unconfirmed = (requestId?: string) => new DeliveryFailure("unknown", "DELIVERY_UNCONFIRMED", requestId);
```

A stream `error` event goes through a second mapping in the same file, `streamFailure(code, requestId)`: the same table by code, with a code outside it `unknown` (the client section below gives the details).

`errors.test.ts` covers every row of C5's table plus a 400 `DEVELOPER_INVALID_REQUEST` (`failed`, with its `field` and `issue` logged), a 400 with another code (retryable), a 429 (retryable), a 500 with no code (`unknown`, `HTTP_500`) and a 402 with no code (`blocked`, `HTTP_402`).

```ts
// fl/client.ts (shape; bodies abbreviated where they only build fetch calls)
export interface FlConfig {
  baseUrl: string;
  assignmentId: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  chatTimeoutMs?: number;      // FL_CHAT_TIMEOUT_MS; tests shorten it
  requestTimeoutMs?: number;   // FL_REQUEST_TIMEOUT_MS
}

export interface CollectedTurn {
  requestId: string;
  sessionId: string;
  packet: unknown;             // the parsed display part, not yet validated
  sessionEnded: boolean;
}

export interface FlClient {
  prepare(userId: string, key: string, setup: object): Promise<{ sessionId: string }>;
  catalog(userId: string, sessionId: string): Promise<ApCatalog>;
  sessionStatus(userId: string, sessionId: string): Promise<"active" | "closed" | "unknown">;
  // Sends a saved body under its saved key; onRequestId runs as soon as the metadata event arrives.
  chat(userId: string, key: string, body: string, onRequestId: (id: string) => Promise<void>): Promise<CollectedTurn>;
  delivery(userId: string, sessionId: string, request: ApDeliveryRequest): Promise<{ mayPresent: boolean }>;
}
```

Behavior the tests pin down:
- Every request sends `Authorization: Bearer`, `X-Assignment-Id`, `X-User-Id`, `FL-API-Version`; `prepare` and `chat` send `Idempotency-Key`; `chat` sends `Accept: application/json, text/event-stream` (the header the probes sent when a suppressed event came back as a JSON receipt) and the saved body string unchanged (asserted byte for byte).
- Every request has an `AbortController` timeout (`chatTimeoutMs` for `chat`, `requestTimeoutMs` otherwise). For `chat`, a timeout, a network failure, a stream read failure, an `error` event (its `code` kept when it is one of C5's, and `DEVELOPER_OPERATION_REFUSED` a `SessionRefused` for the status check), or a stream ending without any of `metadata.request_id`, one parseable `display` part, `display_complete`, `safety_status`, `quest_receipt` and `done` throws `unconfirmed(requestId)` (or the event's state); a non-2xx answer throws `refusalFailure(status, json.code, json.request_id)`. The `request_id` of an error body is kept as the failure's `requestId`: `learn-guide-recovery.md` makes it the request's own id when an accepted request fails before its response begins, and REPORT-216's `/recover` reads it. A refusal's `field` and `issue` are logged.
- `sessionStatus` reads `GET /v1/session/status?session_id=` and returns `"unknown"` on any failure, which R6 treats as `blocked`.
- `prepare` and `catalog` failures (a timeout, a network failure, a non-2xx answer) throw `ChatTurnError("PROVIDER_ERROR")`: nothing is reserved yet, so there is nothing to recover, and the head unit runs again on the next trigger, as an authoring fetch failure does. Only `chat` maps refusals through `refusalFailure`, so every `retryable`, `unknown` or `failed` delivery has a saved reservation for `recover` to resend.
- `delivery` posts `APDeliveryRequest` and returns `may_present`.

`client.test.ts` drives a fake `fetchImpl` that answers with the fixtures: a normal reply (`hosted-new-http-1.sse`), a `no_reply` (`local-v3-no-reply.sse`), `session_ended` (`hosted-end-http-0.sse`), the injected error, a body cut after `metadata` (asserting `unknown` with the metadata's request id), a fetch that never resolves (with `chatTimeoutMs: 50`), each synthetic refusal, the probe 403, both status captures and the three delivery captures.

---

### Context packet and between-turn interval

**Summary**: Pure builders for the `ap.context_packet.v1` (R13 to R17) and its empty between-turn interval (R18, R20), unit tested against the catalog capture and production activity 14384's JSON.

**Files affected**:
- `functions/src/chat/fl/catalog.ts`, `catalog.test.ts` (new): `ApCatalog` types, `catalogPlace(catalog, activityId, pageId)`, and an in-memory cache keyed by session id (a pinned catalog never changes for its session), bounded at 50 sessions.
- `functions/src/chat/fl/task-prompt.ts`, `task-prompt.test.ts` (new).
- `functions/src/chat/fl/interval.ts`, `interval.test.ts` (new): `newInterval`, `betweenTurnActivity`, `acceptInterval`.
- `functions/src/chat/fl/packet.ts`, `packet.test.ts` (new): `buildContext`.
- `functions/src/chat/fl/__fixtures__/activity-14384.json` and `activity-14385.json` (new): the production activity JSON, fetched once and committed for the tests (14385 serves the provider test's second activity).

**Estimated diff size**: ~330 lines

```ts
// fl/interval.ts
// Every turn reports an empty, unobserved interval (R18): no activity is collected into turns.
export interface Interval {
  captureEpoch: string;
  acceptedRevision: number;   // the last revision ForeverLearning accepted for this epoch
}

export const newInterval = (epoch: string): Interval => ({ captureEpoch: epoch, acceptedRevision: 0 });

export function betweenTurnActivity(interval: Interval): object {
  const revision = String(interval.acceptedRevision);
  return {
    capture_epoch: interval.captureEpoch, from_revision: revision, to_revision: revision, events: [],
    provenance: { producer: "concord.activity-player", capture: "observed", adapter_version: ADAPTER_VERSION },
    completeness: { collection_active: true, coalesced: 0, dropped: 0, unknown_periods: true },
  };
}

// Advances only from the reply's accepted interval, and only for this epoch (R20).
export function acceptInterval(interval: Interval,
                               accepted: { capture_epoch: string; to_revision: string } | null): Interval { /* ... */ }
```

`ADAPTER_VERSION` is a constant in this file. Tests: `betweenTurnActivity(newInterval(e))` validates inside a packet and equals the expected object (`from_revision === to_revision === "0"`, `events: []`, the four completeness values); `acceptInterval` with a matching epoch moves `acceptedRevision` to the accepted `to_revision`, and with another epoch or `null` returns the interval unchanged.

```ts
// fl/task-prompt.ts
export const MAX_TASK_PROMPT = 1500;

// R16: every visible question's authored prompt is kept; visible text blocks fill what is left,
// in authored order; the page name (else "Page <n>") stands in for an empty page.
export function taskPrompt(activity: Activity, page: Page): string { /* ... */ }
```

It walks `getVisibleSections` and `getVisibleEmbeddables` (as `assemblePageContext` does), takes `prompt` from a question's parsed `authored_state` and `content` from an `Embeddable::Xhtml`, strips tags (inline tags such as `<b>` and `<sub>` join their text to its neighbors, any other tag separates like a space), decodes numeric entities, the five XML entities, `&nbsp;` and the typographic ones authored text uses (`&rsquo;`, `&mdash;` and the like; activity 14385 has them), leaves an unknown entity as written, and collapses whitespace. When the question prompts alone exceed 1,500 characters they are cut on a word boundary and no text block is added (R16). Tests on `activity-14384.json`: page 164319 (2,059 characters of text and prompts) keeps all four question prompts and comes out at most 1,500 characters ending on a word; a synthetic page with 1,600 characters of prompts comes out at most 1,500 characters ending on a word; page 164321 (775) is the whole text in authored order; page 164325 (nothing) gives its page name; a prompt containing `<b>`, `<sub>`, `&amp;`, `&rsquo;` and numeric entities comes out as plain text; a text block whose first word does not fit the room left is left out rather than cut mid-word.

```ts
// fl/packet.ts
export interface ContextInput {
  catalog: ApCatalog;
  activity: Activity;
  page: Page;
  doc: DocumentData;            // the unit's doc (a user doc in this story)
  lessonId: string;             // the URL resolveActivityUrl returned: host plus activityId, never activityUrl whole (R16)
  trace: { clientRequestId: string; investigationId: string; turn: number };
  between: object;              // betweenTurnActivity(interval)
}

// Throws PermanentUnitError("…", "CATALOG_MISMATCH") when the activity, the page or page:<id>
// is not in the pinned catalog (R16).
export function buildContext(input: ContextInput): object { /* ... */ }
```

`sequence_id` is the doc's `activityUrl` sequence id (via REPORT-213's `normalizeResourceUrl`) when the catalog activity lists it, else the activity's first `sequence_ids` entry. Tests: the built packet for page 164319 with the catalog capture validates (`validateContext`) and equals the expected object; a sequence URL picks 855; a standalone activity URL picks the catalog's first; an activity missing from the catalog, a page missing from it, a page whose `task_ids` lack `page:<id>` and a catalog activity with no `sequence_ids` each throw `CATALOG_MISMATCH`.

---

### Seam additions for delivery

**Summary**: The drain and seam additions REPORT-213 leaves to this story, provider-neutral and tested with a fake provider: richer replies, a server-only reply record, a pending-delivery hook, recorded delivery failures, the queue fence and the reset on a match change. OpenAI's behavior is unchanged.

**Files affected**:
- `functions/src/chat/provider.ts`: additions below.
- `functions/src/chat/drain.ts`: the commit, the fence, the failure branch and the reset.
- `functions/src/chat/delivery.ts`, `delivery.emulator.test.ts` (new): `recordPending`, `recordFailure`, `deliveryFence`.
- `functions/src/chat/codes.ts`: `asProviderError` lets `DeliveryFailure` through.
- `functions/src/chat/handle-create.ts`: the catch skips its status write for a `RecordedDelivery`.

**Estimated diff size**: ~380 lines

```ts
// provider.ts, additions
export interface Highlight {
  label: string;
  op?: "highlight" | "focus";
}

export interface Reply {
  userText: string | null;
  highlights?: Highlight[];
  needsReservation?: boolean;
  historyOnly?: boolean;
}

export interface TurnResult {
  reply: Reply | null;
  state: Record<string, unknown>;
  learnerState?: Record<string, unknown>;
  // Written beside the session doc as server/reply-<assistant doc id>, in the reply's commit.
  replyRecord?: Record<string, unknown>;
  // Server-only docs under {parentPath}/server/ to set (a map) or delete (null), in the same commit.
  serverDocs?: Record<string, Record<string, unknown> | null>;
  // A delivery notice the reply resolves (a retry that succeeded): {resolved: true, resolution}.
  resolvesNotice?: { noticeId: string; resolution: "recovered" };
}

export interface ChatTurn {
  // ...REPORT-213's fields, plus:
  // Marks the conversation's request as dispatched (AP-156 C5: unknown, REQUEST_PENDING, generating).
  markPending(requestId?: string): Promise<void>;
}
```

`drain.ts`:
- **Fence (R25).** Before the loop, `deliveryFence(parent)` on the parent the drain read at its start (the Recovery step first runs a held queue's recovery controls and fences on the parent as they leave it): no `delivery` lets the loop run; a `delivery` whose `code` is `REQUEST_PENDING` (a drain that died after dispatch, whose lock was reclaimed) is turned into a recorded `unknown` failure with `DELIVERY_UNCONFIRMED` for its `messageId` and the drain returns (unless that message no longer exists: then there is nothing to recover, so the `delivery` is deleted and the drain runs); any other `delivery` leaves the queue untouched and the drain settles the parent to `status: "error"` (the row stays) and returns.
- **Reset (R2).** `state` passed to `processTurn` is `{}` when `session.provider !== providerId || (session.assistantId ?? null) !== (assistant?.id ?? null)`, and the session's `providerState[providerId]` is replaced by the result's state as usual.
- **Commit.** The assistant doc is created with a known id (`const replyRef = messagesCol.doc()`); the batch adds `needsReservation`, `historyOnly` when true, highlight entries as returned, `server/reply-${replyRef.id}` from `replyRecord`, each `serverDocs` entry, the notice update from `resolvesNotice` (left out when that notice does not exist, so a missing notice never costs the reply), and `delivery: FieldValue.delete()` on the parent beside the cursor (a no-op for OpenAI conversations, which never have one).
- **Failure.** A `DeliveryFailure` from `processTurn` is not a skip: the drain's catch (`drain.ts:344-371`) handles it before its rethrow of non-permanent errors: it calls `recordFailure(ctx, unit, failure)` and throws `RecordedDelivery`, which `lockAndDrain`'s catch (`handle-create.ts:49-57`) logs without writing `status` or `errorCode` (the failure already released the lock; a recovery invocation may own the conversation by then).

```ts
// delivery.ts
// The parent's delivery map and the transcript notice for a failed ForeverLearning turn
// (AP-156 C3, C4, C5). One batch: delivery + status:"error" + lock release + notice.
export async function recordFailure(ctx: DrainContext, unit: ChatUnit, f: DeliveryFailure): Promise<void> {
  const source = unit.docs[unit.docs.length - 1];
  const delivery = {
    id: randomUUID(), messageId: source.id, state: f.state, code: f.code,
    ...(f.requestId ? { requestId: f.requestId } : {}),
  };
  const data = source.data();
  const batch = admin.firestore().batch();
  batch.set(ctx.parentRef, { delivery, status: "error", lockedAt: FieldValue.delete() }, { merge: true });
  batch.set(ctx.messagesCol.doc(`delivery-${delivery.id}`), {
    kind: "delivery", notice: f.state, sourceMessageId: source.id, code: f.code, resolved: false,
    activityId: data.activityId, pageId: data.pageId, createdAt: FieldValue.serverTimestamp(),
    ...pickOwnerFields(data),
  });
  await batch.commit();
}
```

`recordFailure` writes one notice per failure, `delivery-<delivery.id>`, so a retried message that fails again gets a second notice and the first is only ever marked resolved (AP-156 C4 lets the backend update only `resolved` and `resolution`). `recordPending` sets `{delivery: {id, messageId, state: "unknown", code: "REQUEST_PENDING", requestId?}}` with merge; `status` is already `"generating"` under the lock.

Tests (`delivery.emulator.test.ts`, a fake provider registered as `fake` on a learner conversation): a reply with `needsReservation`, highlights and a `replyRecord` writes all three and the record at `server/reply-<id>`; a `DeliveryFailure("retryable", "REQUEST_FAILED", "req_1")` leaves `delivery` with those fields, `status: "error"`, no `lockedAt`, one notice, the cursor unmoved and the fake called once; a second `user` doc then created is not answered (fence) and `status` stays `error`; a parent seeded with a `REQUEST_PENDING` delivery and a stale lock becomes `unknown`/`DELIVERY_UNCONFIRMED` with a notice and no provider call; a session doc with `provider: "openai"` and a turn routed to `fake` passes `state: {}`; a session doc with `provider: "fake"` and a turn routed to `openai` (a fake registered under that id) passes `state: {}` even though `providerState.openai` holds an earlier state (R2's switch back); the existing OpenAI drain and turn-cap tests pass unchanged.

---

### Request reservation

**Summary**: The server-only reservation (R22): the exact body and key saved before dispatch, the request id added when ForeverLearning names it, the source check, and the resend modes recovery sets. Emulator tested on its own.

**Files affected**:
- `functions/src/chat/fl/reservation.ts`, `reservation.emulator.test.ts` (new).
- `firestore.indexes.json`: the exemption.

**Estimated diff size**: ~240 lines

```ts
// fl/reservation.ts
// One per conversation at {parentPath}/server/request: the queue fence (AP-156 C5) means at most
// one ForeverLearning request is outstanding per conversation.
export interface Reservation {
  version: 1;
  sourceIds: string[];          // the unit's doc ids, in order
  sessionId: string;
  key: string;                  // the Idempotency-Key, never sent without this record
  bodyJson: string;             // the exact request body; exempt from indexing
  bodyHash: string;             // sha256 of bodyJson
  requestId?: string;           // ForeverLearning's req_..., once the metadata event names it
  resend?: "same_key" | "new_key";   // set by recovery (R26)
  noticeId?: string;            // the notice of the failure being retried, set by recovery
}

export const reservationRef = (parentRef: DocumentReference) => parentRef.collection("server").doc("request");

// Returns the saved reservation for this unit, or creates one from build() in a transaction.
// A saved reservation for other source ids, or whose body no longer matches its hash, is a
// damaged reservation: blocked (AP-156 C5), never resent.
export async function reserve(ref: DocumentReference, sourceIds: string[],
                              build: () => Omit<Reservation, "version" | "sourceIds" | "bodyHash">): Promise<Reservation>;
export async function noteRequestId(ref: DocumentReference, requestId: string): Promise<void>;
// A new key for a `new_key` resend; the reservation then says `same_key`, so it stays a recovery
// and an attempt that sent nothing does not renew again.
export async function renewKey(ref: DocumentReference): Promise<Reservation>;
```

`firestore.indexes.json` gains `{"collectionGroup": "server", "fieldPath": "bodyJson", "indexes": []}` in `fieldOverrides` (the handoff patch's exemption, for this path).

Tests: `reserve` twice for the same unit returns the first record without calling `build` again; for different source ids it throws `DeliveryFailure("blocked", "DELIVERY_UNCONFIRMED")`; a record whose `bodyJson` was altered throws the same; `noteRequestId` adds the id; two concurrent `reserve` calls persist one record; `renewKey` gives a new key, keeps the body and `noticeId`, drops the old request id and sets `same_key`. Recovery writes the `resend` mode and `noticeId` through the commit's `serverDocs`, so no separate setter exists.

---

### Class session lease

**Summary**: The lease that serializes ForeverLearning calls on a class's session (R36), tested on its own against the emulator. Nothing calls it yet.

**Files affected**:
- `functions/src/chat/fl/lease.ts`, `lease.emulator.test.ts` (new).

**Estimated diff size**: ~170 lines

```ts
// fl/lease.ts
// One ForeverLearning call at a time per class session (R36): a lease in the learner class doc's
// providerState.foreverlearning, taken in a transaction before each call and released after it.
const LEASE_FIELD = "providerState.foreverlearning.lease";
const LEASE_POLL_MS = 500;

// One per turn, from the turn's start: every wait for the lease ends by its deadline.
export interface LeaseBudget { deadline: number }
export const newLeaseBudget = (now = Date.now()): LeaseBudget => ({ deadline: now + FL_LEASE_WAIT_MS });

// Throws ChatTurnError("SESSION_BUSY") without calling `call` when the lease cannot be had by the
// budget's deadline. A lease past its expiresAt belongs to a holder that died and is taken over.
export async function withClassLease<T>(classRef: DocumentReference, callTimeoutMs: number,
                                        budget: LeaseBudget, call: () => Promise<T>): Promise<T> {
  const holder = randomUUID();
  for (;;) {
    const taken = await classRef.firestore.runTransaction(async (tx) => {
      const lease = (await tx.get(classRef)).get(LEASE_FIELD);
      if (lease && lease.expiresAt > Date.now()) {
        return false;
      }
      tx.update(classRef, LEASE_FIELD, { holder, expiresAt: Date.now() + callTimeoutMs + FL_LEASE_MARGIN_MS });
      return true;
    });
    if (taken) {
      break;
    }
    if (Date.now() + LEASE_POLL_MS > budget.deadline) {
      throw new ChatTurnError("SESSION_BUSY", "the class's ForeverLearning session is busy");
    }
    await sleep(LEASE_POLL_MS);
  }
  try {
    return await call();
  } finally {
    // deletes the lease only while `holder` still holds it; a failed release is logged, not thrown,
    // since the lease expires on its own and the call's result must not be lost
    await releaseClassLease(classRef, holder).catch(logReleaseFailure);
  }
}
```

Tests (`lease.emulator.test.ts`, a seeded learner class doc): two `withClassLease` calls started together, each `call` sleeping 200 ms and recording its start and end, never overlap and both resolve; a lease seeded with a past `expiresAt` is taken at once; a lease seeded with a future `expiresAt` and a budget ending before it throws `SESSION_BUSY` without running `call`; a `call` that throws releases the lease; releasing after another holder took over an expired lease leaves that holder's lease in place.

---

### The ForeverLearning provider and its wiring

**Summary**: `createForeverLearningProvider` (R1 to R20, R22 to R24, R30, R36) and its registration: class sessions, the packet, reservation, dispatch under the class lease, the reply, log units, the timeouts and the config. After this step a typed message on dev's 855 or 856 is answered by ForeverLearning.

**Files affected**:
- `functions/src/chat/fl/session.ts`, `session.emulator.test.ts` (new): the class session.
- `functions/src/chat/fl/provider.ts`, `provider.emulator.test.ts` (new).
- `functions/src/chat/fl/reply.ts`, `reply.test.ts` (new): packet to `Reply` and reply record.
- `functions/src/chat/fl/stub.ts` (new): the stub server, used by the emulator tests and by `npm run fl-stub`.
- `functions/src/chat-tutor.ts`: `FL_API_KEY` secret, `FL_BASE_URL` and `FL_ASSIGNMENT_ID` params, `timeoutSeconds: CHAT_FUNCTION_TIMEOUT_S`, the registry entry.
- `functions/package.json`: `"fl-stub": "npm run build && node lib/chat/fl/stub.js"` (the package has no `ts-node`; the stub finds `src/chat/fl/__fixtures__` from `lib` as well).
- `functions/.env.report-service-dev`, `.env.report-service-pro`: `FL_BASE_URL` and `FL_ASSIGNMENT_ID`: in dev, ForeverLearning's production API (`https://developers-api.foreverlearning.ai`) and `FL_ASSIGNMENT_ID` listed empty, since the developer workspace's assignment id is held outside the repo and is filled in before ForeverLearning entries run there; in production, both listed empty so a deploy does not prompt.

**Estimated diff size**: ~520 lines

```ts
// fl/session.ts
// The class's ForeverLearning session, in the learner class doc's providerState.foreverlearning:
// {sessionId?, closed?: boolean, prepareKey?, lease?}. Written only here and in lease.ts, in transactions, never through
// TurnResult.learnerState, so two conversations of the class cannot overwrite each other (R5).
export async function openClassSession(classRef: DocumentReference, client: FlClient, userId: string,
                                       budget: LeaseBudget): Promise<string>;
export async function markClassSessionClosed(classRef: DocumentReference, sessionId: string): Promise<void>;
```

`openClassSession`: in a transaction, an open `sessionId` is returned; otherwise the saved `prepareKey` is used, or a new one is saved. Outside the transaction, under the class lease, `client.prepare(userId, prepareKey, SESSION_SETUP)` (ForeverLearning returns the same session for the same key); then a second transaction stores `sessionId`, deletes `prepareKey` and `closed` if the doc still holds that key, and returns whichever session the doc now holds (a `closed` left in place would mark the new session closed too, so every later turn would prepare another). `SESSION_SETUP` is one constant in this file (R5): `setup: {task: {kind: "practice", subject, assignment}, posture: "guided"}` (the shape of Terry's `prepare-session.json`), with a generic subject and an assignment saying each turn names its activity, page and task. `markClassSessionClosed` sets `closed: true` only when the doc's `sessionId` is that session.

The provider is `{id: "foreverlearning", maxTurnsPerDrain: 1, processTurn, recover}` (R30).

The conversation's state (`session.providerState.foreverlearning`):

```ts
interface FlConversationState {
  sessionId?: string;           // the class session this conversation last used
  investigationId: string;
  turn: number;                 // last trace turn sent
  interval: Interval;
}
```

`processTurn(turn)`:
1. Refuse unless `turn.conversation.type === "learner"`, `turn.assistant?.provider === "foreverlearning"` and `turn.learner` is present: `PermanentUnitError(..., "INTERNAL_ERROR")` (R1).
2. State: `turn.state` if it has an `investigationId`, else a fresh one (new investigation id, turn 0, `newInterval(randomUUID())`). One budget, taken when the turn starts (`newLeaseBudget()`, or the deps' `newBudget` in tests), serves every call the turn makes (R36); each call below runs inside `withClassLease(classRef, <its timeout>, budget, ...)`, and a `SESSION_BUSY` from it propagates with nothing sent.
3. A `log` unit: return `{reply: null, state}` unchanged, with no call (R19; the drain never counts a log unit toward the cap).
4. A `user` unit: `prompt` is the doc's `text` trimmed, sent as it is (R15). Read the class doc's state. When the conversation's `sessionId` is set and the class doc names another session or marks this one closed, throw `DeliveryFailure("closed", "SESSION_CLOSED")` with no request (R6): a learner has one open session per assignment, so a class doc that moved on means the conversation's session closed. Otherwise, when the conversation has no saved reservation (step 6), `sessionId` is the conversation's own or `await openClassSession(...)`.
5. Fetch the activity as REPORT-213's OpenAI provider does (`openai-provider.ts:74-82`: `resolveActivityUrl` with the doc's own `activityUrl` and `activityId`, `getActivityResource`, `findPage`), and keep `resolveActivityUrl`'s result as the packet's `lesson_id`, read the catalog through the cache, build the packet with the next trace turn and `betweenTurnActivity(state.interval)`, and validate it: a failure is `PermanentUnitError("…", "CONTEXT_INVALID")` with the ajv errors logged (R13).
6. `reserve(reservationRef, unit ids, () => ({sessionId, key: randomUUID(), bodyJson: JSON.stringify({session_id, prompt, context})}))`. A saved reservation is used as saved, read before step 4's session and step 5's body, so a resend neither prepares a session nor fetches the activity; its `resend` mode decides: `same_key` (or absent) resends byte for byte, `new_key` saves a new key first (`renewKey`).
7. When the budget's deadline has passed, throw `ChatTurnError("SESSION_BUSY")` (a chat started later could outlast AP's 75 seconds, R31). Otherwise, under the lease with `FL_CHAT_TIMEOUT_MS`: `await turn.markPending(reservation.requestId)`, then `client.chat(userId, key, bodyJson, id => noteRequestId(ref, id))`. A `SESSION_BUSY` here comes before `markPending`, so nothing was sent and the saved reservation is sent as saved on the next attempt.
8. A `SessionRefused` becomes, after `client.sessionStatus`, `closed` (with `markClassSessionClosed`) or `blocked`, both coded `DEVELOPER_OPERATION_REFUSED` (R6).
9. `toReply(collected.packet)` validates the packet (`RESPONSE_INVALID` `failed` on failure, R24) and gives the reply, the reply record and the accepted interval; `session_ended` marks the class session closed.
10. Return `{reply, state: {...state, sessionId, turn: next, interval: acceptInterval(state.interval, accepted)}, replyRecord, serverDocs: {request: null}, resolvesNotice?}` (the reservation is deleted in the reply's commit; when the reservation carries a `resend` mode, the turn is a recovery and `resolvesNotice` is `{noticeId: reservation.noticeId, resolution: "recovered"}`).

```ts
// fl/reply.ts
export function toReply(packet: unknown, requestId: string, sessionId: string, pageVisitId: string): {
  reply: Reply; record: Record<string, unknown>; accepted: { capture_epoch: string; to_revision: string } | null;
}
```

`reply.userText` is `learner_message.text` for `disposition: "reply"`, else `null`; `needsReservation` is true for `disposition: "reply"` and absent on a `no_reply`, which is never reserved (R11); `historyOnly` is set only when `packet.delivery.surface === "none"` (R11); `highlights` holds the `highlight` and `focus` directives as `{label, op}` (AP-156 C7; REPORT-216 adds its directive fields); the record holds `requestId`, `sessionId`, `pageVisitId`, `triggerKind`, and `directives` keyed by `directive_id` with `interactive_id`, `basis` and, for tours, `steps` keyed by `step_id` with their target's `interactive_id` (a tour's own `interactive_id` is its first step's target's, which binds a tour-level receipt). Tests over every replay: the normal reply, `no_reply` (`userText: null`, no `needsReservation`), the interactive `focus` (one highlight `{label, op: "focus"}`, record with its directive id, basis and target `reference-interactive`), the synthetic tour (no highlight, record with steps; its two steps on separate interactives, `reference-interactive` then `wind-interactive`, so a step's binding shows which step it came from), and the three closeouts (`hosted-end-http-0`, `hosted-end-new-http-0` and `hosted-replay-end-http-0`, each `surface: "none"`, `historyOnly: true`; every other replay has no `historyOnly`).

`stub.ts` serves the routes R7 lists from a per-test script: each route takes a queue of answers (`{sse: <fixture>}`, `{json: <fixture>, status}`, `{cutAfter: "metadata"}`, `{hang: true}`, `{delayMs}`), records every request (path, headers, body, start and end time) for assertions, and with no script answers a normal reply. Run standalone (`npm run fl-stub -- --port 5055`) it answers every chat with `hosted-new-http-1.sse`, every prepare with `hosted-new-http-0.response.json` and the catalog with the probe capture, which is what the README's local recipe uses.

`chat-tutor.ts`:

```ts
const flApiKey = defineSecret("FL_API_KEY");
const flBaseUrl = defineString("FL_BASE_URL");
const flAssignmentId = defineString("FL_ASSIGNMENT_ID");

const tutorFunction = () => functions
  .runWith({ secrets: [openaiKey, flApiKey], timeoutSeconds: CHAT_FUNCTION_TIMEOUT_S })
  .firestore;
// the registry gains:
//   foreverlearning: () => createForeverLearningProvider({ client: createFlClient({ baseUrl: flBaseUrl.value(),
//     assignmentId: flAssignmentId.value(), apiKey: flApiKey.value() }), db: admin.firestore() }),
```

Tests (`provider.emulator.test.ts`, the stub on a random port, a learner conversation on a fake assistant index with sequence 855's activity 14384 and its catalog, the activity fetch stubbed by URL with `activity-14384.json` and `activity-14385.json`):
- A typed message on page 164319, whose `activityUrl` is the sequence's URL `https://authoring.concord.org/sequences/855` as AP writes it on a sequence (AP-156 C4), is answered: one prepare and one chat; the chat body's context validates and has `task_id` `page:164319`, the doc's `pageVisitId`, `lesson_id` `https://authoring.concord.org/api/v1/activities/14384.json` and the `sequence_id` of sequence 855; headers carry the class doc's `learnerId`; the reply doc has `userText`, `needsReservation: true`, `sourceMessageId`; the reply record exists; no `server/request` remains; `delivery` is absent.
- Not ForeverLearning: an anonymous conversation and an OpenAI-entry learner conversation each record zero stub requests; the provider called directly with an OpenAI entry throws `INTERNAL_ERROR` with zero requests (R1).
- Two offerings of one class whose first messages drain concurrently prepare one session: the stub answers prepares idempotently by key, as ForeverLearning does, and records every prepare key it sees; the test asserts one distinct key and the same `session_id` on both chats (R5).
- Logs then a message: three log docs, then a typed message: the logs make no stub request and leave the session state as it was; the one chat request's `between_turn_activity` has `events: []`, equal revisions and `completeness {collection_active: true, coalesced: 0, dropped: 0, unknown_periods: true}` (R18, R19).
- Two offerings at once (R36): user docs on two offerings of one class, created in one batch, with `handleMessageCreate` run for both at once and the stub delaying each chat by 300 ms: both are answered, and the stub's recorded requests (each with its start and end time) never overlap. A turn whose budget is spent before its chat (a lease seeded to expire after the deadline) ends `SESSION_BUSY` with no chat request and no `delivery`, the error rethrown from `handleMessageCreate` as REPORT-213's transient errors are.
- Two queued pages: user docs on page 164319 and on activity 14385 page 164327, created with the admin SDK in one batch, then `handleMessageCreate` run for the first (run for both at once, the second trigger answers the second page whenever it finds the lock already free, so the cap would go untested): the provider's `maxTurnsPerDrain` is 1, and the invocation returns after one chat request with the second unit still queued and a wake doc written, where a larger cap would have answered both; `handleWake` on the `chatTutorWake` doc the first left answers the second (the emulator runs no triggers, so the test calls the handlers as REPORT-213's `turn-cap.test.ts` does). Both replies come in `createdAt` order with their own `activityId` and `pageId` (R32).
- Never finishing: the stub hangs and `chatTimeoutMs` is 200: the parent ends `status: "error"`, `delivery.state: "unknown"`, `code: "DELIVERY_UNCONFIRMED"`, no `lockedAt`, a notice, and the reservation kept (R31).
- A 403 with status `closed` gives `closed` and the class doc marked closed; a second offering's conversation that last used that session gets `closed` on its next message with no chat request; a third offering with no history prepares a new session (R6).
- A 403 with status `active` gives `blocked`; the synthetic 429 gives `retryable`; a `RESPONSE_INVALID` reply (the stub sends a packet missing `delivery`) gives `failed`.
- A match change: a conversation whose session doc says `openai` gets a new investigation id and turn 1.
- View settings (R3): the same typed message on two offerings whose entries differ only in `view` and `studentCanChooseView` gives two chat bodies that are equal once `trace`'s client request and investigation ids, `session_id` and `between_turn_activity.capture_epoch` are masked.

---

### Recovery

**Summary**: The provider's `recover` and the drain's handling of its result (R26, R27): retry, check for reply, continue and new session, each under the lock, so the head unit is resent by the ordinary turn path.

**Files affected**:
- `functions/src/chat/provider.ts`: `RecoveryResult` gains `effects`.
- `functions/src/chat/recovery.ts`: applies `effects` in the control's transaction.
- `functions/src/chat/drain.ts`: a held queue's recovery controls run before the fence; `delivery.ts`: `recordPending` writes the session doc.
- `functions/src/chat/fl/emulator-harness.ts` (new): the provider and recovery emulator tests' shared setup.
- `functions/src/chat/fl/provider.ts`: `recover`.
- `functions/src/chat/fl/recovery.emulator.test.ts` (new).

**Estimated diff size**: ~300 lines

```ts
// provider.ts, addition
export interface RecoveryEffects {
  clearDelivery?: boolean;                        // delete the parent's delivery, so the fence lets the drain run
  advancePastMessageId?: string;                  // continue: move the cursor past the failed unit
  resolveNotice?: { noticeId: string; resolution: "continued" };
  newSessionNotice?: boolean;                     // write a resolved new_session notice from the control
  serverDocs?: Record<string, Record<string, unknown> | null>;
}
// RecoveryResult gains effects?: RecoveryEffects
```

`consumeControl(control, disposition, providerId?, sessionDoc?, state?, learnerDoc?, learnerState?)` gains trailing `parentRef` and `effects` arguments, which `runRecovery` passes (`ctx.parentRef` and, for an accepted control only, `result.effects`), and applies `effects` in its transaction, after its `processedAt` check, so a redelivered control changes nothing twice.

REPORT-213's drain takes recovery controls in its loop, in `createdAt` order with the turns, but a held queue's failed turn sits ahead of the control that recovers it. So while the parent has a `delivery`, the drain first scans the docs after the cursor for unconsumed recovery controls and runs each in order through the loop's own recovery helper (another owner's is consumed `stale_or_invalid`), re-reading the parent after each, until one clears the `delivery` or none is left. When a control moved the cursor (`continue`), the drain's scan starts from the new cursor. Then the fence runs on that parent; with the delivery cleared it lets the drain run, and the head unit (the failed turn, still before the cursor) goes to `processTurn`, which finds the reservation and resends per its `resend` mode.

`runRecovery` hands a control to the session doc's provider, so `recordPending` writes the session doc (identity, owner, assistant entry, provider, and the provider state the turn was given) in the batch that sets the pending `delivery`: the session names ForeverLearning even when the failed turn is the conversation's first, or the first after its match changed. A failure before dispatch (`SESSION_CLOSED`) can only follow a turn that already wrote the session, so `recordFailure` writes none.

`recover(req)` validates the control (owner fields equal the parent's, `recoveryId === parent.delivery.id`, `action` the one C5 offers for `delivery.state`); otherwise `{disposition: "stale_or_invalid"}`. Then, by state:
- `retryable` + `retry`: `serverDocs: {request: {...reservation, resend: "new_key", noticeId}}`, `clearDelivery`, where `noticeId` is `"delivery-" + delivery.id`; the notice itself is left as it is (R26).
- `unknown` + `retry`: `resend: "same_key"` and `noticeId` on the reservation, `clearDelivery`.
- `failed` + `continue`: `advancePastMessageId: delivery.messageId`, `serverDocs: {request: null}`, `resolveNotice: {noticeId: "delivery-" + delivery.id, resolution: "continued"}`, `clearDelivery`.
- `closed` + `new_session`: `serverDocs: {request: null}` (a refused request was never accepted), `state` without `sessionId` so the next turn takes the class's open session or prepares one (R6), `newSessionNotice`, `clearDelivery`.
- `blocked`: nothing is offered, so any control is `stale_or_invalid`.

A retried turn that succeeds sets `resolvesNotice: {noticeId: reservation.noticeId, resolution: "recovered"}`; the provider knows it is a recovery because the reservation carries a `resend` mode, which only `recover` sets.

Tests (`recovery.emulator.test.ts`, the stub):
- Lost stream: the stub cuts the first chat after `metadata`; the turn is `unknown` with the metadata's request id; a `retry` control with the delivery id resends the saved body under the original `Idempotency-Key` (asserted byte for byte), the stub, scripted to answer the resend, replays `hosted-replay-http-1.sse` with the same request id, and the reply is written with no second charge (its record names that request id), resolving the notice `delivery-<delivery.id>` (the reservation's `noticeId`) `recovered`, with no doc written at `delivery-<messageId>` (R27).
- Unknown without a request id (a transport failure before `metadata`): `retry` resends the same way.
- Still in progress: the resend answers 409 `REQUEST_IN_PROGRESS`, leaving the delivery `unknown` with a new notice.
- Retryable: a 409 `REQUEST_FAILED`, then `retry` sends the same body under a new key.
- Failed: `DEVELOPER_POLICY_BLOCKED`, then `continue`: no chat request, the cursor past the message, the notice `continued`, and a message queued behind it during the failure answered afterward (R25).
- Closed: then `new_session` writes the notice, the head message is sent on a new session, and the queue drains.
- Retry fails again: a 409 `REQUEST_FAILED`, `retry`, then another 409: two notices, the first unchanged (`resolved: false`), the second `resolved: false` under the new `delivery.id`; a third `retry` that succeeds marks only the second `recovered`.
- A stale `recoveryId`, a wrong action for the state, and another owner's control are each `stale_or_invalid` with the delivery unchanged.
- A conversation that moved from OpenAI and whose first ForeverLearning turn fails: its `retry` reaches ForeverLearning and is answered.
- A stale control queued ahead of a valid one behind the held turn: the first is `stale_or_invalid`, the second `accepted` and consumed after it, and the turn is answered.
- A control behind more docs than one scan window (`DRAIN_BATCH` log docs queued after the held turn) is found and accepted.

---

### Delivery receipt relay

**Summary**: The relay of each new `receipt` doc to ForeverLearning (R28, R29), from `handleMessageCreate`, without the conversation lock.

**Files affected**:
- `functions/src/chat/fl/receipts.ts`, `receipts.emulator.test.ts` (new): `createReceiptRelay(client, db)`, which returns the relay `(snap, conversation) => Promise<void>`.
- `functions/src/chat/handle-create.ts`: `HandlerDeps` gains an optional `relayReceipt` (deps without one, as in REPORT-213's tests, start no work for a receipt), and `handleMessageCreate` gains a `receipt` branch, after its offering check (`handle-create.ts:68-71`), that calls it on learner conversations; it still never takes the lock or drains, and the function's header comment (`:61-62`, receipts start no work) is updated.
- `functions/src/chat-tutor.ts`: passes `relayReceipt` bound to the ForeverLearning client in `deps`; the provider and the relay build their client from one `flClient()`.
- `functions/src/chat/fl/emulator-harness.ts`: its deps carry the relay on the same stub client.

**Estimated diff size**: ~220 lines

The relay, for a `receipt` doc `snap` on `conversation`:
1. Ignore unless the conversation is `learner`.
2. Read the parent; owner fields must match (`sameOwner`), else log and stop.
   Then claim the receipt in a transaction that reads the doc as it is now and sets a server-only `relayingAt` unless it already has `relayingAt` or `relayedAt`: a create event delivered again carries the doc as first created, so its own snapshot never shows the relay, and two deliveries at once must not both send. A receipt is relayed at most once, even when an attempt fails.
3. Read `{parentPath}/server/reply-<sourceMessageId>` under this conversation only. Missing: on `reserved`, write `mayPresent: false`; otherwise log.
4. Binding: `page_visit_id` from the receipt; for `component: "message"`, `interactive_id: null, basis: null`; otherwise the record's directive named by `component` (and its step named by `stepId` for a tour) gives `interactive_id` and `basis`; a tour `dismissed` with an empty `stepId` takes the tour's `interactive_id` (its first step's target's) and `basis` and is sent with `step_id: ""`; any other status with an empty `stepId` on a tour is logged and not relayed (R28); an unknown directive or step, including a name only inherited by every JavaScript object (`constructor`, `__proto__`), is treated as a missing record.
5. Read the class doc's `learnerId` (never create it here) and call `client.delivery(learnerId, record.sessionId, {request_id, component, step_id: stepId, status, binding})`, without the class lease (R36).
6. Write `{relayedAt, mayPresent}` (`mayPresent` only on `reserved`) with `update`; on any failure of steps 3 to 5, or a receipt step 4 does not relay, write `mayPresent: false` on `reserved` and log.

REPORT-213's rules do not yet allow a learner to write `status: "dismissed"`; AP-157 adds it to the rules by addition (C11), and the relay handles it already (Doug, 2026-12-08). The tests write their receipts with the admin SDK.

Tests with the stub's delivery captures: a message `reserved` gets `mayPresent: true` and `relayedAt`, with the request body's binding nulls; `rendered` gets `relayedAt` and no `mayPresent`; `reserved` again after `rendered` gets `mayPresent: false`; `unknown` is relayed; a final `stale` at `{replyId}-final` with no `reserved` before it (AP-156 C11) is relayed with its own `pageVisitId`; the same create event handled twice, one after the other and at once, with the snapshot from before the first relay, sends one request; a directive receipt whose `component` is the record's directive id carries that directive's `interactive_id` and `basis`; a tour step's receipt carries its step's target `interactive_id` and the tour's `basis`; a tour `dismissed` with an empty `stepId` (from the synthetic tour's record) is sent with the tour's `directive_id` as `component`, `step_id: ""` and the tour's `interactive_id` and `basis`; a tour `stale` with an empty `stepId` makes no request; a `reserved` receipt whose `component`, or tour `stepId`, is an inherited property name (`mayPresent: false`, no request); a receipt naming another conversation's reply id, a receipt from another owner and a 403 from the stub each leave `mayPresent: false` (or nothing, for the other owner) and no second request; a receipt arriving while the conversation's lock is held, or while the class lease is held, is relayed without waiting for either.

---

### Docs and deploy notes

**Summary**: `functions/README.md` (R33, R35) and the deploy order.

**Files affected**:
- `functions/README.md`: a ForeverLearning subsection in the "Chat tutor" section, and the lines there this story changes.

**Estimated diff size**: ~110 lines

The section covers: the provider and when it answers; `FL_BASE_URL`, `FL_ASSIGNMENT_ID` and the `FL_API_KEY` secret (scopes `chat` and `sessions:read`), set in both projects before the first deploy of this story (`firebase functions:secrets:set FL_API_KEY --project report-service-pro` included, though production has no ForeverLearning entries); the local recipe (`npm run fl-stub`, then `FL_BASE_URL=http://localhost:5055` in `functions/.env.local` and `FL_API_KEY=stub` in `.secret.local`); the timeouts and why they are ordered as they are; the new error and delivery codes; the class session's lease; the delivery states and recovery; the receipt relay; the empty between-turn interval and why no logs are sent. Deploy order: indexes (the exemption), then functions; rules are unchanged by this story. In the existing "Chat tutor" text: "Triggers and the drain" says the lock goes stale after five minutes (now the new `STALE_LOCK_MS`) and that a doc other than `user`, `log` or `recovery` is ignored (a `receipt` is now relayed, without the lock); the "Error codes" table gains the three codes a turn sets as `errorCode` (`CONTEXT_INVALID`, `CATALOG_MISMATCH`, `SESSION_BUSY`), with a note under it for the codes recorded on the parent's `delivery` instead (`RESPONSE_INVALID`, `SESSION_CLOSED`, `DELIVERY_UNCONFIRMED`, `HTTP_<status>`, `REQUEST_PENDING`); and "Deploying the chat tutor" gains the `FL_API_KEY` secret step.

## Technical Notes

- **Verified while writing this plan (throwaway, deleted):** CLUE's `SseParser`, transpiled as is, reassembled `hosted-new-http-1.sse` served over a local HTTP server in random chunks of 1 to 40 bytes and read with Node 22's `fetch` (`for await` over `response.body`): `metadata`, `content`, `display_complete`, `safety_status`, `quest_receipt`, `done`. The same stream cut after `metadata` by destroying the socket gave `metadata` and then a rejected body read (`terminated`), so the collector holds the request id when it reports `unknown`. `functions/tsconfig.json` already has `resolveJsonModule` and `esModuleInterop`.
- **Verified during self-review (throwaway, deleted):** `validate.ts` as written compiles under the repo's `tsconfig.json` with ajv 6.12.6, and `tsc` emits the imported schemas beside it. The `node22-environment.js` above, under jest 24.9.0, streams a local SSE body with `for await` and aborts a hanging `fetch` with `AbortError`; that error comes from the host realm and is not `instanceof Error` inside the test, so the client classifies failures by catching everything (and tests assert on `name`), never by `instanceof Error`.

## Open Questions

<!-- Implementation-focused questions only. Requirements questions go in requirements.md. -->

### RESOLVED: Judgment call: recovery resends through the ordinary turn path
**Options considered**:
- A) `recover` only validates the control and sets the reservation's resend mode and clears the fence; the drain's next unit is the failed one, which `processTurn` resends from the reservation.
- B) `recover` itself performs the resend and returns the reply, as the handoff's `prepareRecovery` plus a separate dispatch do.

**Decision**: A. A resend is a turn: under A it gets the same reservation check, timeouts, failure recording, reply commit and cap as any turn, with no second code path; B would need `RecoveryResult` to carry a reply and its commit, duplicating the drain's.

### RESOLVED: Judgment call: one reservation doc per conversation
**Options considered**:
- A) `{parentPath}/server/request`, one per conversation, checked against the unit's source ids.
- B) One per source message (`server/request-<messageId>`), as the handoff keys by message path.

**Decision**: A. The fence (R25) allows one outstanding request per conversation, so a second record could only be a leftover; A makes a leftover a detectable mismatch (blocked) rather than a stale doc nobody reads. Departure: a saved reservation for other docs while the parent has no `delivery` belongs to a unit that left the queue unanswered (a send records a delivery first, and a delivery is cleared only with its reservation or by a retry that leaves its unit at the head), so `discardUnsent` deletes it and the turn builds its own; this covers a unit reserved, then ended `SESSION_BUSY`, then stepped over without reaching ForeverLearning. A mismatch while a delivery exists stays `blocked`.

### RESOLVED: Judgment call: ajv 6 rather than 8
**Options considered**:
- A) `ajv` `^6.12.6`, the version already installed transitively and the one the throwaway validation ran with.
- B) `ajv` 8, current, whose strict mode needs options for these schemas (it was not tried).

**Decision**: A. The schemas are draft-07 style and validated under 6; nothing in this story needs 8.

## Self-Review

Roles: Commit reviewer, Test writer, Senior Engineer, Contract consumer (AP-156 C3 to C6), Operator. Each finding was checked against REPORT-213's code, this plan's own code, or a throwaway run.

### Senior Engineer

#### RESOLVED: the fence read a parent from before the recovery
A valid control clears `delivery` in its transaction, so a fence on the parent read before it would still see the delivery and refuse to drain the very turn the student asked to retry. The fence reads the parent the held queue's controls leave.

#### RESOLVED: the whole turn could outlast AP's 75-second wait
With a 60-second chat timeout after up to 38 seconds of fetch, prepare and catalog, the drain could still hold the lock when AP's reply timeout shows the recovery row, and a control sent then would wait on a turn the student already gave up on. The timeouts are now 50 seconds for the chat and 5 for every other request (prepare took about 2 s and the rest under 1 s in the probes), the budget is asserted below AP's 75 seconds, and R31 says so. A cold start's few seconds of trigger latency still come before the budget; a click in that window is the case B3 already describes, and the next click works.

#### RESOLVED: the closed-session check was stated two ways
Step 4 of `processTurn` listed two conditions that are one fact under ForeverLearning's one-open-session rule (probe phase 5): a class doc naming a different session means the conversation's closed. It is now one condition.

#### RESOLVED: how the provider knew a turn was a recovery
`resolvesNotice` was said to come from "the reservation's recorded failure", which the reservation does not hold. A `resend` mode, set only by `recover`, is what marks a recovery; both places now say so.

#### RESOLVED: a reprepared class session stayed marked closed
`openClassSession` stored a new `sessionId` but left `closed: true`, so the new session read as closed and every later turn prepared another, each first turn closing the last (a throwaway model of the two transactions gave S2, S3, S4 for three turns after one close). The second transaction now deletes `closed` with `prepareKey`.

#### RESOLVED: failures before the reservation had no defined outcome
The client said how `chat` failures map to delivery states but not `prepare` or `catalog`. Had a refused prepare become a `retryable` delivery, `recover` would have spread an absent reservation into `server/request` or thrown reading `reservation.requestId` (checked in Node). Prepare and catalog failures are now `PROVIDER_ERROR` with nothing reserved.

#### RESOLVED: the R2 test covered only one direction of a switch
R2 asks for a switch from OpenAI to ForeverLearning and back; the seam test passed `{}` only for `openai` to `fake`. It now also routes a `fake` session back to `openai` with an older `providerState.openai` and asserts `{}`.

### Contract consumer

#### RESOLVED: a repeat failure rewrites its delivery notice
`recordFailure` writes `delivery-<messageId>` with `set`, so a retry that fails again replaces the notice's `notice`, `code` and `createdAt`, moving it to the end of the transcript. AP-156 C4 lists `resolved` and `resolution` as the only backend updates to a `delivery` doc.
- A) Keep the rewrite and add `notice`, `code` and `createdAt` to C4's list of backend updates (an AP-156 contract change).
- B) Write the notice only on a message's first failure; a later failure changes only the parent's `delivery`, which the recovery row reads, and the notice is resolved as today.
- C) One notice per `delivery.id`; earlier notices for the message stay as history and are resolved with the last one.

**Decision**: C (Doug, 2026-12-04): one notice per `delivery.id`. A retry leaves the earlier notice as it is, since AP-156 C4 lets the backend set only `resolved` and `resolution` and AP-156 takes the latest notice for a message; a retry that succeeds resolves the retried notice `recovered`.

### Test writer

#### RESOLVED: the two-pages test fetched one activity for two
The provider test stubbed the activity fetch with `activity-14384.json` alone, so the second user doc (activity 14385, page 164327, which the pinned catalog lists) would fail `findPage` as `PAGE_NOT_FOUND` instead of being answered. `activity-14385.json` is now a fixture and the stub serves each by URL.

#### RESOLVED: the closeout assertion named one replay
`hosted-end-new-http-0.sse` and `hosted-replay-end-http-0.sse` also carry `delivery.surface: "none"` (checked by parsing every replay), so "every other replay has no `historyOnly`" would fail on them. `reply.test.ts` now lists all three.

#### RESOLVED: the test environment orphaned two `AbortController` fallbacks
With the environment supplying Node's `AbortController`, the no-op classes in `fetch-activity.test.ts` and `stubActivityFetch`, and the comments explaining them, can no longer run; the contract-files step deletes them.

#### RESOLVED: the two-pages test relied on triggers the emulator does not run
`firebase emulators:exec --only firestore` runs no functions, so "the second through `chatTutorWake`" could not happen by itself. The test now calls `handleMessageCreate` for both docs and then `handleWake`, as REPORT-213's `turn-cap.test.ts` does.

#### RESOLVED: the concurrent-prepare assertion could pass with two sessions
"One prepare key, or two prepares with the same key" passes only if the stub is idempotent by key; a stub that minted a session per call would still show two keys and fail for the wrong reason, or one key and two sessions. The stub now answers prepares idempotently by key and the test asserts one distinct key and one `session_id`.

### Commit reviewer

No findings: each step compiles on the ones before it (the seam step imports `DeliveryFailure` from the client step; the provider step uses the reservation, lease, packet and seam steps; recovery and the relay use the provider's records), and no step exceeds about 520 lines of code beside copied fixtures.

### Operator

No findings beyond the requirements' self-review: the secret is required in both projects (R33, README step), and the indexes deploy before functions.

### RESOLVED: Departures recorded by the final review
- A resent body's state: the provider takes the investigation id, turn and interval from the saved body it sends (`sentState`), so a recovered first turn keeps the ids it was sent with.
- The reply record also stores `disposition`; the relay refuses every receipt for a `no_reply`.
- A resend that fails before ForeverLearning names a request id records the saved reservation's id, and `recordPending`/`writeFailure` replace the parent's `delivery` map whole (`mergeFields`) instead of merging into it.
- `catalogPlace` treats an activity or page missing its `pages`, `task_ids` or `sequence_ids` lists as `CATALOG_MISMATCH`.
