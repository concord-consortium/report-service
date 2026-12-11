# Chat contract, rules and provider seam for ForeverLearning

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-213
**Repo**: https://github.com/concord-consortium/report-service
**Implementation Spec**: [implementation.md](implementation.md)
**Status**: **In Development**

## Overview

The Activity Player's chat backend gets three things in this story: one learner conversation per student per offering, which only its owner can write; a provider seam with OpenAI moved behind it; and a list of assistant entries that decides which tutor answers each activity, which the Activity Player reads through a `matchAssistant` callable. It is the backend half of the Firestore chat contract in AP-156's spec, and the base REPORT-214 (the ForeverLearning provider) and REPORT-216 (interactive and event turns) build on.

## Project Owner Overview

Today any portal student who knows another student's conversation key can write into that student's tutor conversation, and the activity has no way to say which tutor should answer. After this story, a student's conversation is tied to their own sign-in and class offering, so nobody else can write into it, and an admin-edited list of assistants (starting with the two ForeverLearning Wildfire sequences, 855 and 856) decides which tutor answers each activity, how much of the conversation the sidebar shows by default and whether the student may change that, and which pages the chat appears on. Changing that list needs no code deploy.

Nothing changes for students until the Activity Player's matching change (AP-156) is released: the old conversation paths keep working for the Activity Player builds in use today, anonymous runs keep OpenAI exactly as before, and existing OpenAI conversations keep answering. ForeverLearning itself does not answer until REPORT-214; until then a ForeverLearning activity on the dev project reports a "provider unavailable" error code instead of a reply.

## Background

REPORT-213 is the second story in epic AP-155 ("ForeverLearning in the Activity Player"), Sprint 32, built on Thu Dec 10. The Jira story's AI instructions are the scope. It implements the backend side of the **Firestore chat contract** (C1 to C11) in AP-156's spec, `specs/AP-156-foreverlearning-in-the-activity-player-chat/requirements.md` in activity-player; where the Jira text and that section differ, the section wins. This spec cites its sections as "AP-156 C1" and so on.

Background design, in the oob global namespace:

- `streams/foreverlearning-ap/plan.md`, "FY27 Sprint 32": the decisions (assistant entries in a backend-only Firestore doc seeded from a JSON file; the server picks the provider; conversations keyed by uid and offering; old path kept until a cleanup PR; release order).
- `streams/foreverlearning-ap/sprint-32-review.md`: why, checked against the code (the ownership defect probe, the missing provider seam, the backend creating parents).
- `streams/foreverlearning-ap/sprint-32-stories.md`: all nine stories' Jira text (S2 is this story; S3 is REPORT-214; S5 is REPORT-216).
- `streams/ai-server/design.md`, sections 2, 5 and 8: the AI server this backend is shaped to move onto (assistants matched by what the app shows, the server choosing the provider, sessions per principal and offering).
- The researchers' 2026-12-01 answers (Amy Pallant and Hee-Sun Lee, via Leslie Bondaryk): the Wildfire Hazbot is task (page) oriented and works only on the designated simulation pages for now; a flood module may be per activity later.
- Doug's decision of 2026-12-03, after his 1:1 with Leslie Bondaryk (the PI): what the tutor remembers is ForeverLearning's business, so storage no longer follows memory. A learner has one conversation per offering, across every activity in it, and how much of it the sidebar shows is a display setting on the assistant entry (`view`, `studentCanChooseView`) that the backend never acts on.
- Doug's decisions of 2026-12-04, on ForeverLearning's Dec 4 integration package (`fl-package-2026-12-04/decisions-2026-12-04.md`): ForeverLearning allows one open session per learner on an assignment, and the first turn on a newly prepared session closes the previous one, so the ForeverLearning session is per student per class, spanning the class's offerings, while each offering keeps its own conversation and transcript. The ForeverLearning user id (`X-User-Id`) is a random pseudonym generated once per student per class and stored server-side, never the portal user id. ForeverLearning options are not part of an assistant entry (the AP assignment and its policy are configured on ForeverLearning's side, per project).

What exists today (verified on report-service's master before this story):

- **Rules.** The chat block (`firestore.rules:170-239`) matches only `sources/{source}/chats/{key}/activities/{activityId}/pages/{pageId}`. `{key}` is a learner key or a run key, and the rules never compare it with the caller, so a learner can create a parent or messages at another learner's path (the ownership defect, confirmed by the 2026-11-30 probe). A client may create the parent with owner fields only (`chatParentCreate`, `:186-193,231`); messages are `kind` `user` or `log` with one shared field whitelist (`chatMessageCreate`, `:195-213`); reads use `studentWorkRead()`, and a missing parent is readable (`chatParentRead`, `:225-227`). Learner owner fields are pinned to the token by `learnerOwnerCreate()` (`:44-48,73-77`).
- **Trigger.** One 1st-gen `onWrite` export, `chatTutorOnWrite` (`functions/src/chat-tutor.ts:35-85`, registered in `functions/src/index.ts:32,96`), on the per-page path only. It ignores deletes and kinds other than `user` and `log`, takes the per-conversation lock (`acquireLock`, `drain.ts:366-386`, which creates the parent with owner fields when it is missing), drains, and on a thrown failure writes `status:"error"` and `error` (`chat-tutor.ts:81`). It must stay no-retry (`:73-76`).
- **Drain.** OpenAI is wired straight into `processUnit` (`drain.ts:181-225`): it reads `conversationId` and `promptInstalled` from the parent, creates the conversation and installs the page prompt on the first turn, and returns them as a `parentUpdate` committed with the cursor (`:341-353`). Units are a lone `user` doc or a run of up to 20 adjacent `log` docs (`extractUnit`, `:136-146`); log turns' output is dropped (`:220-222`). The page comes from the path (`findPage`, `:84-93`). A `PermanentUnitError` (`permanent-error.ts`) is stepped over (`:316-337`) and settles the conversation to `error` unless a later unit succeeds (`:290-303`). The window guard scans past a block of non-pending docs (`:270-279`). Assistant docs carry `kind`, `userText`, `createdAt` and owner fields only (`:220-221`).
- **Activity fetch.** A `user` doc's `activityUrl` supplies the authoring host (allowlisted, `fetch-activity.ts:17,37-60`) and the path supplies the id; a log-first turn uses the project's `AUTHORING_HOST` (`:70-73`, `chat-tutor.ts:33`). Validation failures are `PermanentUnitError`; a non-2xx fetch is a plain error (`:113`).
- **Tests.** `tests/chat-rules.test.js` (19 rules tests, four of them parent creates at `:72,99,104,109`); `functions/src/chat/drain.test.ts` (pure coalescing tests, and emulator drain tests with a fake OpenAI that self-skip without `FIRESTORE_EMULATOR_HOST`).
- **Indexes.** The collection-scoped `messages` indexes (`platform_id`, `platform_user_id`, `createdAt`; `run_key`, `createdAt`) apply to any collection named `messages`, so the new paths need no new index.
- **Tokens.** rigse signs the Firebase uid as `MD5(portal-qualified user URL)` (`rails/lib/firebase_token_claims.rb:10-16`) and puts `user_type: "learner"`, `class_hash` and an integer `offering_id` in a learner's claims (`jwt_controller.rb:243-250`). A researcher token (`user_type: "user"`) also carries `offering_id` (`:305-317`), so the learner rules must check `user_type`.
- **Older Activity Player builds** create the parent from the client and swallow a denied create (`ensureParent`, activity-player `transport-firestore.ts:278-320` on master); the message `add()` that follows is what reports a real failure, and the backend's lock creates the parent. A missing parent is already readable, so their status listener stays attached.
- **CLUE's seam** (`collaborative-learning` `functions-v2/src/chat/provider.ts`, `routing-provider.ts`, `openai-provider.ts`, `fl-provider.ts`) is the model: the drain keeps the lock, cursor and batch; a provider gets the parent and the message and returns the reply and what to persist; the router picks the provider and builds providers lazily, because a function holds only the secrets it declares. CLUE persists provider state on the parent and reads the provider from the message; this backend does neither (AP-156 C3, no client provider field).
- **Sequences 855 and 856** (production authoring, checked 2026-12-02): 855 is activities 14383 to 14387 and 856 is 14388 to 14392. Eleven pages in each embed a `wildfire.concord.org` interactive, listed in Technical Notes. The sequence JSON carries each activity's pages with the same ids as the activity JSON. Staging authoring has no activity 14384 or 14389 (404).

## Requirements

### Rules

- R1. A learner may create `user`, `log`, `recovery` and `receipt` docs under the learner path (AP-156 C1), `sources/{source}/chats/{uid}/offerings/{offeringId}/messages`, only when the path `{uid}` is `request.auth.uid`, the token's `user_type` is `learner`, the path `{offeringId}` and the doc's `resource_link_id` both equal `string(request.auth.token.offering_id)`, the owner fields pass `learnerOwnerCreate()`, and the doc carries no `run_key`. Each kind is checked against its own field list (B1), so a later story adds a field to one kind without touching the others (AP-156 C10).
- R2. On the learner path every `user`, `log`, `recovery` and `receipt` doc carries `activityId` and `pageId`, each a positive integer, and `pageVisitId`, a string of 1 to 64 characters (AP-156 C4; ForeverLearning's `page_visit_id` requires at least one), and every `user` and `log` doc carries `activityUrl` as a string. The path names no activity or page to compare them with, and nothing in Firestore says which activities an offering holds, so the rules check type only. The backend fetches the activity by the unit's `activityId` from the allowlisted host of its `activityUrl` (an OpenAI turn whose unit starts with a log keeps today's fetch from the project's `AUTHORING_HOST`, as resolved below), and a `pageId` that is not a visible page of that activity fails with `PAGE_NOT_FOUND` (B6); a wrong id can affect only the writer's own conversation. `createdAt` keeps today's orderable-type check.
- R3. No client may create or update any parent doc, on any path. `chatParentCreate` and its `allow create` are deleted from the old path; the four parent-create tests become one "client parent create denied" test per path (old and learner).
- R4. No client may create `assistant` or `delivery` docs, or update or delete any message, on any path. Reads are as today: parents with `chatParentRead()` (a missing parent is readable), messages with `studentWorkRead()`. Server-only docs (B4) and the assistant config doc (B5) are unreadable and unwritable by every client.
- R5. The old path keeps today's message rules (anonymous and learner `user` and `log` docs, one whitelist) until the cleanup PR, with one addition: an optional `pageVisitId`, a string of 1 to 64 characters, on both kinds, which the Activity Player now writes on anonymous docs too (AP-156 R8 and C8; Doug, 2026-12-04). It stays optional there, since builds that predate AP-156 write none; anonymous runs keep their `run_key` paths unchanged. A doc carrying both `run_key` and `platform_id` stays denied there, and any `run_key` doc is denied on the learner path.
- R6. Emulator tests cover, on the learner path: own `user`, `log`, `recovery` and `receipt` docs allowed (a `receipt` with each of its five statuses), including docs from two activities in one offering; a foreign uid, a foreign offering, a mismatched or missing `resource_link_id`, a non-learner token carrying `offering_id`, a `run_key` doc (with and without learner fields), an extra field per kind, a missing, non-integer or non-positive `activityId` or `pageId` on each kind, a missing, non-string, empty or 65-character `pageVisitId` on each kind, a doc under an `activities` path below the offering, a `user` or `log` doc without `activityUrl`, a bad recovery `action` or `recoveryId`, a `receipt` with an unknown `status`, an empty `sourceMessageId` or `component`, or a non-string `stepId`, client-written `processedAt`, `mayPresent` and `relayedAt`, an anonymous `receipt` on the old path, an `assistant` doc, a parent create and a message update all denied; the missing-parent read and AP's owner query allowed; the server-only and config docs denied. On the old path: an anonymous `user` and `log` doc with a `pageVisitId` of 64 characters and with none allowed, and one that is empty, of 65 characters or a number denied.

### Trigger and drain

- R7. One new trigger export serves the learner path beside today's export, which keeps serving the anonymous and old learner paths. Both act only on the creation of a doc (an update or delete is ignored), so the backend's own updates to `recovery` and `delivery` docs never start work (AP-156 C4). A learner's parent is one conversation per student per offering, across every activity in the offering, with its own lock, cursor, status, delivery and session doc (which holds its OpenAI state); what a provider keeps for the student across the class lives in the learner class doc (R19, B4). The backend creates the parent on the first message, as the lock does today.
- R8. On a learner conversation each doc's `activityId` and `pageId` fields name its activity and page; on an anonymous or old conversation the path's do. A turn never mixes pages or activities: a run of logs ends where either changes, and a reply carries the `activityId` and `pageId` of the docs it answers.
- R9. Every `assistant` doc the backend writes, on every path, carries `activityId` and `pageId` (numbers, copied from the source docs; REPORT-214's `delivery` docs carry both too, AP-156 C4) and `sourceMessageId` (the id of the last source doc answered) as well as today's fields (AP-156 C4). The owner fields the backend copies onto the parent and its own docs include `resource_link_id` when the source doc has it (AP-156 C2), so learner parents and replies carry all four.
- R10. A failed turn sets `errorCode` (B6) beside `status:"error"` and `error`; a conversation that settles to `idle` has `errorCode` and `error` deleted. This applies on every path.
- R11. An owner-equality check runs before the lock (the triggering doc against an existing parent, and on the learner path against the path's offering) and before dispatch (every doc of the unit against the parent's owner fields). A mismatching doc never reaches a provider and is never answered: it is stepped over and logged, and it does not change the conversation's `status`, `error` or `errorCode`, so a doc someone else wrote cannot put an error on the owner's panel.
- R12. Log units, the poison-pill skip (`PermanentUnitError`), the window guard, the 20-log cap, the turn limit, dropped log-turn output and the no-retry trigger all behave as today. A provider may cap the turns one invocation answers (B3); the drain then hands the rest of the queue to a fresh invocation instead of answering it in this one.

### Provider seam and state

- R13. OpenAI moves behind a provider seam (B3): the drain keeps the lock, cursor, batch and owner fields; the provider gets the unit, the conversation and its own saved state, and returns the reply and its new state. OpenAI chat behaves exactly as before: the existing drain tests pass unchanged apart from where provider state is read and written, and an OpenAI turn is smoke-tested after each `report-service-dev` deploy.
- R14. Provider state (model conversation ids, prompt-installed flags, provider session and trace ids, turn numbers) is never written on a parent or a message. It lives in the conversation's server-only session doc (B4). OpenAI keeps one model conversation per page in it, keyed by activity and page together (`<activityId>/<pageId>`), so an offering's conversation has one per page it has been asked about. Page ids can repeat across a sequence's activities (AP's sample sequence reuses 1000), so state is never keyed by page id alone. State a provider keeps per student per class (ForeverLearning's open session, REPORT-214) lives in the learner class doc instead (R19).
- R15. Existing anonymous and old-path conversations keep their OpenAI conversation: when the session doc has no state for the page, the OpenAI provider reads the legacy `conversationId` and `promptInstalled` from the parent and saves them into the session doc on its next successful turn. The legacy fields are never written again.
- R16. A turn is routed to a provider by its conversation's matched assistant entry (B5, `resolveAssistant`), never by a provider field a client writes; the entry is found from the unit's `activityId` and the authoring host of the unit's own `activityUrl`, so turns on different activities of one offering may route differently. Entries apply to learner conversations on the new path; anonymous and old-path conversations always use the default provider (OpenAI) with no entry. An entry naming a provider this deploy has no implementation for (ForeverLearning until REPORT-214) settles the unit with `errorCode: "PROVIDER_UNAVAILABLE"` and never falls back to another provider. The provider that answered is recorded on the session doc.
- R17. When the matched entry has `pageIds` (page ids; a listed id enables that page in each of the entry's activities that has it), a `log` unit from another page is stepped over without reaching the provider, and a `user` doc from another page settles the unit with `status:"error"` and `errorCode: "PAGE_NOT_ENABLED"` (AP-156 C9).
- R18. A `recovery` doc's creation is handled under the conversation's lock, like a turn: the backend takes the lock (with R11's owner check), hands the control to the provider of the conversation's last turn, marks the control `processedAt` and the provider's `disposition` exactly once, saves any state the provider returns, then drains the queue as usual (AP-156 C5). A control with no parent or another owner's fields is marked `stale_or_invalid` without the lock or a provider call. A provider with no delivery records (OpenAI, and every provider in this story) returns `stale_or_invalid` and changes nothing, since no `delivery` can exist for it to match.

### Identity

- R19. Each student in a class has one server-only learner class doc (B4), shared by every learner conversation of that student in that class's offerings and built only from learner owner fields (`platform_id` present, no `run_key`, non-empty `context_id`); anonymous and old-path conversations have none. It holds `learnerId`, the id a provider sends as the student's user id (ForeverLearning's `X-User-Id`): a random pseudonym (`ap-` and a random UUID) generated the first time any of the class's conversations needs it and never changed, since ForeverLearning promises no alias or migration. It is never built from the portal user id, a name or an email, so it is the same in every offering of a class and different in each class; two drains creating it at once end with one id. The doc's owner fields are compared with the conversation's owner before dispatch (R11): a mismatch fails the unit with `INTERNAL_ERROR` and never calls the provider. It also holds the state each provider keeps per student per class: a turn in a second offering of the class sees, and does not reset, what a turn in the first saved, so a second offering never closes the first one's ForeverLearning session (test with a stub provider; REPORT-214 tests it against ForeverLearning). Unit tests cover the pseudonym's form, its stability across two offerings, a second class getting another id, and no class doc for an anonymous or old-path conversation.

### Assistant entries and the lookup

- R20. Assistant entries live in a JSON file in the repo, one list per project (B5), and are copied into a backend-only Firestore doc by a seed script, for the emulator, `report-service-dev` or `report-service-pro`. Changing an entry is an edit to the file and a run of the script, with no functions deploy; the backend sees the change within a minute (the doc is cached briefly).
- R21. The seed script expands each sequence URL into its activity URLs from the sequence JSON on the sequence's own authoring host, normalizes every URL, and refuses to write when an entry is malformed, a URL does not normalize, a sequence cannot be fetched, a `pageIds` id is not a visible page of the entry's activities, or an activity or sequence belongs to two enabled entries.
- R22. The file's `report-service-dev` list has sequences 855 and 856 as ForeverLearning entries with `view: "page"`, `studentCanChooseView: false`, `forwardLogsWhileClosed: true` and `pageIds` set to their simulation pages (Technical Notes); the dev project is seeded. The `report-service-pro` list is empty in this story.
- R23. `matchAssistant` is an HTTPS callable (AP-156 C9) that refuses unauthenticated calls, normalizes `resourceUrl` with the same normalizer the seed script and the drain use, and returns `{provider, intro, view, studentCanChooseView, forwardLogsWhileClosed, pageIds?}` for an enabled entry whose sequence or expanded activities include the URL, or `null` (no match, a disabled entry, or a URL that does not normalize). It never throws for a URL it cannot match. `view` (`"sequence"`, `"activity"` or `"page"`, what AP's sidebar shows by default) and `studentCanChooseView` are display settings for AP; the backend never acts on them.
- R24. The lookup and turn routing agree: an activity matches an entry through `matchAssistant` exactly when its turns route to that entry.

### Release and docs

- R25. Deploy order: rules and indexes first, then functions. The cleanup PR that removes the old learner path's rules and trigger handling ships after AP-156 is released everywhere; it is not part of this story.
- R26. `functions/README.md` documents the chat paths and rules, the triggers, the provider seam and the session doc, the assistant entries and their settings, the seed script, `matchAssistant`, the error codes, the deploy order and the OpenAI smoke test.

## Backend chat contract (B1 to B9)

This section is what REPORT-214 and REPORT-216 build on and extend. It adds the backend's own rules to AP-156's Firestore chat contract (AP-156 C1 to C11), which it does not repeat. Every name here is provider-neutral: a provider id appears only as a value in an entry and as a key in the provider registry.

### B1. Rules per kind

The learner path has one create rule, `chatLearnerMessageCreate(uid, offeringId)`, made of the owner check (R1), the `createdAt` check, the place check (`chatPlaceOk()`: `activityId` and `pageId` positive integers and `pageVisitId` a string of 1 to 64 characters, R2) and one clause per kind:

| Kind | Allowed fields, besides the learner owner fields (`platform_id`, `platform_user_id`, `context_id`, `resource_link_id`) | Value checks |
|---|---|---|
| `user` | `kind`, `text`, `createdAt`, `activityUrl`, `activityId`, `pageId`, `pageVisitId`, `sequenceTitle`, `activityTitle`, `activityIndex`, `activityCount` | `text` a non-empty string; `activityUrl` a string |
| `log` | `kind`, `createdAt`, `activityUrl`, `activityId`, `pageId`, `pageVisitId`, `interactive_id`, `interactive_url`, `action`, `value`, `data` | `activityUrl` a string |
| `recovery` | `kind`, `createdAt`, `action`, `recoveryId`, `activityId`, `pageId`, `pageVisitId` | `action` in `retry`, `continue`, `new_session`; `recoveryId` a string of 1 to 80 characters |
| `receipt` | `kind`, `createdAt`, `sourceMessageId`, `component`, `stepId`, `status`, `activityId`, `pageId`, `pageVisitId` | `sourceMessageId` and `component` non-empty strings; `stepId` a string; `status` in `reserved`, `rendered`, `stale`, `unavailable`, `unknown` (AP-156 C4, C11). `mayPresent` and `relayedAt` are backend-only and not in the list |

Each kind's field list is its own function (`chatUserKeys()`, `chatLogKeys()`, `chatRecoveryKeys()`, `chatReceiptKeys()`). A story that adds a client-written field adds it to that kind's list (and any value check to that kind's clause); a new client-written kind adds a list and a clause, and carries `activityId`, `pageId` and `pageVisitId` like the others, since the place check applies to every kind. The old path's single whitelist allows an optional `pageVisitId` on `user` and `log` docs (R5). Backend-written kinds (`assistant`, `delivery`) and backend-only fields need no rules change.

### B2. Triggers

| Export | Path (under `sources/{source}/chats/`) | Conversation kind |
|---|---|---|
| `chatTutorOnWrite` (existing) | `{key}/activities/{activityId}/pages/{pageId}/messages/{messageId}` | anonymous (`run_key` docs) or old learner |
| `chatTutorLearner` (new) | `{uid}/offerings/{offeringId}/messages/{messageId}` | learner, one per student per offering |

Both act only on a doc's creation and share one handler: a `user` or `log` doc takes the lock and drains; a `recovery` doc takes the lock and drains with the control, which the drain hands to the provider's `recover` (B3) before the queue; a `receipt` doc is ignored in this story (REPORT-214 adds its relay to this handler, on create only, since the backend's own `mayPresent` and `relayedAt` updates re-fire the trigger); every other kind is ignored. The queue never contains `recovery` or `receipt` docs (only `user` and `log` docs are units). The handler builds a `Conversation` from the path: `{type: "anonymous" | "legacyLearner" | "learner", parentPath, source, uid?, offeringId?, key?, activityId?, pageId?}`, where an old-path conversation is `anonymous` when its triggering doc has `run_key`, and `activityId` and `pageId` are path segments, present on anonymous and old conversations only. A third export, `chatTutorWake`, fires on the creation of a doc in the top-level `chatWakes` collection, which only the drain writes (the rules' default deny covers it) when it hands a conversation to a fresh invocation (B3); it takes the lock and drains that conversation. The triggers stay no-retry. Each conversation's work (lock, cursor, status, `delivery`, per-conversation provider state) is keyed by its parent doc; what a provider keeps per student per class is in the learner class doc (B4).

### B3. Provider seam

```ts
interface ChatTurn {
  conversation: Conversation;            // B2
  unit: { kind: "user" | "log"; docs: MessageSnapshot[] };
  activityId: string;                    // the unit's activity (R8): the docs' field on a learner conversation, else the path's
  pageKey: string;                       // the unit's page id (R8), as a string; per-page state keys on activityId and pageKey together
  assistant: AssistantEntry | null;      // B5; null = default provider, no entry
  owner: OwnerFields;                    // the parent's owner fields
  parent: DocumentData;                  // the parent as read at the start of the turn, read-only
  session: SessionDoc;                   // B4, as of this turn: read at the start of the drain, with each earlier turn's commit applied
  state: Record<string, unknown>;        // session.providerState[provider.id] (opaque to the drain)
  learner: LearnerContext | null;        // learner conversations only (R19)
}

interface LearnerContext {
  learnerId: string;                     // B4's pseudonym, the student's id per class
  state: Record<string, unknown>;        // the class doc's providerState[provider.id] (opaque to the drain)
}

interface TurnResult {
  reply: { userText: string | null; highlights?: Highlight[] } | null;  // null: no assistant doc
  state: Record<string, unknown>;        // replaces session.providerState[provider.id]
  learnerState?: Record<string, unknown>; // replaces the class doc's providerState[provider.id] when present
}

interface TutorProvider {
  readonly id: string;                   // equals the entry's `provider` value
  readonly maxTurnsPerDrain?: number;    // absent: no cap below the drain's turn limit
  processTurn(turn: ChatTurn): Promise<TurnResult>;
  recover(req: RecoveryRequest): Promise<RecoveryResult>;  // R18, called under the lock
}

interface RecoveryRequest {
  conversation: Conversation;
  control: MessageSnapshot;              // the recovery doc
  owner: OwnerFields;
  parent: DocumentData;                  // read-only, as for a turn
  session: SessionDoc;
  state: Record<string, unknown>;        // session.providerState[provider.id]
  learner: LearnerContext | null;
}

interface RecoveryResult {
  disposition: "accepted" | "stale_or_invalid";
  state?: Record<string, unknown>;       // replaces session.providerState[provider.id] when present
  learnerState?: Record<string, unknown>; // replaces the class doc's providerState[provider.id] when present
}
```

- The drain builds the `assistant` doc from `reply` (`kind`, `userText`, `createdAt`, `activityId`, `pageId`, `sourceMessageId`, `highlights` when non-empty, owner fields) and commits it, the new provider state, the session doc's other fields, any `learnerState` and the cursor in one batch. A provider never writes the parent, the cursor or a message itself.
- The class doc is shared by the class's conversations, each under its own lock, so two of them can write one provider's `learnerState` in turn; the last write wins. A provider whose class state must not be overwritten (ForeverLearning preparing a session) serializes that itself in REPORT-214.
- A `log` unit may return `reply: null` and keep what it learned in `state` (OpenAI's log turns add to the model conversation; REPORT-214's provider reads no logs and returns no reply for a log unit). The drain drops any reply to a `log` unit, as today.
- A provider signals failures by throwing: `PermanentUnitError` (with an optional `code`) means the unit is stepped over; `ChatTurnError(code)` means the turn failed and the conversation settles to `error` with that code, cursor unadvanced; anything else is `PROVIDER_ERROR` when thrown from the provider call and `INTERNAL_ERROR` otherwise (B6).
- A `recovery` create runs inside the drain, under the lock, before the queue: the drain picks the provider named by `session.provider` (the default when absent), calls `recover`, and in one transaction marks the control `processedAt` and `disposition` (only if it has no `processedAt` yet, so a redelivered event changes nothing) and writes any returned `state`; then it drains as for a `user` doc. An unregistered provider is `stale_or_invalid`. A throw from `recover` is handled like a turn's (the trigger's catch writes `status:"error"`), leaving the control unconsumed. If the lock is held, the control is left unconsumed and logged, as in the handoff. AP shows a recovery action while `status` is `generating` once its 75-second reply timeout has elapsed (AP-156 C5), for example after a drain crashed holding the lock, which is reclaimed only after five minutes; the student's next click after the lock is free is handled. REPORT-214, which sets the ForeverLearning timeouts and the stale-lock window, decides whether that wait needs shortening.
- A provider with `maxTurnsPerDrain` caps the turns one invocation answers. Only `user` units count toward the cap: a `log` unit is a turn the provider may answer by keeping what it learned in `state` and calling nothing (REPORT-214's provider reads no logs and returns no reply for a log unit), so log units run in the invocation they reach. Once the drain has run that many `user` units through such a provider and the next pending unit is a `user` unit, it ends the invocation: in one batch it deletes the parent's `lockedAt` (leaving `status: "generating"`, which `acquireLock` treats as free) and writes a `chatWakes` doc naming the conversation; `chatTutorWake` then takes the lock and drains on. Each invocation advances the cursor before it hands off, so a chain ends when the queue does. A client doc arriving in between may take the lock first; the wake then backs off as any trigger does. Without the setting (OpenAI) the drain behaves as today, including the turn-limit error.
- The registry maps provider ids to factories and builds only the one a turn needs, so a turn needs only that provider's secrets. The default provider is `openai`.
- REPORT-214 extends the seam by addition (for example a `delivery` result, `RecoveryResult` fields for the cursor, `delivery` and notice writes the drain commits with the control, and the drain-start check that leaves the queue untouched while a failure `delivery` exists); it does not change these fields.

### B4. Server-only session doc and learner class doc

One doc per conversation, at `{parentPath}/server/session`, written only by the backend (in the same batch as the cursor) and denied to every client. Fields:

| Field | Type | Meaning |
|---|---|---|
| `conversationType` | string | B2's type |
| `uid`, `offeringId` | string | learner conversations only, from the path |
| `activityId`, `pageId` | number | anonymous and old conversations only, from the path |
| `owner` | map | the owner fields (AP-156 C2) the conversation belongs to |
| `assistantId` | string \| null | the entry the last turn routed by; null for the default provider |
| `provider` | string | the provider that answered the last turn |
| `providerState` | map of provider id to map | each provider's own state, opaque to the drain. OpenAI's is `{pages: {"<activityId>/<pageId>": {conversationId, promptInstalled}}}`, one model conversation per page of each activity |
| `updatedAt` | server timestamp | |

The learner class doc (R19) is one per student per class, at `sources/{source}/chats/{uid}/classes/{context_id}`, written only by the backend and denied to every client (nothing below `chats/{uid}` but the offering parents and their messages is matched). `context_id` is the class hash the rules pin to the token's `class_hash`; a value that is empty or contains `/` gets no class doc and the unit fails with `INTERNAL_ERROR`. Fields:

| Field | Type | Meaning |
|---|---|---|
| `owner` | map | `platform_id`, `platform_user_id`, `context_id` of the student in the class |
| `learnerId` | string | the pseudonym (R19); set once, on create |
| `providerState` | map of provider id to map | each provider's state per student per class, opaque to the drain |
| `createdAt`, `updatedAt` | server timestamp | |

REPORT-214 uses `provider` and `assistantId` to start a new provider conversation when the match changes, keeps ForeverLearning's open session under the class doc's `providerState.foreverlearning` (when it closes, each of the class's conversations gets `closed` on its next turn, AP-156 C5), and adds its own server-only docs (for example the request reservation) beside the session doc under `{parentPath}/server/`.

### B5. Assistant entries and `matchAssistant`

The file `functions/chat-assistants.json` holds one list of entries per project: `{"report-service-dev": [...], "report-service-pro": [...]}`; the emulator uses the dev list. Each entry:

| Field | Type | Notes |
|---|---|---|
| `id` | string | unique, stable (for example `wildfire-855`); recorded on session docs |
| `enabled` | boolean | a disabled entry matches nothing |
| `provider` | string | a provider id in the code's registry list (`openai`, `foreverlearning`) |
| `activityUrls` | string[] | authoring activity URLs in any form B7 accepts |
| `sequenceUrls` | string[] | authoring sequence URLs; the seed expands each into its activities |
| `intro` | string \| null | returned by `matchAssistant`; never sent to a model |
| `view` | `"sequence"` \| `"activity"` \| `"page"` | AP-156 C9; what AP's sidebar shows by default; display only, the backend never acts on it |
| `studentCanChooseView` | boolean | AP-156 C9; display only |
| `forwardLogsWhileClosed` | boolean | AP-156 C9 |
| `pageIds` | number[], optional | non-empty when present; AP-156 C9. Not ambiguous for any entry the seed accepts: entries list authoring activities, whose page ids are database ids that do not repeat on one host (855's and 856's 22 are distinct), and AP's sample sequence, which repeats ids, never normalizes into an entry (B7) |

The seed script writes `config/chatAssistants` (denied to clients) as `{assistants: [<entry without the URL lists>], resources: [{key, assistantId}], seededAt, seededFrom}`, where `resources` holds the normalized key of every sequence and every expanded activity of every enabled entry, and `seededFrom` is the git commit. Both `matchAssistant` and the drain read it through one loader cached for 60 seconds per instance.

- `matchAssistant(resourceUrl)`: normalizes the URL (B7) and returns the settings of the entry its key maps to, or `null`.
- `resolveAssistant(host, activityId)`: the drain's lookup for a learner conversation's turn; it maps the key `{host}/activities/{activityId}`, with the unit's `activityId`, the same way, so R24 holds by construction for the sequences as they were when last seeded. A sequence that later gains an activity matches through `matchAssistant` while that activity's turns route to the default provider until the seed is re-run, which `functions/README.md` says. The host is the allowlisted host of the `activityUrl` on the unit's first doc; on the learner path every `user` and `log` doc carries one (B1), so routing never falls back to the project's `AUTHORING_HOST`. A URL that does not parse or whose host is not allowlisted matches no entry, so the turn goes to the default provider, whose own validation then rejects a bad `user` doc as today.

An entry for any activity or sequence, with any `view`, and an entry for any provider all use the same fields; the AI server's assistants replace this file and doc behind the same callable.

### B6. Error codes the backend writes

| Code | When |
|---|---|
| `ACTIVITY_FETCH_FAILED` | the activity URL is invalid, not allowlisted, mismatched, or the fetch or parse fails (`fetch-activity.ts`) |
| `PAGE_NOT_FOUND` | the unit's page is not a visible page of the unit's activity (`findPage`, shared by every provider) |
| `PAGE_NOT_ENABLED` | a `user` doc's page is not in the entry's `pageIds` (R17) |
| `PROVIDER_ERROR` | the provider call failed |
| `PROVIDER_UNAVAILABLE` | the entry's provider has no implementation in this deploy (R16) |
| `INTERNAL_ERROR` | anything else, including the drain's turn limit |

All match AP-156 C6's format; `PROVIDER_UNAVAILABLE` is an addition C6 and C10 allow without an AP change. REPORT-214 adds its delivery codes.

### B7. URL normalization

One function, `normalizeResourceUrl(url)`, used by the seed script, `matchAssistant` and `resolveAssistant`. It accepts `getResourceUrl()`'s forms (`https://<host>/activities/<id>`, `https://<host>/sequences/<id>`) and the authoring API forms (`https://<host>/api/v1/activities/<id>.json`, and the same for sequences), with `http` or `https`, any letter case in the host, a trailing slash, and any query or fragment, and returns `<host>/activities/<id>` or `<host>/sequences/<id>`, or `null` for anything else (a sample activity name, another path, an empty string).

### B8. Conversations and pages

A learner conversation is one per student per offering, across every activity in it; a turn's activity and page are R8's. With `pageIds` (R17) only listed pages reach the provider. What the tutor remembers is the provider's: OpenAI keys one model conversation per page by `<activityId>/<pageKey>`, since page ids can repeat across activities; REPORT-214 keeps one ForeverLearning session per student per class, in the learner class doc (B4), so a student's offerings in one class share it while each keeps its own conversation and transcript. `view` changes only what AP shows.

### B9. What later stories add

- REPORT-214: the ForeverLearning provider in the registry, with `maxTurnsPerDrain: 1` (one turn per invocation; a log unit calls nothing and so never counts, as B3 says), the raised function timeout and the shorter stale-lock window (`STALE_LOCK_MS`) that goes with it; one ForeverLearning session per student per class, with its state under the learner class doc's `providerState.foreverlearning` and `learnerId` as `X-User-Id`; delivery records on the parent and `delivery` notice docs, one per failure, carrying the source unit's `activityId` and `pageId` as `assistant` docs do (AP-156 C3, C4); real recovery handling through `recover`; and the relay of each new `receipt` doc to ForeverLearning, with ForeverLearning's `may_present` written back as `mayPresent` (AP-156 C11). Each is an addition to the seam (B3) or to B1's lists; none changes them.
- REPORT-216, by addition to B1's lists and B2's kinds:
  - a new client kind, `interactive` (a turn started from an interactive, such as Hazbot's button), with its own field list: `activityUrl`, optional `text`, `replyTo` (`interactive` or `chat`), a required `targetId` of 1 to 128 characters, an `interactive` map, and the four orientation fields `user` docs carry. Both learner triggers act on it and the drain answers it as a lone unit, routed and filtered by `pageIds` as a `user` doc is;
  - the optional `interactive` map on `user` and `log` docs;
  - on `log` docs, the event observation (six booleans), `runId` and the page visit's `completeness`;
  - `dismissed` as a sixth `receipt` status, for AP-157's tour dismissal, which turns this story's test that denies it into an allow;
  - the reply doc's directive fields (`highlights` entries' added fields and a `tours` list), replies routed by `sourceMessageId`, and the fetch host for every unit taken from its first doc's own `activityUrl`;
  - event-started turns, switched on per assistant entry by `eventTurns`, with the session doc recording the last `runId` that started one per interactive;
  - widening the turn cap so that an `interactive` unit and an event turn count toward `maxTurnsPerDrain` beside `user` units. REPORT-216 introduces that counting rule (its `countsTowardCap`); this story counts `user` units only and has no such function.

## Technical Notes

- **Files touched (expected):** `firestore.rules`; `tests/chat-rules.test.js`; `functions/src/chat-tutor.ts`; `functions/src/index.ts`; `functions/src/chat/drain.ts` and `drain.test.ts`; new modules under `functions/src/chat/` for the seam, the OpenAI provider, the session doc, the assistant config and normalizer, identity and error codes; a new `functions/src/match-assistant.ts`; `functions/chat-assistants.json`; a seed script under `functions/scripts/`; `functions/README.md`.
- **Verified by a throwaway emulator probe (2026-12-03, deleted after):** the draft offering-path rules in B1, run beside the 19 existing chat-rules tests (56 of 56 pass). `@firebase/rules-unit-testing` v1 sets `request.auth.uid` from the test token's `uid`; `string(request.auth.token.offering_id)` turns the integer claim into the path string; own `user`, `log` and `recovery` docs, docs from two activities in one offering, a missing-parent read and AP's owner query over an admin-written reply are allowed; a foreign uid, a foreign offering, a wrong or missing `resource_link_id`, a researcher-type token with `offering_id`, a `run_key` doc, a missing, string, fractional, zero or negative `activityId` or `pageId`, a missing `activityUrl`, an extra field per kind, a bad recovery `action` or `recoveryId`, a client `processedAt`, an `assistant` doc, a parent create, a message update, docs under `activities` paths below the offering, the session doc and `chatWakes` are all denied. The new path does not overlap the old one (`offerings` versus `activities` at the third segment).
- **Receipt rules, verified by a throwaway emulator probe (2026-12-04, deleted after):** the implementation spec's learner rules block with the `receipt` clause allows a receipt with each of the five statuses and denies `dismissed`, an empty `sourceMessageId` or `component`, a numeric `stepId`, a client `mayPresent` or `relayedAt`, a missing `pageVisitId`, and an anonymous receipt on the old path, beside the 19 existing chat-rules tests (35 of 35).
- **Also verified before the implementation spec (throwaway, deleted):** an Admin-written `{parentPath}/server/session` and `config/chatAssistants` are unreadable and unwritable by a learner (the default deny covers them, since only `messages` and `pages` are matched below a parent); a 1st-gen `functions.https.onCall` and a `firestore.document(<messages path>).onCreate` compile on the installed firebase-functions 4.9.0 under TypeScript 4.9; the existing drain emulator suite runs green (13 of 13) with `firebase emulators:exec --only firestore`, so the seam tests can extend it.
- **Simulation pages** (visible pages embedding a `wildfire.concord.org` interactive, production authoring, 2026-12-02): 855: 164319, 164320, 164321 (activity 14384); 164327, 164328, 164329, 164330 (14385); 164335, 164338, 164340 (14386); 164347 (14387). 856: 164362, 164363, 164364 (14389); 164369, 164370, 164371, 164372 (14390); 164378, 164380, 164382 (14391); 164387 (14392). The first activity of each sequence has none.
- **Callable:** firebase-functions v4's 1st-gen `functions.https.onCall`, default region `us-central1`, as AP-156's probe expects (`/report-service-dev/us-central1/matchAssistant`). No callable exists in report-service yet.
- **Seed script auth:** application default credentials for dev and pro; `FIRESTORE_EMULATOR_HOST` for the emulator. It fetches only public authoring JSON.
- **Deploy:** `firebase deploy --only firestore:rules,firestore:indexes` (no `--force`; dev's three untracked indexes are expected), then functions. The indexes file is unchanged by this story; REPORT-214 adds its exemption.

## Out of Scope

- The ForeverLearning provider, its client, delivery records and real recovery handling, context packets (REPORT-214).
- Turns started by interactives or events, interactive highlight targets, and the log and event host fix (REPORT-216).
- The client side of the contract (AP-156).
- Removing the old learner path (the cleanup PR after AP-156 is released everywhere).
- Migrating or showing old learner conversations; moving existing legacy fields off old parents.
- An admin UI for assistant entries, matcher expressions and precedence (the AI server).
- ForeverLearning for anonymous runs; teacher or researcher views of conversations.
- Seeding production with any entry.

## Open Questions

<!-- Requirements-focused questions only (scope, acceptance criteria, business rules).
     Implementation questions go in implementation.md. -->

### RESOLVED: AP-156's contract described the provider session as per conversation
**Context**: AP-156's R6, C1, C3 and C5 put the provider session on each offering's conversation, while REPORT-213's Jira of 2026-12-04 keeps the ForeverLearning session per student per class (R19, B4).
**Decision**: AP-156's spec changed: provider state follows this spec, OpenAI's per conversation and the ForeverLearning session per student per class in the learner class doc, and when that session closes every conversation in the class gets `closed` when next used (REPORT-214).

### RESOLVED: How does the backend find the assistant entry for a log-only learner conversation?
**Context**: AP-156 C4 gives `log` docs no `activityUrl`, so before a student's first typed message the backend knows the activity id but not its authoring host, and entries are keyed by host and id (B5). With `forwardLogsWhileClosed: true` (the Wildfire entries) logs usually come first. On `report-service-dev`, `AUTHORING_HOST` is staging, so the production 855 and 856 activities match no entry: the logs route to OpenAI, and their fetch from staging returns 404 (activities 14384 and 14389, checked 2026-12-02), a transient error (`fetch-activity.ts:113`) that fails the head log unit on every trigger and queues the student's first typed message behind it. REPORT-216's host fix has the same gap before any typed message. This is a contract item AP-156 owns, so it was posted to AP-156's session on the stream channel (message 3159) rather than worked around.
**Options considered**:
- A) AP adds `activityUrl` (`getResourceUrl()`) to every `log` doc (a C4 addition); B1's `log` list gains `activityUrl`; `resolveAssistant` uses the unit's own host for logs too.
- B) Backend only: a log-only conversation is matched by activity id alone, and the seed script refuses an activity id listed under two hosts; a staging activity sharing a listed production id is misrouted until its first typed message.
- C) Leave it to REPORT-216 and accept the dev failure until then.

**Decision**: A (Doug, 2026-12-02). Every learner doc then says which activity it came from, so routing never guesses a host, at the cost of one field in AP-156, which is not built until Dec 8. Verified first with a throwaway emulator test on today's drain (deleted): a log then a typed message on activity 14384, with dev's staging host as the default and the fetch answering 404, failed on three triggers in a row with the cursor unmoved and no OpenAI call. Since every learner `user` and `log` doc carries `activityUrl`, B1 requires it on both kinds on the learner path (AP-156 C4 already lists it on `user` docs), and B5 drops the `AUTHORING_HOST` fallback for learner routing. The decision was posted to AP-156's session on the stream channel. The fetch for an OpenAI log-first turn keeps today's host until REPORT-216 switches it to the log's own `activityUrl`.

### RESOLVED: ForeverLearning sessions per page and "one active session per student"
**Context**: Per-page conversations would have opened one ForeverLearning session per page under one user id, and our notes (FL questions doc, question 6; `ai-server/design.md` section 8) say ForeverLearning may allow one active session per student, so per-page sessions could end each other.
**Decision**: Doug, 2026-12-03: one conversation per student per offering (B8), and what the tutor remembers is ForeverLearning's. Doug, 2026-12-04, once ForeverLearning confirmed one open session per learner on an assignment: the ForeverLearning session is per student per class, in the learner class doc (R19, B4), so a second offering never closes the first one's session.

### RESOLVED: Judgment call: where does provider state live?
**Context**: AP-156 C3 bars provider state from the parent; the Jira asks for "server-only docs keyed by conversation".
**Options considered**:
- A) A `server` subcollection under each parent (`{parentPath}/server/session`), which the rules deny by default because only `messages` and `pages` are matched below a parent.
- B) A top-level collection keyed by a hash of the parent path.

**Decision**: A. The key is the conversation by construction, nothing has to be kept in step with a hash, and later server-only docs (REPORT-214's reservation) sit beside it. The rules tests assert the denial.

### RESOLVED: Judgment call: do assistant entries apply to anonymous and old-path conversations?
**Context**: AP-156 R4 says anonymous runs never call `matchAssistant` and behave as today, and older AP builds know nothing of entries.
**Options considered**:
- A) Entries apply only to the new learner path; anonymous and old-path conversations always use the default provider.
- B) Route every conversation by entry, so anonymous runs on 855 would also reach a ForeverLearning entry.

**Decision**: A. ForeverLearning is for portal-launched students only (REPORT-213's Jira), the client never reads entries on those paths, and B would change anonymous behavior that AP-156 promises is unchanged.

### RESOLVED: Judgment call: one entries file with a list per project, production empty
**Context**: The Jira asks for one JSON file seeded to the emulator, dev or pro, and says the dev project is seeded; the 2026-12-03 decision "Sprint 32 runs on the dev project only" means no production deploys or ForeverLearning production keys.
**Options considered**:
- A) One file with a list per project; the production list is empty.
- B) One flat list seeded to whichever project is named.

**Decision**: A. Seeding production with B would put ForeverLearning on production's 855 and 856 before production keys exist; per-project lists also fit the hosts differing per environment (design.md section 5).

### RESOLVED: Low confidence: should an entry whose provider is not deployed skip the student's message?
**Context**: R16 settles such a unit with `PROVIDER_UNAVAILABLE` and steps over it, so a message typed on dev's 855 between this story's deploy and REPORT-214's never gets an answer, even after REPORT-214 deploys. Leaving it queued instead would wedge the conversation (`status:"error"` on every trigger) until the provider exists, then answer it late.
**Options considered**:
- A) Step over it with `PROVIDER_UNAVAILABLE` (as written).
- B) Leave it queued (a transient `ChatTurnError`) so REPORT-214's deploy answers it.

**Decision**: A (resolved without needing a decision). B leaves the head unit failing on every trigger (the cursor advances only on success, `drain.ts:316-319`), so every later message in that conversation also waits and the panel shows an error for as long as the provider is missing; a late answer to a day-old question is no better than the error code. The window is one day on dev only (REPORT-214 is built the next day, and AP-156 is not released before both), and A is also the right behavior for a provider later removed from the registry while an entry still names it.

### RESOLVED: Low confidence: carrying legacy OpenAI state forward
**Context**: R15 reads an old parent's `conversationId` and `promptInstalled` when the session doc has none, so existing anonymous and old-path conversations keep their model memory. The alternative starts them over, which would give a student in mid-conversation a tutor that has forgotten the page prompt's earlier turns, and would re-install the prompt (one extra OpenAI call per conversation).
**Options considered**:
- A) Read the legacy fields as a fallback (as written).
- B) Ignore them and start a new model conversation.

**Decision**: A (resolved without needing a decision). The Jira requires OpenAI to work "exactly as before" through the seam, and every anonymous conversation (the only OpenAI conversations most students have) stores its state on the parent today (`drain.ts:188-213`). A is a read-only fallback in one place, and the conversation's next successful turn moves the state into the session doc, so nothing keeps depending on it.

## Self-Review

Roles: Senior Engineer, Security Engineer, Contract consumer (the REPORT-214 and REPORT-216 engineer), QA Engineer, DevOps Engineer. Each finding was checked against the code before being recorded; findings that did not survive the check are not listed.

### Senior Engineer

#### RESOLVED: the backend dropped `resource_link_id` from the docs it writes
`pickOwnerFields` (`drain.ts:62-69`) copies only `run_key`, or `platform_user_id`, `platform_id` and `context_id`; it is the only source of owner fields for the parent created by the lock (`chat-tutor.ts:54-57`, `drain.ts:378`) and for replies (`drain.ts:184,221`). AP-156 C2 says the backend copies `resource_link_id` onto parent, assistant and delivery docs, and REPORT-214 reads answers by it. R9 now requires it.

### Security Engineer

#### RESOLVED: an owner mismatch let someone else's doc put an error on the owner's panel
R11 stepped a mismatching unit over with `errorCode: "OWNER_MISMATCH"`, and a skipped unit settles the conversation to `error` unless a later unit succeeds (`drain.ts:290-303`). On the old path, where the rules do not tie `{key}` to the caller (the ownership defect), another learner's doc would then show the owner "tutor unavailable". R11 now steps such docs over silently (logged only), and the code is removed from B6.


### Downstream consumer (REPORT-214 and REPORT-216, read from their Jira text)

#### RESOLVED: the recovery hook cannot carry AP-156 C5, which REPORT-214 implements through it
B3 promises REPORT-214 fills in `recover` "by addition", but the hook as planned (`recovery.ts` in the implementation spec) runs outside the conversation lock, returns only a disposition, and nothing drains afterward; B3 also forbids a provider to write the parent, the cursor or a message. AP-156 C5 needs, on a valid control: `retry` resends the reserved request (a turn, so under the lock), `continue` advances the cursor, marks the `delivery` notice `continued` and drains queued work, `new_session` clears the provider session, writes a `new_session` notice and resumes queued work; and while a failure `delivery` exists, newer docs stay queued. The handoff patch REPORT-214 ports does all of this under the lock: its trigger takes the lock for a `recovery` create (`chat-tutor.ts`, patch lines 281-298) and `processAndDrain` begins with `prepareRecovery` (patch lines 387 and 2144-2200), which consumes the control, moves the cursor and clears `delivery` in one transaction, then lets the drain continue. With today's plan REPORT-214 would have to rebuild the trigger path and the seam method rather than add to them.
**Options considered**:
- A) A `recovery` create takes the lock like a `user` doc (with R11's owner check) and runs the drain with the control: before the queue, the drain calls `provider.recover({conversation, control, assistant, owner, parent, session, state})`, which returns `{disposition, state?}`; the drain commits the control's `processedAt` and `disposition` (guarded so it is consumed once) and the state in one batch, then drains the queue as usual. REPORT-214 adds result fields for the cursor, `delivery` and notice writes, and the "queued while a failure `delivery` exists" gate at the start of the drain, by addition. For OpenAI nothing changes: `stale_or_invalid`, then a normal drain of anything pending.
- B) Keep the hook as planned and let REPORT-214 restructure the trigger and the seam method.
- C) Drop `recover` from B3: in this story the trigger marks every `recovery` create `stale_or_invalid` itself (no provider has delivery records), and REPORT-214 adds the whole recovery path.

**Decision**: A (Doug, 2026-12-02). It is the handoff's proven shape, keeps the control's consumption, the cursor and the queue under one lock, and leaves REPORT-214 adding fields rather than changing the seam. R18, B2 and B3 now describe it; AP-156's contract is unchanged.

#### RESOLVED: the seam had no way to answer one ForeverLearning turn per invocation
REPORT-214's Jira answers one ForeverLearning turn per invocation and re-triggers for the next, so each slow turn finishes inside the function timeout, below the stale-lock window; the drain loop allowed up to `MAX_DRAIN_TURNS` units, so REPORT-214 would have had to change the loop. **Decision**: `TutorProvider.maxTurnsPerDrain` and the `chatWakes` hand-off (B2, B3), no change for OpenAI (Doug, 2026-12-03). A Firestore wake doc was chosen over Cloud Tasks (the `taskWorker` pattern), which needs queue IAM and has no emulator path; the rules already deny the collection.

#### RESOLVED: `findPage` was planned to move into the OpenAI provider
REPORT-214's page and task come from the same page walk, and `PAGE_NOT_FOUND` (B6) is a backend code, not OpenAI's. `findPage` is private in `drain.ts:84-93` today; `page-walk.ts` cannot take it (its header limits it to `../types` imports so it stays a verbatim copy of the Activity Player's). The implementation spec now moves it to its own module, `find-page.ts`, shared by every provider.

#### RESOLVED: B3 said a turn's `session` is as read at the start of the drain
The drain step applies each commit to the in-memory session, so a later unit in the same drain sees the earlier unit's `provider` and `assistantId`; REPORT-214's "new provider conversation when the match changes" compares against exactly that. B3 and the `ChatTurn` comment in the implementation spec now say so.

#### RESOLVED: B3 said a recovery control under a held lock needs a race
AP-156 R18 and C5 show the recovery row while `generating` once AP's reply timeout elapses, so a crashed drain (lock stale only after five minutes) leaves a real click unconsumed; the handoff's `acquireLock` behaves the same. B3 now states this and leaves any shorter wait to REPORT-214, which owns the timeouts; the behavior is unchanged.

### Scope guard (the Jira story and AP-156's contract)

#### RESOLVED: conversations per activity or per page replaced by one per offering
Doug's decision of 2026-12-03 (see Background), made with AP-156, which owns C1 and C9: one learner path, `{uid}/offerings/{offeringId}`, with one trigger; `activityId` and `pageId` on every client doc, checked by type in the rules (R2); turns split by activity and page (R8); `scope` replaced by the display settings `view` and `studentCanChooseView` (B5); `activityId` and `pageId` copied onto `assistant` and `delivery` docs, and per-page state keyed by both, since page ids can repeat across a sequence's activities (matched to AP-156's C1, C4 and C9). Everything that existed only for the two scopes is gone (the per-activity and per-page conversation types, their rules blocks and tests, the session doc's per-page `pageId`).

#### RESOLVED: R24's "by construction" ignored a stale seed
The seed expands each sequence into activity keys once (R21), so `matchAssistant` on a sequence URL and `resolveAssistant` on an activity added to that sequence after the seed disagree until the seed runs again. B5 now states the limit and the README step in the implementation spec documents the re-seed; no new behavior.

#### RESOLVED: `authoringHost` on the session doc had no reader
Nothing in this story read it (routing and the OpenAI fetch never consult it), and REPORT-216's Jira fetches from each log doc's own `activityUrl`. **Decision**: removed from B4, B9 and the session write (Doug, 2026-12-02); B4 is additive, so a later story adds it with its reader.

