# ForeverLearning provider and context in the chat backend

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-214
**Repo**: https://github.com/concord-consortium/report-service
**Implementation Spec**: [implementation.md](implementation.md)
**Status**: **In Development**

## Overview

The Activity Player's chat backend gets its ForeverLearning provider: typed messages on activities whose assistant entry names ForeverLearning are answered by ForeverLearning's Activity Player API, every turn carries the student's page, page visit and task, calls on a class's shared ForeverLearning session go one at a time, and every request is saved before it is sent so an interrupted turn is recovered without being generated twice. The backend also relays the Activity Player's delivery receipts to ForeverLearning, so a reply is shown only once ForeverLearning allows it.

## Project Owner Overview

After REPORT-213, a student on the ForeverLearning Wildfire sequences (855 and 856, on the dev project) gets a "provider unavailable" code instead of an answer. This story connects the chat to ForeverLearning. A student's typed question is answered by ForeverLearning's tutor, which is told which activity, page and task the student is on, without the student typing any of it. What the student does in the simulation between questions is not sent with turns in this story: ForeverLearning is building a path (Attention) that receives activity and saved answers as they happen, and each turn honestly reports that interval as unobserved until then. A student keeps one ForeverLearning session across all of a class's ForeverLearning assignments, each assignment keeps its own conversation history, and calls on that shared session go one at a time, even across assignments and browser tabs.

Slow or interrupted turns never leave a student stuck: each request is saved before it is sent, a lost reply is fetched again rather than paid for twice, and when something fails the chat panel offers the right next step (retry, check for the reply, continue, or start a new conversation) through the recovery states AP-156 already shows. Every reply is shown only after ForeverLearning grants its delivery, and the panel's report of whether it was actually shown goes back to ForeverLearning, which uses it to decide when automatic help is allowed (REPORT-216). Nothing changes for activities on OpenAI or for anonymous runs.

## Background

REPORT-214 is the third story in epic AP-155 ("ForeverLearning in the Activity Player"), Sprint 32, built on Fri Dec 11. The Jira story's AI instructions (updated on 2026-12-04, and on 2026-12-08 after ForeverLearning's Dec 7 answers) are the scope. Requirements trace to:

- **REPORT-214's Jira**, and the Jira of the AP-155 stories it builds on (AP-156, REPORT-213) and that build on it (REPORT-216, AP-157).
- **AP-156's Firestore chat contract, C1 to C11** (`docs/chat-firestore-contract.md` in activity-player, local branch `AP-156`), cited as "AP-156 C1" and so on, with its "How AP uses the contract" section for the browser's own rules. It fixes the parent's `delivery` map and its states (C3, C5), the `assistant`, `recovery`, `receipt` and `delivery` docs (C4), the codes (C6), highlights (C7) and the receipt relay (C11).
- **REPORT-213's code**, which this branch is built on (local branch `REPORT-213`), and the "Chat tutor" section of `functions/README.md`: the seam this provider plugs into (`TutorProvider`, `maxTurnsPerDrain` and `recover` in `functions/src/chat/provider.ts`), the drain (`drain.ts`), the triggers (`handle-create.ts`, `chat-tutor.ts`), the session doc (`session.ts`) and the learner class doc with its pseudonymous `learnerId` (`learner.ts`), routing by assistant entry and `pageIds` (`assistants.ts`, `normalize.ts`), the codes (`codes.ts`) and recovery controls (`recovery.ts`). REPORT-213's rules (`firestore.rules`) already allow learner `receipt` docs.
- **Doug's decisions of 2026-12-04** (global oob `streams/foreverlearning-ap/fl-package-2026-12-04/decisions-2026-12-04.md`): one ForeverLearning session per student per class, with a random pseudonym as `X-User-Id` (2); the receipt relay in this story, with `may_present` written back and reply docs keeping `directive_id`, `step_id` and `basis` (3); saved answers asked of ForeverLearning (4), now answered: not sent with turns (R17); event run state comes from the interactive, through AP-157, not from logs (5).
- **ForeverLearning's Dec 4 integration package** (`concord-integration-20261204-v1.zip`): `documents/ap/ap-integration.md`, `contracts/ap/` (the AP OpenAPI and the `ap.context.v1`, `ap.response.v1`, `ap.delivery-request.v1`, `ap.delivery-receipt.v1` and `ap.opportunity-receipt.v1` schemas), the shared Learn lifecycle (`contracts/learn/`, `documents/learn/learn-guide-errors.md`, `learn-guide-recovery.md`, `learn-guide-timing.md`) and the replay captures in `replays/ap/`.
- **Doug's API probes against the production AP API (2026-12-04)**, recorded in the "Results" sections of global oob `streams/foreverlearning-ap/fl-api-probes/plan.md` with raw captures (keys redacted) in `fl-api-probes/captures/`, and **Terry Boyle's answers** in the [#foreverlearning thread](https://concord-consortium.slack.com/archives/C0BBR9FES5A/p1796408533668819), with his two example zips (`AP-Chat-Examples-2026-12-04.zip`, `AP-System-Event-Example-2026-12-04.zip`).
- **ForeverLearning's Dec 7 answers**, in the concord-knowledge connector (release `concord-knowledge-20261207-2`): `ap-week-one-integration` (the answers to the Dec 7 questions, cited by question number, for example 14a) and `ap-attention-pending` (the planned Attention path, not yet enabled), which the Jira cites.
- **ForeverLearning's CLUE handoff patch** (`CONCORD_INTEGRATION_WITH_OWNERSHIP.patch`, Nov 21), which the Jira names as the source to port for reservation, delivery errors and recovery, and **CLUE's `shared/fl-packet/sse.ts`** for the SSE chunk handling.

What the probes and Terry established (each is load-bearing below):

- **The turn.** `POST /v1/chat` with `{session_id, prompt, context}`, where `context` is an `ap.context_packet.v1`; headers `Authorization: Bearer`, `X-Assignment-Id`, `X-User-Id`, `FL-API-Version: 2026-12-01`, `Idempotency-Key`, `Accept: application/json, text/event-stream`. The reply streams as `metadata` (with `request_id`, `req_…`, and `sessionId`), one `content` event (part `display`) holding the whole `ap.response_packet.v1` as a JSON string, `display_complete`, `safety_status`, `quest_receipt`, sometimes `session_ended`, and `done` with `commercial` (1 cent per turn, `no_reply` included). There is no token streaming. Turns took 12 to 30 seconds (the 30-second one was the first turn on a new session, which closed the learner's earlier session).
- **Context checks beyond the schema.** `source.lesson_id` must be `https://authoring.concord.org/api/v1/activities/<activity_id>.json`, and `task_id` must be one of the session's pinned catalog ids with its suffix (`page:<id>` or `<n>-ManagedInteractive`). A mismatch is refused before dispatch as `400 DEVELOPER_INVALID_REQUEST`, `field: "context"`, `issue: "invalid_value"`; since ForeverLearning's evening deploy on Dec 4 (probe phase 7) a refusal names the failing path, for example `field: "context.trigger.target"`, `issue: "missing"`. `interactive_context: null` is accepted; a missing `context` is not.
- **The catalog.** `GET /v1/activity-player/sessions/{id}/catalog` returns the pinned registry (`registry_version` `wildfire-20261201-v2`, `policy_ref` `wildfire-protection-v2`) with, per activity, `sequence_ids`, `content_sha256` and pages with `task_ids`, `model_urls`, `target_ids` and `operations`.
- **Sessions.** `POST /v1/quest/sessions` (free) prepares a session; a learner has one open session per assignment, and the first turn on a newly prepared session closes the previous one. A turn on a closed session and on an unknown session id both return the same `403 DEVELOPER_OPERATION_REFUSED`; `GET /v1/session/status?session_id=` tells them apart (`status: "closed"` or `"active"`).
- **Recovery.** `GET /v1/requests/{request_id}` returns a committed turn's full result (the display part with the packet, safety, commercial, quest receipt); this story does not use it (R26). `POST /v1/activity-player/sessions/{id}/recover` returns only an `ap.opportunity_receipt.v1` (`committed` for a known request), and an unknown request id gets the 403. After a turn that failed uncharged, the same key returns `409 REQUEST_FAILED`, which permits a new key (`learn-guide-recovery.md`).
- **Delivery receipts.** `POST /v1/activity-player/sessions/{id}/delivery` with `{request_id, component: "message", step_id: "", status: "reserved", binding: {page_visit_id, interactive_id: null, basis: null}}` returns `may_present: true`; `rendered` turns it to `false`; reserving again after `rendered` returns the same receipt with `may_present: false`; `unknown` is accepted. `component: "learner_message"` is a generic 400. A directive's receipt uses its `directive_id` as `component` and can be reserved only after its message receipt is `rendered`. Only a pending or `unknown` receipt for an earlier automatic (`system_event`) reply holds back event help, and only on that page visit.
- **Dec 7 answers.** A session spanning several activities is one server conversation, so requests on it are serialized; independent observation streams can interleave when each keeps its own capture epoch and advancing cursor (14a). Per-turn batching and coalescing are deferred: the Attention path will take activity and saved answers as they happen, and until it is enabled the existing request schema applies, so required fields stay (`ap-attention-pending`). Folding events into `coalesced` with `dropped: 0` is not complete; an interval the host did not observe is reported with `unknown_periods: true`, which suppresses automatic help and leaves Help available (14b). The dev project's AP assignment is live-mode; there is no AP test-mode assignment (13).

What exists today (report-service `master` plus REPORT-213's code, which this branch is built on):

- **The drain** (`functions/src/chat/drain.ts`) takes the per-conversation lock (`acquireLock`, `:440-465`), whose stale window is 5 minutes (`STALE_LOCK_MS`, `:21-25`, with the invariant that it exceed the function timeout); the functions run with the default 60-second timeout (no `timeoutSeconds`). The triggers are no-retry (`chat-tutor.ts:52-54`). OpenAI sits behind the seam (`openai-provider.ts`); the triggers are `chatTutorOnWrite`, the learner trigger `chatTutorLearner` and the wake trigger `chatTutorWake`. `handleMessageCreate` (`handle-create.ts`) ignores `receipt` docs, leaving their relay to this story, and `lockAndDrain` takes a `trigger` label naming the doc that started the work, for the logs. Before each turn the drain checks the entry's `pageIds` (`drain.ts:310-317`) and only then looks up the provider, so a page outside `pageIds` never reaches it; it re-reads the parent just before each provider call (`ChatTurn.parent`, `:326`); and it counts `user` turns toward `maxTurnsPerDrain` per provider (`:225-231`). `runRecovery` (`recovery.ts`) hands a control to the provider's `recover` under the lock. The session doc is at `{parentPath}/server/session` and the learner class doc at `sources/{source}/chats/{uid}/classes/{context_id}`.
- **The page walk** (`chat-context.ts`, `page-walk.ts`, `fetch-activity.ts`) fetches an activity from an allowlisted authoring host and walks its visible pages, sections and embeddables; `assemblePageContext` gives a page's authored text and question definitions in authored order.
- **Activity Player** (AP-156) shows a recovery row from the parent's `delivery` (C5), reserves and reports `needsReservation` replies through `receipt` docs (C11 and "How AP uses the contract"), and times out an unanswered message after 75 seconds (`transport-firestore.ts:36`). A learner with no `resourceLinkId` gets no chat and never falls back to the anonymous path, so every turn this provider sees is on a learner conversation.
- **Dependencies.** `functions/package.json` has no `ajv` (only a transitive `ajv` 6.12.6); jest is 24 with `ts-jest`; Node 22. The functions read config from `.env.<project>` files and secrets from Secret Manager (`functions/README.md`), and a deploy fails when a declared secret is missing in the project.

## Requirements

### Routing and refusal

- R1. A `user` turn on a learner conversation whose matched assistant entry (`resolveAssistant` in `assistants.ts`, called from `drain.ts`) names `foreverlearning` is answered by ForeverLearning. Any other turn (an entry naming another provider, no entry, an anonymous or old-path conversation) never calls ForeverLearning. The ForeverLearning provider refuses on its own, per turn, any turn that is not on a learner conversation or whose entry does not name it, with `PermanentUnitError` and `INTERNAL_ERROR`, without calling ForeverLearning (test), so the guarantee does not rest only on AP's lookup or on the drain's routing.
- R2. Routing stays REPORT-213's: by the unit's own activity and the matched entry, never a client provider field. The provider and entry of each turn are recorded on the session doc (`session.ts`, written by `drain.ts`). When a turn's provider or entry differs from the session doc's (the match changed), the drain gives the provider empty per-conversation state, so it starts a new provider conversation while the stored transcript continues (test for a switch from OpenAI to ForeverLearning and back).
- R3. The entry's `view` and `studentCanChooseView` never change what is sent to ForeverLearning (test: the same message under entries differing only in those two fields gives the same request body, apart from the trace's generated ids, the capture epoch and the session id, since each offering is a different conversation).

### Sessions and identity

- R4. One ForeverLearning session per student per class, kept in the learner class doc's `providerState.foreverlearning` (`learner.ts`: `learnerRef`, `ensureLearner`), spans the class's ForeverLearning offerings; each offering keeps its own conversation, transcript, delivery and cursor, and each turn names its own activity, page and task. `X-User-Id` is the class doc's `learnerId`, never a portal id.
- R5. The first ForeverLearning turn in a class with no open session prepares one with `POST /v1/quest/sessions`, sending one constant `setup` from the provider (`kind: "practice"`, `posture: "guided"`, a generic subject, and an assignment saying each turn names its activity, page and task), since the session spans the class's offerings and no one activity's task fits; it changes only when ForeverLearning says otherwise. Two conversations of the class preparing at the same moment end with one session (both use one saved preparation key, which ForeverLearning answers idempotently), so neither closes the other's (emulator test with two offerings).
- R6. A session is known closed when a turn's stream carries `session_ended`, or when a 403 `DEVELOPER_OPERATION_REFUSED` is followed by `GET /v1/session/status` answering `closed`. Then every conversation of the class whose last turn used that session gets AP-156's `closed` state on its next turn, without a call to ForeverLearning (C5). A conversation that has never used a ForeverLearning session has nothing to recover, so its first turn after the close prepares a new session for the class (R5). A `new_session` control prepares a new session for the class, unless another conversation of the class already has, in which case it uses that one. A 403 whose status check answers `active`, or whose check fails, is `blocked` (C5).

### Client and stream

- R7. The client follows ForeverLearning's AP lifecycle: prepare with `POST /v1/quest/sessions`, turns with `POST /v1/chat` (the packet in `context`), the pinned catalog with `GET /v1/activity-player/sessions/{id}/catalog`, session status with `GET /v1/session/status`, and receipts with `POST /v1/activity-player/sessions/{id}/delivery`. Every request carries `Authorization`, `X-Assignment-Id`, `X-User-Id` and `FL-API-Version: 2026-12-01` (a constant); session preparation and chat turns, and no other request, carry an `Idempotency-Key` (the only calls ForeverLearning's API description gives it). Closing a session (`POST /v1/sessions/{id}/end`), `/recover` and request lookup (`GET /v1/requests/{request_id}`) are not part of this client (Out of Scope).
- R8. Only `SseParser`'s chunk handling is ported from CLUE (`shared/fl-packet/sse.ts`): an event split across network reads is reassembled, and malformed events are skipped. Nothing of CLUE's packet or event mapping is ported.
- R9. A reply is accepted only after the whole stream has arrived and validates: a `metadata` event with a `request_id`, exactly one `display` content part that parses as JSON and validates against `ap.response.v1`, `display_complete`, `safety_status`, `quest_receipt` and `done`. A stream that ends early or a missing receipt makes the outcome unconfirmed, and an `error` event takes its state from its code (R24). Nothing is shown from a partial stream (`ap-integration.md`: "Buffer the native stream until the complete packet and terminal identity/completion receipts validate").
- R10. The response packet's fields are kept as ForeverLearning sends them. A `reply` with a `learner_message` becomes an `assistant` doc with `userText` set to the message's text (`text_bold`, which AP renders with `textBoldSegments` in `src/components/chat/chat.tsx`); a `no_reply` is a committed turn written as an `assistant` doc with `userText: null` (AP-156 C4's silent reply). `highlight` and `focus` directives are written as the reply's `highlights` (AP-156 C7) with their `label` and `op`. REPORT-216 owns the reply doc's further directive fields (decision 3's `directive_id`, `step_id` and `basis`): its field list adds `interactiveId`, `targetId`, `directiveId`, `basis` and `order` to `highlights[]` and a `tours[]` array (with `order`) whose steps carry `receiptStepId`, so this story does not define them. Every directive, tours included, is kept in the server-only reply record for the receipt relay (R28). Directives appear only once REPORT-216 and AP-157 send interactive context.
- R11. A ForeverLearning `reply` carries `needsReservation: true` (AP-156 C4 sets it on ForeverLearning replies). A `no_reply` never does: "A model `no_reply` creates no delivery obligation" (ForeverLearning's `ap-system-events` and `ap-integration` docs; Doug, 2026-12-05), so it is never reserved, in the panel or in an interactive, and no receipt is ever relayed for it (AP-156 C4: AP never reserves a silent reply or writes a receipt for it). `historyOnly` is true only when the packet's `delivery.surface` is `"none"` (the closeout reply); `delivery.fallback` is `"history_only"` on every reply, so it says nothing about a single reply (AP-156 C4).
- R12. The ForeverLearning request id (`req_…`) is kept for every accepted turn: it is needed for delivery receipts and for REPORT-216's `/recover`.

### Context packet

- R13. Every turn's `context` is an `ap.context_packet.v1` that validates against the vendored `ap.context.v1.schema.json` with `ajv` before it is sent, and is at most 24,576 bytes. A packet that fails is never sent: the unit is stepped over with `errorCode: "CONTEXT_INVALID"` and the ajv errors are logged.
- R14. `envelope`: `catalog_version` and `policy_ref` from the session's pinned catalog (`registry.registry_version`, `registry.policy_ref`); `trace` with a client request id (a new UUID per request), an investigation id (a UUID per conversation, renewed when the provider conversation restarts, R2) and a turn number counting from 1 per investigation.
- R15. `trigger`: `{kind: "learner_text", origin: "chat"}` for a typed message. `prompt` is the `user` doc's `text`, trimmed. The backend does not check the prompt itself (Doug, 2026-12-08): a prompt ForeverLearning refuses (blank on a `learner_text` turn, or over `ChatRequest.prompt`'s 10,000 UTF-16 code units) comes back as `400 DEVELOPER_INVALID_REQUEST`, which is `failed` (R24), so the student can continue past it.
- R16. `activity_context`, every turn, from the unit's `user` doc and the server's page walk: `source {system: "concord.activity-player", lesson_id}`, where `lesson_id` is the canonical activity URL `resolveActivityUrl` (`fetch-activity.ts`) builds from the allowlisted host of the doc's `activityUrl` and the doc's `activityId` (`https://authoring.concord.org/api/v1/activities/<activityId>.json` for every seeded entry, the Jira's form), never the `activityUrl` taken whole, which on a sequence is the sequence's URL (AP-156 C4: `getResourceUrl()`); `activity_id` and `page_id` from the doc; `page_visit_id` from the doc's `pageVisitId` (AP-156 C4); `sequence_id` from the doc's `activityUrl` when it names a sequence listed for the activity in the catalog, else the catalog's first `sequence_ids` entry (the schema requires a `sequence_id`, and a standalone activity URL names none); `content_sha256` from the catalog's activity; `task_id` `page:<pageId>`, which must be one of the catalog page's `task_ids`; `task_prompt` from the page walk: the visible question prompts (each question's authored `prompt`) and the visible text blocks of the page, HTML stripped and whitespace collapsed, in authored order; when that exceeds 1500 characters the question prompts are kept and text blocks fill what is left, cut on a word boundary (if the question prompts alone exceed 1500 characters, they are cut on a word boundary and no text block is added); when it is empty, the page's name, else `Page <n>`. The Jira asks only for a `task_prompt` of at most 1500 characters from the page walk; question prompts are kept first because on activity 14384 two simulation pages run past 1500 characters with their questions last, so a plain cut would drop the questions, and the page name stands in because the schema requires at least one character. An activity or page that is not in the pinned catalog, or a catalog activity that lists no sequence (the packet requires one), is never sent: the unit is stepped over with `errorCode: "CATALOG_MISMATCH"`, because ForeverLearning would refuse it.
- R17. `interactive_context` is `null` and `feedback_context` is `[]` in this story. Saved answers are not sent with turns: ForeverLearning will learn the student's work through its Attention path (Jira; `ap-week-one-integration` 10). They never go in `feedback_context` or `task_prompt`.

### Between-turn activity

- R18. Every turn sends an honest empty `between_turn_activity` (`ap.context.v1` requires it): `capture_epoch` (a UUID per conversation, renewed with the investigation), `from_revision` and `to_revision` both the conversation's last accepted revision (`"0"` before any), as decimal strings, `events: []`, `provenance {producer: "concord.activity-player", capture: "observed", adapter_version}` and `completeness {collection_active: true, coalesced: 0, dropped: 0, unknown_periods: true}`. The interval is reported as unobserved because no activity is collected into turns (Jira; `ap-week-one-integration` 14b: "if the upstream forwarder makes the interval unknowable, report unknown_periods:true"), so ForeverLearning suppresses automatic help for it and Help stays available.
- R19. Log units never call ForeverLearning and are not buffered: the provider answers a `log` unit with no reply and no state change, so the drain's cursor moves past it (Jira). The drain never counts a log unit toward `maxTurnsPerDrain` (`drain.ts:225-231`, R30). Logs from pages outside the entry's `pageIds` never reach the provider: the drain steps over them before it looks up the provider (`drain.ts:310-317`).
- R20. The revision advances only from the reply's `in_reply_to.accepted_activity`: when its `capture_epoch` is the conversation's, its `to_revision` becomes the conversation's last accepted revision; when it is null or names another epoch, nothing advances ("Advance from the accepted interval only").
- R21. Carrying logs or saved answers to ForeverLearning is not part of this story: ForeverLearning asks integrators to defer per-turn batching and coalescing because its Attention path will receive activity as it happens (`ap-attention-pending`), and that contract is not yet published. REPORT-216 adds event turns (Jira).

### Durable delivery and recovery

- R22. Before a turn is sent, its exact request body, our reservation id (the `Idempotency-Key`), the session id and the source doc ids are saved in a server-only reservation doc (under `{parentPath}/server/`, beside the session doc, which the rules deny to every client: `functions/README.md`, "Provider seam and server-only state"), and the parent's `delivery` becomes `{state: "unknown", code: "REQUEST_PENDING"}` with `status: "generating"` (AP-156 C5). ForeverLearning's `request_id` is added to the reservation as soon as the `metadata` event arrives. An `Idempotency-Key` is never sent without its reservation, and a saved request is resent only byte for byte under its own key. The saved body is exempt from indexing in `firestore.indexes.json`.
- R23. On success the reply, the reservation's deletion, the `delivery` deletion, the provider state and the cursor commit together (C5: "On success the backend deletes `delivery` in the same write as the reply").
- R24. On failure the backend writes the parent's `delivery` (a new `id`, `messageId` of the source `user` doc, `state`, `code`, `requestId` when known: the `metadata` event's, or a refusal's `request_id`, which `learn-guide-recovery.md` makes the request's own id when an accepted request fails before its response begins; REPORT-216's `/recover` call uses the same id) with `status: "error"` and a `kind: "delivery"` notice doc (C4: `notice` = the state, `sourceMessageId`, `code`, `resolved: false`, `activityId`, `pageId`, owner fields, no student-facing text), one notice per failure, keyed by the `delivery.id`, so a retried message that fails again gets a new notice and the earlier one is never rewritten (C4 lets the backend update only `resolved` and `resolution`), releases the lock, and leaves the unit at the head of the queue. The state comes from ForeverLearning's error `code`, never the HTTP status, per C5's table: `DEVELOPER_POLICY_BLOCKED` and `400 DEVELOPER_INVALID_REQUEST` are `failed` (resending the same body is refused again; Doug, 2026-12-04), with a refusal's `field` and `issue` logged; `DEVELOPER_OPERATION_REFUSED` is never resent and is `closed` or `blocked` after the status check (R6); `DEVELOPER_WORKLOAD_REVIEW_REQUIRED`, `REQUEST_FAILED` and other refusals before acceptance are `retryable`; `REQUEST_IN_PROGRESS` and `DEVELOPER_UNAVAILABLE` are `unknown`; `DEVELOPER_WORKSPACE_NOT_READY`, `IDEMPOTENCY_KEY_REUSED` and 402 are `blocked`; an `error` event in the stream is mapped by its `code` the same way (so a `DEVELOPER_OPERATION_REFUSED` there also goes to the status check); any other code, a transport failure, a timeout, an `error` event with no code in the table or an incomplete stream is `unknown` (`DELIVERY_UNCONFIRMED`, or `HTTP_<status>` with no code, C6). A committed reply that fails `ap.response.v1` validation is `failed` with `RESPONSE_INVALID`, since resending replays the same packet.
- R25. While a failure `delivery` exists (any state except the in-flight `unknown` with `status: "generating"`), newer `user` and `log` docs stay queued, then drain in order once it is resolved; they are never sent ahead of the failed turn (C5). A `delivery` still at `REQUEST_PENDING` when a drain starts (left by a drain that died after dispatch, whose lock was reclaimed as stale) is turned into an `unknown` failure with `DELIVERY_UNCONFIRMED` for its message before anything drains, so the student is offered recovery instead of waiting on a turn no invocation is running; its `requestId` is the delivery's, or else the saved request's. A recovery control queued behind such a delivery is taken before the conversion, as a same-key `retry`, which is what the converted `unknown` failure would offer: a delivery is only at `REQUEST_PENDING` there after its drain's lock was reclaimed.
- R26. Recovery controls (AP-156 C4, C5) are handled through the seam's `recover` (`runRecovery` in `recovery.ts`), under the lock. A control is valid only when its owner fields match the parent's, its `recoveryId` equals `delivery.id` and its `action` is the one offered for the state; otherwise it is `stale_or_invalid` and changes nothing. On a valid control:
  - `retry` on `retryable`: the saved body is sent again under a new reservation id (a refusal at the door was never accepted; after `409 REQUEST_FAILED` a new key is required).
  - `retry` on `unknown`: never a new identity. The saved body is resent byte for byte under its original key, so ForeverLearning replays a committed result without a second charge, or answers `REQUEST_IN_PROGRESS`, which leaves the state `unknown` (`learn-guide-recovery.md`; Jira; Doug, 2026-12-08: same-key resend is the only recovery read, with no request lookup).
  - `continue` on `failed`: the failed turn is consumed, the cursor advances past it, the notice is marked `resolved: true, resolution: "continued"`, and queued work drains.
  - `new_session` on `closed`: the conversation moves to the class's open session (R6), a `new_session` notice is written (`resolved: true`, with the control's `activityId` and `pageId` and the owner fields, C4), and queued work resumes on it.
  - On `retry`, the failure's notice is left as it is. A retried turn that succeeds marks that notice `resolved: true, resolution: "recovered"` in the reply's commit; one that fails again writes a new notice (R24), and the earlier one stays unresolved, since AP-156 C4 takes the latest notice for a message.
- R27. An interrupted turn is never generated twice: a test drops the stream after `metadata` and shows the recovery resending the saved body under the same key and ForeverLearning replaying the committed result, with no second charged request.

### Delivery receipts

- R28. Each new `receipt` doc (on create only; the backend's own `mayPresent` and `relayedAt` updates are ignored) whose owner fields match its conversation's is relayed to `POST /v1/activity-player/sessions/{id}/delivery` as `APDeliveryRequest`: `request_id` and the session id from the server-only record, under the receipt's own conversation, of the reply named by `sourceMessageId` (a receipt can never reach another conversation's reply), `component` and `step_id` from the receipt (`"message"` and `""` for a plain message; a directive's `directive_id` as `component`), `status`, and `binding {page_visit_id: <the receipt's pageVisitId>, interactive_id, basis}`, where `interactive_id` and `basis` come from the reply's directive (both null for a plain message), never from the receipt doc. On a `reserved` receipt, ForeverLearning's `may_present` is written back as `mayPresent`; every relayed receipt gets `relayedAt`. The relay does not take the conversation lock, so it never waits behind a turn. Directive and tour-step receipts from AP-157 go the same way. A final receipt with no `reserved` before it is relayed the same way (AP-156 C11): `stale` for a reply that arrived after its page visit ended, `unknown` for one whose source carries no visit, and whatever final follows a `reserved` write the rules rejected; `unavailable` also covers a reply whose grant did not arrive within AP's 75-second wait. Each carries its own `pageVisitId`, which the rules require on every receipt. A plain message's final receipt has the fixed doc id `{replyId}-final` and its `reserved` receipt a generated one (AP-156 C11); the relay reads the receipt's fields, never its id, and the rules refuse a second write at that id, so each reply's final message receipt is relayed once. A whole-tour cancellation (`dismissed` with an empty `stepId`; `ap-integration.md`: "Dismiss a tour using its directive ID, empty step ID and dismissed status") is bound to the tour's directive: `component` the tour's `directive_id`, `step_id` `""`, the tour's `basis` and its first step's `interactive_id`. Any other status with an empty `stepId` on a tour is not relayed, only logged: "Whole-tour `stale` with empty step_id is not supported" (`ap-week-one-integration` 5, 6, 8 and 8a); a step that goes stale is reported with its own `stepId`. Tested with the stub: message reserved then rendered, reserved again after rendered (`mayPresent: false`), `unknown`, a final `stale` with no `reserved` before it, a directive's binding taken from the reply, a tour step's binding, a tour `dismissed`, and a tour-level `stale` that makes no request.
- R29. A `reserved` receipt that cannot be relayed (no reply record, a ForeverLearning error, a timeout) gets `mayPresent: false`, so AP treats the reply as refused (a quiet turn, AP-156 "How AP uses the contract") instead of waiting; other statuses that fail are logged.

### Lock and timeouts

- R30. The ForeverLearning provider sets `maxTurnsPerDrain: 1` (`TutorProvider.maxTurnsPerDrain`, counted per provider in `drain.ts`, so OpenAI turns never use up its allowance): one ForeverLearning call per invocation, the rest handed to `chatTutorWake` (asserted in R32's two-pages test).
- R31. The ForeverLearning chat request timeout is below AP's 75-second reply timeout. Every other request has its own shorter timeout, and the longest a turn can take (activity fetch, prepare, catalog and chat, with any wait for the class session's lease, R36) is below AP's 75 seconds too for a turn a student waits on (every turn in this story; REPORT-216's event turns are outside this bound), so a turn's outcome is recorded before AP offers recovery, and below the function timeout, which is below the stale-lock window (`STALE_LOCK_MS`). A turn's chat therefore never starts later than AP's 75 seconds less the chat timeout and a margin after the turn starts, and the lease waits end by then. The Jira bounds only the ForeverLearning request; the whole turn is bounded because one invocation can also fetch the activity, prepare a session, read the catalog and check the session status, and a turn that ran past 75 seconds would leave AP offering recovery while the turn still held the lock. The chat functions' timeout is raised for ForeverLearning; the exports share one runtime setting, so OpenAI turns get the same limit, which changes nothing for them. `STALE_LOCK_MS` is set from the function timeout, keeping its invariant. A test with a stub that never finishes shows the turn ending with `status: "error"`, an `unknown` delivery and the lock released. The triggers stay no-retry.
- R32. A learner's conversation spans the offering's activities and pages: turns from different pages and activities are answered in order, and two pages sending at once are both answered (emulator test against the stub).

### Config, secrets and the stub

- R33. `FL_BASE_URL` and `FL_ASSIGNMENT_ID` are params in `functions/.env.report-service-dev` and `.env.report-service-pro`; the dev project uses ForeverLearning's production API (`https://developers-api.foreverlearning.ai`) with a lasting live-mode key on the AP assignment (the AP assignment is live-mode, and no AP test-mode assignment exists: ForeverLearning, 2026-12-07, question 13), and the base URL, assignment and key stay configuration; the API key (`FL_API_KEY`, scopes `chat` and `sessions:read`) is a secret in Secret Manager in both projects before any deploy that declares it; the API version is a constant. `functions/README.md` gives a `.env.local` and `.secret.local` recipe that points the emulator at the local stub.
- R34. A local stub ForeverLearning replays the package's captures (`replays/ap/`: a normal reply, lost-response recovery and replay, textless Help, `focus` on an interactive surface, `no_reply`, an `error` event after partial content, `session_ended`, and prepare responses), the probe captures (delivery, catalog, status, the 400 and 403 refusals) and Terry's sanitized request bodies, plus fixtures for the errors not yet captured (409, 422, 429, 503) and a tour. CI runs the tests against it; nothing in CI calls ForeverLearning. Jest 24 gets a small test environment that hands the tests Node 22's own `fetch`, `Response`, `AbortController` and `ReadableStream`, which jest 24's node environment leaves out (it already has `TextDecoder`).
- R35. `functions/README.md` documents the params and secret, the stub recipe, the timeouts, the error and delivery codes this story adds (`CONTEXT_INVALID`, `CATALOG_MISMATCH`, `RESPONSE_INVALID`, `SESSION_CLOSED` for a conversation told its class session closed without a request, R6, and `SESSION_BUSY`, R36), and the class session's lease.

### One call at a time on the class session

- R36. Every ForeverLearning call a turn makes on a class's session (prepare, catalog, chat and session status) is made under a lease on the server-only learner class doc that holds the session (`learner.ts`; REPORT-213 leaves serializing class state to this provider), taken before the call and released after it, so the class's offerings, and the student's tabs, never call ForeverLearning on one session at once (Jira; `ap-week-one-integration` 14a: "Serialize requests on that shared session"). The lease names its holder and expires a few seconds after the call's own timeout, so a holder that dies never blocks the class for longer than that. A caller that finds the lease held waits for it. A turn's waits end by the latest moment its chat can start and still end inside AP's 75 seconds (R31), so a turn never shows AP's recovery row while it is still running. A turn that cannot get the lease in time sends nothing and ends with `SESSION_BUSY` and `status: "error"` (no `delivery`), the unit left at the head of the queue to run on the next trigger, as a failed session preparation does; it is not retried automatically (Jira; Doug, 2026-12-08). The receipt relay's delivery call takes no lease, and receipts are relayed as they arrive (Jira; Doug, 2026-12-08): a reply's reservation is made as the next queued turn's chat starts, so behind a lease it would wait out that chat and could end refused, and ForeverLearning accepts receipts during a turn, since it allows the browser to reserve directly (`ap-week-one-integration` 5, 6, 8 and 8a: "Browser reservation remains valid too"). Emulator test against the stub: two offerings of one class sending at once are both answered, one after the other, with the stub recording no overlapping requests; a lease left by a dead holder is taken once it expires; a lease held past the wait gives `SESSION_BUSY` with no request.

## What REPORT-216 builds on

- The client, stream parser, reservation and delivery mapping (R7 to R12, R22 to R26), unchanged for `system_event` and interactive turns; REPORT-216 adds `trigger` kinds, `interactive_context`, `opportunity_id`, the `APOpportunityObserved` event and `/recover` for opportunity receipts.
- No between-turn buffer: every turn in this story sends the empty interval (R18 to R20), and REPORT-214's Jira leaves automatic event help suppressed until ForeverLearning's Attention path is in place. Whatever events and completeness REPORT-216's event turns send, it adds to `betweenTurnActivity` by addition, as it adds its other inputs.
- The class session's lease (R36), which REPORT-216's calls take like any other.
- The receipt relay (R28), which ForeverLearning's event gate reads: a pending or `unknown` receipt for an automatic reply suppresses event help on that page visit.
- REPORT-216 adds to this story's code, by addition in its own work: the `ap.opportunity_receipt.v1` schema and `chat()` returning a suppressed opportunity's receipt, an optional `turnState` on `ChatTurnError`, `PermanentUnitError` and `DeliveryFailure`, optional trigger, `interactive_context` and `feedback_context` inputs to `buildContext`, each defaulting to this story's value, and `FL_EVENT_TURN_BUDGET_MS`, the event-turn budget asserted below the function timeout.
- The server-only reply record (R28), which keeps each directive's `directive_id`, target and `basis` for bindings. REPORT-216 writes the reply doc's directive fields (R10), and AP-157 reserves directives and tour steps from them.

## Technical Notes

- **Files touched (expected):** new modules under `functions/src/chat/` for the ForeverLearning client, SSE parser, packet builder, schema validation, class session lease, reservation, delivery mapping and the provider; `functions/src/chat/drain.ts` and the seam (`provider.ts`) by addition; `functions/src/chat/fl/receipts.ts` (the receipt relay, called from `handle-create.ts`); `functions/src/chat-tutor.ts` (secret, params, timeout, registry entry); vendored schemas under `functions/src/chat/fl/schemas/`; the stub and its fixtures under `functions/src/chat/` test folders; `firestore.indexes.json` (the exemption); `functions/package.json` (`ajv`); `functions/.env.report-service-dev`, `.env.report-service-pro`; `functions/README.md`.
- **Verified by a throwaway check (2026-12-04, deleted after):** with the transitive ajv 6.12.6, a packet with null `interactive_context`, two log events with scalar details, a 1500-character `task_prompt` and `capture: "observed"` validates against `ap.context.v1.schema.json`; a 1501-character prompt, a 65-character detail string and an object detail are each rejected; every `replays/ap/*.sse` capture's display packet validates against `ap.response.v1.schema.json`, and `injected-post-publication-error.sse`'s partial content does not parse as JSON.
- **Verified before the implementation spec (throwaway, deleted):** a `jest-environment-node` 24.9.0 instance exposes `TextDecoder` but no `fetch`, `Response`, `AbortController` or `ReadableStream`, all of which the host Node 22 has, so the test environment in R34 has to copy those four in. ForeverLearning's Learn contract makes `Idempotency-Key` a required header on `POST /v1/quest/sessions` and its setup guide says to create a session "with a saved `Idempotency-Key`", which R5's one-session-per-class preparation relies on; the probes never sent the same key twice, so the stub test exercises it.
- **Verified for the empty interval (throwaway, 2026-12-08, deleted after):** with ajv 6.12.6, Terry's `corrected-chat.json` context with R18's `between_turn_activity` (`events: []`, `from_revision` and `to_revision` `"0"`, `coalesced: 0`, `dropped: 0`, `unknown_periods: true`) validates against `ap.context.v1.schema.json`; without the `events` key it does not, so the empty list is sent.
- **Dev key:** a lasting live-mode key on the AP assignment from ForeverLearning's developer workspace (R33); the probes' test-mode key expired Dec 7.
- **Timeouts observed:** turns of 12 to 30 seconds; prepare about 2 seconds; catalog, status and delivery under 1 second. ForeverLearning's kits use a 120-second client timeout (`learn-guide-timing.md`), which AP's 75-second reply timeout rules out here.

## Out of Scope

- Turns started by interactives or events, `interactive_context`, Help with no text, `APOpportunityObserved`, opportunity receipts and `/recover` for them (REPORT-216, AP-157).
- Acting on directives and tours in the Activity Player (AP-157); the panel's side of receipts and recovery (AP-156).
- Saved answers with turns, and carrying logs to ForeverLearning: both wait for ForeverLearning's Attention path (R17, R21).
- ForeverLearning on production: the production entries list stays empty and production gets no seed (`functions/README.md`, "Seeding the entries"); only the secret and params exist there.
- Identity migration or aliasing of `learnerId` (asked of ForeverLearning).
- Closing a session with `POST /v1/sessions/{id}/end`: no Sprint 32 story ends sessions, which close when the next session's first turn closes them.
- Request lookup (`GET /v1/requests/{request_id}`): a lost reply is recovered by a same-key resend (R26; Jira; Doug, 2026-12-08).
- Teacher or researcher views of conversations or charges.

## Open Questions

<!-- Requirements-focused questions only (scope, acceptance criteria, business rules).
     Implementation questions go in implementation.md. -->

### RESOLVED: Does ForeverLearning want the student's saved answers, and where?
**Context**: Decision 4 asked Terry; `ap.context_packet.v1` has no field for them, and they never go in `feedback_context` or `task_prompt`.
**Options considered**:
- A) Not sent with turns.
- B) Appended to the prompt, which ForeverLearning allows only for synthetic experiments (`ap-week-one-integration` 10).

**Decision**: A (Jira, 2026-12-08, from ForeverLearning's Dec 7 answers): saved answers are not sent with turns; ForeverLearning will learn the student's work through its Attention path (R17).

### RESOLVED: Which base URL and assignment does the dev project use?
**Context**: The probes used the production API (`developers-api.foreverlearning.ai`) with a test-mode AP key that expired Dec 7; a staging host (`developers-api-staging.foreverlearning.ai`) exists for `fl_stag_` keys.
**Options considered**:
- A) Production API with a lasting live-mode key on the AP assignment.
- B) The staging API with a staging key and assignment.

**Decision**: A (Jira, 2026-12-08): the AP assignment is live-mode and no AP test-mode assignment exists (ForeverLearning, 2026-12-07, question 13). The base URL, assignment and key stay configuration (R33).

### RESOLVED: What does `historyOnly` mean for a ForeverLearning reply?
**Context**: AP-156 C4 set `historyOnly` from `delivery.fallback: "history_only"`, but `ap.response.v1` makes `fallback` the constant `"history_only"` on every reply (every capture has it), so read literally every ForeverLearning reply would never be shown as a new message. The field that distinguishes a reply not meant for display is `delivery.surface` (`"none"` on the closeout reply in `hosted-end-http-0.sse`, `"chat"` on ordinary replies). Terry confirms what `history_only` means on Dec 7.
**Options considered**:
- A) `historyOnly: true` only when `delivery.surface` is `"none"`; AP-156 C4's wording is corrected to say so.
- B) Follow C4 literally (every reply history only).
- C) Never set `historyOnly` until Terry answers.

**Decision**: A (Doug, 2026-12-04): R11. AP-156 C4 now says so: `historyOnly` is true only when `delivery.surface` is `"none"`.

### RESOLVED: What `setup` does a class-spanning session get?
**Context**: `POST /v1/quest/sessions` needs `setup.task` (`kind`, `subject`, `assignment`), and the session spans every ForeverLearning offering of a class (decision 2), so no one activity's task fits. The probes used a module-wide Wildfire assignment and Terry's example a page task; nothing in Jira or the decisions says what Concord sends. Assistant entries carry no ForeverLearning options (REPORT-213).
**Options considered**:
- A) One constant setup in the provider (`kind: "practice"`, `posture: "guided"`, a generic subject and an assignment saying each turn names its activity, page and task), until ForeverLearning says otherwise.
- B) A setup per assistant entry, added to REPORT-213's entries.
- C) Ask ForeverLearning before building, and block session preparation on the answer.

**Decision**: A (Doug, 2026-12-04): R5. Terry is asked on Dec 7.

### RESOLVED: What `completeness` does the backend claim?
**Context**: `ap-integration.md` asks for "honest capture provenance", and ForeverLearning's event gate requires `collection_active: true` and `unknown_periods: false` (Terry, 2026-12-04). The backend cannot see gaps on the client: AP forwards logs only while its transport runs (on enabled pages, and only while the panel is open unless `forwardLogsWhileClosed`), and a reload drops a log held in AP's 3-second coalescing window.
**Options considered**:
- A) `collection_active` equals the entry's `forwardLogsWhileClosed`; `unknown_periods: false`; `dropped: 0`.
- B) `collection_active: true`, `unknown_periods: true` on every turn until AP-157 reports gaps.
- C) Leave the honest flags to AP-157, which sends the host's observation; this story sends A.

**Decision**: B (Doug, 2026-12-04), now on every turn: `collection_active: true`, `coalesced: 0`, `dropped: 0`, `unknown_periods: true` (R18; Jira, 2026-12-08). ForeverLearning's table (`ap-week-one-integration` 14b) gives this combination for an interval the host could not observe; it suppresses automatic help and leaves Help available.

### RESOLVED: Are `POST /v1/sessions/{id}/end` and `/recover` built in this story?
**Context**: Jira lists both in the client, but no flow in this story calls them: sessions close when the next session's first turn closes them (probe phase 5), and `/recover` reconciles event opportunities, which only REPORT-216's `system_event` turns produce. Building them now leaves untested, uncalled code.
**Options considered**:
- A) Leave each to the story that calls it (`/recover` to REPORT-216; `end` to whatever story ends sessions).
- B) Build both in the client now with unit tests against the stub.

**Decision**: A (Doug, 2026-12-04), as the Jira now says: `end` is out of scope, and REPORT-216 adds `/recover` to this story's client.

### RESOLVED: Does the backend reserve replies itself?
**Context**: Decision 3 asked whether the backend may reserve a message on arrival. ForeverLearning's Dec 7 answer (`ap-week-one-integration` 5, 6, 8 and 8a): "The backend may reserve the message after accepting the full result ... Browser reservation remains valid too. Only one owner should claim the display attempt."
**Options considered**:
- A) Keep browser reservation: AP writes the `reserved` receipt and the backend relays it (R28).
- B) The backend reserves in the reply's commit and hands `may_present` to AP.

**Decision**: A (Doug, 2026-12-08). B still needs the relay for `rendered`, `stale`, `unavailable` and `unknown`, changes AP-156's, AP-157's and this story's settled contract, and reserves before the panel knows whether the page visit is still current.

### RESOLVED: Judgment call: where the reservation and the reply record live
**Options considered**:
- A) Under the conversation's `server` subcollection (`{parentPath}/server/…`), beside REPORT-213's session doc.
- B) A top-level private collection keyed by a hash of the message path, as the handoff patch does.

**Decision**: A. REPORT-213 places server-only docs there (`functions/README.md`, "Provider seam and server-only state"), the rules deny every path below a parent but `messages` (`firestore.rules`), and the handoff's reason for a top-level collection (CLUE's qa and dev roots allow client writes to arbitrary descendants) does not hold in report-service's rules.

### RESOLVED: Judgment call: a reply that fails `ap.response.v1` validation
**Options considered**:
- A) `failed` with `RESPONSE_INVALID`: the student continues past it.
- B) `unknown`: the student checks for the reply.
- C) `blocked`: support required.

**Decision**: A. The turn committed and was charged, so resending or looking it up returns the same packet (B loops), and nothing a student or support does changes it (C strands the conversation).

### RESOLVED: Judgment call: log units and the one-turn cap
**Options considered**:
- A) A log unit does not count toward `maxTurnsPerDrain`.
- B) Every unit counts, so each log run after a turn hands off to a fresh invocation.

**Decision**: A, which REPORT-213's drain already does (only `user` units count, per provider, and the drain hands off only when the next unit is a `user` unit: `drain.ts:225-231`, `:291-294`), so this story adds nothing to the seam for it. The cap exists to keep each slow ForeverLearning call inside one invocation's timeout (Jira); a log unit makes no call and is not buffered (R19).

### RESOLVED: Low confidence: how `task_prompt` is built
**Context**: Terry's examples send the page's question text. Today's page walk (`assemblePageContext`) yields Xhtml content (HTML) and question `authored_state` (JSON), not plain prompts.
**Options considered**:
- A) The page's visible text blocks (HTML stripped) and each question's `prompt` from its authored state, in authored order, joined and cut to 1500 characters on a word boundary; the page name when that is empty.
- B) Only the question prompts.

**Decision**: A, adjusted (resolved without needing a decision). Checked on production activity 14384 (sequence 855, fetched 2026-12-04): its pages' text plus prompts run 0 to 2,059 characters, and two of its simulation pages (164319 at 2,059, 164320 at 1,615) exceed the 1500-character cap with the questions last, so a plain cut drops the questions. R16 therefore keeps every question prompt and lets text blocks fill the rest; page 164325 has neither, so the page name stands in, since the schema requires at least one character. Question authored states hold the prompt as `prompt` (open response, multiple choice, image question); B loses the page's instructions (for example 164319's numbered "Drought Investigation" steps).

### RESOLVED: One capture epoch per conversation on a shared session (confirmed)
**Context**: Each offering's conversation keeps its own capture epoch and revision, but the ForeverLearning session is shared by the class's offerings (decision 2), so two capture epochs could interleave on one session. Nothing in the package says whether ForeverLearning tracks accepted intervals per epoch.
**Options considered**:
- A) An epoch per conversation (and per investigation), as R18 says.
- B) One epoch per class session, with one cursor in the class doc shared by the class's conversations.

**Decision**: A, confirmed by ForeverLearning (`ap-week-one-integration` 14a: "Independent observation streams can interleave when each keeps its own investigation/capture epoch and advancing cursor") and by the Jira ("`capture_epoch` (one per conversation)").

## Self-Review

Roles: Senior Engineer, Product Manager (scope against the Jira), Security Engineer, Contract consumer (AP-156, AP-157 and REPORT-216 as written in their specs and Jira), QA Engineer, Operator. Each finding was checked against the code, the package or the probe captures before being recorded.

### Senior Engineer

#### RESOLVED: the timeout chain bounded only the chat request
R31 kept the chat request under the function timeout, but one invocation can also fetch the activity (`FETCH_TIMEOUT_MS` 8 s, `fetch-activity.ts:22`), prepare a session (about 2 s in the probes), read the catalog and, after a 403, check the session status, each before or after the chat call. With the chat request alone under the limit, a slow prepare could still push the invocation past it while it holds the lock. R31 now bounds the whole turn.

#### RESOLVED: a new conversation after its class session closed
R6 gave `closed` to conversations "whose last turn used that session", leaving a conversation with no ForeverLearning history undefined. Showing "Start a new conversation" on a student's first message would offer a recovery for nothing; R6 now says such a conversation prepares a new class session, as R5 does for any class without an open one.

#### RESOLVED: a page whose question prompts alone pass 1500 characters
R16 kept every question prompt whole, so such a page would fail validation and every message on it would be stepped over as `CONTEXT_INVALID`. R16 now cuts the prompts on a word boundary in that case (activity 14384's longest is 641 characters, so the Wildfire pages are unaffected).

### Product Manager

#### RESOLVED: the log-unit cap rule was a second copy of REPORT-213's drain
REPORT-213's drain already counts only `user` units toward `maxTurnsPerDrain` and hands off only before a `user` unit, so this story's "seam addition" for log units restated another story's contract. The judgment call now cites the drain, and the implementation's `countsTowardCap` is gone. Every other requirement was checked against the Jira, the recorded decisions and the cited contracts; no other requirement goes beyond them.

### Security Engineer

#### RESOLVED: the receipt relay's reply lookup was not scoped
`sourceMessageId` is a client-written string (REPORT-213's rules check only that it is a non-empty string: `firestore.rules`, the `receipt` clause). R28 now looks the reply record up only under the receipt's own conversation, so a learner can never have the backend reserve or report another conversation's reply.

### Contract consumer

#### RESOLVED: the `new_session` notice's fields
AP-156 C4 gives a `new_session` notice the recovery control's `activityId` and `pageId` and the owner fields, and no `sourceMessageId`; R26 now says so.

#### RESOLVED: tours and step ids on the reply doc
Decision 3 says reply docs keep `directive_id`, `step_id` and `basis`, and AP-157 reserves and reports each tour step (C11). AP-156 C7 defines entries for `highlight` and `focus` only, so R10 keeps tours server-side, where AP-157 cannot see a tour's steps or their `step_id`s to reserve them. ForeverLearning has not yet sent a tour (the stub's tour fixture is still asked of them), and with `interactive_context: null` this story's replies carry no directives at all.
- A) Add tours to the reply doc now, by addition to C7 (for example a `tours` array of `{directiveId, basis, steps: [{stepId, label}]}`), and tell AP-156 and AP-157.
- B) Leave tours on the reply doc to REPORT-216, which first sends the interactive context that makes ForeverLearning send any directive; keep this story's server-side record so the relay can bind tour-step receipts.

**Decision**: B (Doug, 2026-12-04): REPORT-216 owns the reply doc's directive fields, `highlights[]` and `tours[]` with `receiptStepId` (R10); this story keeps the server-side record the relay binds receipts from.

### Operator

#### RESOLVED: raising the timeout touches the OpenAI exports
The three chat exports share REPORT-213's `tutorFunction()` runtime options, so the raised timeout applies to OpenAI turns too. Nothing in OpenAI's path depends on the 60-second default; R31 now says so, so a reviewer does not read it as a ForeverLearning-only change.

