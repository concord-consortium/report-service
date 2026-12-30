# Send an interactive's settings to the tutor and mark tutor-suggested changes as the system's

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-232
**Repo**: https://github.com/concord-consortium/report-service
**Implementation Spec**: [implementation.md](implementation.md)
**Status**: **In Development**

## Overview

On sessions whose ForeverLearning tutor accepts them, report-service tells the tutor which of the page's interactive settings and actions it may suggest changing, sends every guidance id the page declares, and marks the interactive's log entries for a tutor-suggested change as the system's rather than the student's. It also lets the session's own catalog answer, rather than a hand-kept list of releases, decide whether a student's just-changed answers go with a tutor request. Sessions whose tutor does not accept settings get nothing new.

## Project Owner Overview

ForeverLearning's next Activity Player release (`ap-learn-setting-changes-v1`) lets the tutor propose a change to the model, such as "set the wind speed to 10 mph?" or "place a spark in zone 2?", which the student confirms or declines in Wildfire's own dialog. The tutor can only propose what the page's interactive offers on that turn, so report-service has to tell it, on every turn, what Wildfire offers and what each setting holds now. The same release lets report-service send every guidance id the page declares rather than only those in ForeverLearning's page catalog, and says in each session's catalog answer what the session takes, including the student's just-changed answers. Reading that instead of a list of release names kept in report-service's code means a new ForeverLearning release no longer needs a report-service deploy before the tutor sees an answer the student just changed (the question Maureen E. Zitouni raised on REPORT-231's pull request).

For research, a change the tutor suggested must never count as the student's own work. Wildfire logs its usual events after an applied change, flagged as assisted; report-service now sends those to the tutor and to Attention as the system's, and keeps the record of each suggestion's outcome even when a turn's event list is full. The Activity Player's side (showing the confirmation and writing the outcome record) is AP-163.

## Background

REPORT-216 and REPORT-214 built the parts this extends: an interactive's context and guidance targets in each turn's `interactive_context` (`functions/src/chat/interactive-packet.ts`), the between-turn event buffer (`functions/src/chat/fl/activity-buffer.ts`), Attention signals (`functions/src/chat/fl/attention-signals.ts`) and the directive check against what a turn advertised (`functions/src/chat/directives.ts`).

ForeverLearning's contract for this release arrived on 2026-12-24 (Terry Boyle, `ap-setting-changes-contract-20261223.zip`: a README, both schemas, a catalog answer, two example exchanges and a checker). Terry's correction of 2026-12-27 keeps the contract and both schemas, except that report-service's copy of `ap.context.v1` keeps its own `unsaved_answers` section, which ForeverLearning's file leaves out and `validate.ts` reads its limits from.

What the code does today, and why each piece must change:

- **Both schemas refuse the new shapes.** `validate.ts` checks every outgoing context and every reply against `functions/src/chat/fl/schemas/`. Today's context schema allows only `highlight`, `focus` and `tour` operations and no `settings` or `actions`; today's reply schema has only the two `observe` directive shapes and `additionalProperties: false`, so a reply carrying a `set` or `do` directive fails the turn as `RESPONSE_INVALID` (`reply.ts`). Checked with throwaway code: under the repo's Ajv 6.12.6, both of ForeverLearning's example contexts and replies fail today's schemas and pass the contract's, the contract's schemas compile unchanged (Ajv 6 ignores the `discriminator` keyword, and the `oneOf` still rejects an unknown `kind`), and a `setting_change` event with `initiated_by`, `directive_id`, `command_id`, `authorization_ref` and `outcome` already passes today's context schema.
- **The catalog answer is kept whole.** `client.catalog` returns the whole body and `keptCatalog` stores it as JSON, so a session's `accepts` list survives the Firestore copy; only `ApCatalog`'s type lacks the field.
- **Guidance ids are filtered through the catalog.** `interactiveParts` sends the declared target ids that the catalog page lists, in the catalog's order, at most 16, and the catalog page's operations only when one is sent.
- **A hand-kept list decides unsaved answers.** `unsavedFor` (`fl/provider.ts`) sends `context.unsaved_answers`, and first makes the drain's one Attention upload and waits up to 3 seconds for its receipt, only when the activity record's `contentRelease` (from the session's prepare answer, `session.ts`) is in `FL_ATTENTION_RELEASES` (`fl/constants.ts`). A release missing from the list silently loses the student's just-changed answers until someone adds it and deploys; REPORT-231 adds `ap-learn-round-two-v1` and `ap-learn-setting-changes-v1`, making the list four releases (`ap-learn-attention-v1`, `ap-learn-task-reference-v1`, `ap-learn-round-two-v1` and `ap-learn-setting-changes-v1`). The catalog is read before this decision in `buildBody`, so `accepts` is at hand with no extra call.
- **Every log is the student's.** `eventOfLog` gives every log `actor: "student"` except Hazbot's three feedback events, and `actionSignals` gives `setting_changed` and `sim_run` signals `actor: "user"`, so Wildfire's assisted `WindUpdated` today counts as the student's change.
- **Any event can be folded.** Past 12 events, or past 24,576 bytes, `foldOne` folds the oldest setting change, then the oldest other log, then the oldest; an outcome event would be an "other" log and could be folded away.
- **The interactive's declarations do not reach report-service.** The Activity Player writes an `interactive` map of `interactiveId`, `targets`, `basis` and `contextJson` (`firestore.rules` `chatInteractiveMapOk`: `hasOnly` those four). Wildfire declares its settings and actions through the interactive API's `setAiActions` (`IAiActionDeclaration`: `name`, `label`, `description`, a JSON Schema `parameters`, and, from LARA-237, `kind: "setting" | "command"`), which the Activity Player holds but does not forward.

Wildfire's declarations (WM-74, `docs/setting-actions.md`): each setting is an action named by the setting's id with one parameter, `value`, either an integer range or a list of labels; `placeSpark` takes `zone`, an integer range; `start`, `restart` and `useSetupFromRun` take none. At most 10 settings are declared at a time, fire lines and helitack drops are never declared, and `placeSpark` is left out where the page's rules grade sparks at the top and bottom, so the four agreed actions are exactly what Wildfire declares. Each setting's current value is in Wildfire's context at the top level under the setting's id. An applied change logs the student-control events with `assisted: true` and the request's `changeId` in their payload, then one `AssistedChange` summary with `source: "tutor"` or `"test"`. Wildfire's `log(name, data)` reaches the turn doc through the Activity Player's `chat-log-forwarder.ts` as the log's `action` and `data`, so the flag is `data.assisted`.

## Requirements

### Schemas

- Replace `functions/src/chat/fl/schemas/ap.response.v1.schema.json` with the contract's copy unchanged.
- Replace `functions/src/chat/fl/schemas/ap.context.v1.schema.json` with the contract's copy, keeping today's `unsaved_answers` section exactly as it is.
- After the replacement, every outgoing context is still validated and every reply still checked, as today; a reply carrying a `set` or `do` directive passes the reply check.

### What the session accepts

- The session's `accepts` list is read from its pinned catalog answer. A catalog with no `accepts` accepts nothing new; one whose `accepts` is present but not a list accepts nothing at all, with no fallback; each entry is checked on its own.
- `settings` permits settings and `"set"`; `actions` permits actions and `"do"`; `target_ids` permits the page's own guidance ids; `unsaved_answers` permits the student's unsaved answers (below).

### Unsaved answers

- On a session whose catalog answer has an `accepts` list, a tutor request carries `context.unsaved_answers`, and is preceded by the drain's one Attention upload and its wait, exactly when the list contains `unsaved_answers`, whatever the session's release. A release on `FL_ATTENTION_RELEASES` whose catalog lists `accepts` without `unsaved_answers` gets neither.
- Everything else about the list and the upload (the attention switches, the record's session check, the 3-second wait, the stale re-read, the screening and the limits) stays as it is.
- A session whose catalog answer has no `accepts` list takes them exactly when its release is in `FL_ATTENTION_RELEASES`, as today. The list is frozen at its four releases: every later release answers with `accepts`, so none is added again.

### Settings and actions in the context

- A turn whose interactive declares settings, on a session whose `accepts` lists `settings`, sends them in `interactive_context.capabilities.settings` and adds `"set"` to `capabilities.operations`. Likewise for actions with `actions`, `capabilities.actions` and `"do"`.
- A declaration marked `kind: "setting"` is a setting, one marked `kind: "command"` an action; one with neither is sent as neither.
- Each entry takes the contract's shape: `target_id` the declaration's name, `label`, the optional `description` (ForeverLearning's field for the tutor), and `kind` with its range: `number` with `min`, `max` and `step` (1 for an integer range), `choice` with `values`, `toggle` for a boolean setting, and `none` for an action that takes no value. Wildfire's declarations give no unit, so none is sent.
- At most 12 settings and 8 actions are sent, in the interactive's order; an id is used once across the two lists.
- A setting is sent only when its current value is in the turn's `snapshot` under its `target_id` (the contract requires it, and ForeverLearning's checker refuses a setting without one).
- A declaration that cannot be sent as the contract allows (an unknown parameter shape, a label over 64 characters, a description over 300, a number over 1,000,000 in size or with more than 6 decimal places, more than 16 choice values, a repeated id) is left out of the turn with a warning in the function log. It never fails the turn. A declaration of a list the session does not take is passed over with no warning and claims no id.
- With nothing to send in a list, its key is left out of `capabilities` and its operation is not added: ForeverLearning's checker treats a `settings` key as declared even when empty.
- The interactive's settings and actions do not count toward the 16 guidance ids.
- A setting's or action's id needs no entry in the catalog: the page's declarations are what decide them.

### Guidance ids

- On a session whose `accepts` lists `target_ids`, `capabilities.target_ids` is every guidance id the interactive declares, in its order, at most 16, instead of the catalog-filtered list.
- Those declared ids are client-written, so an id that is empty, over 128 characters or repeated is left out with a warning rather than failing the turn's validation.
- On any other session, guidance ids are filtered through the catalog as today.
- `capabilities.operations` keeps the catalog page's operations, added only when a guidance id is sent, as today; `"set"` and `"do"` are added after them.

### The tutor's change requests

- A reply's `set` or `do` directive is kept only when its operation and its target are among what the turn's own sent body advertised: `"set"` with a `target_id` in that body's `settings`, `"do"` with one in its `actions`, and the body's `interactive_id`. Any other is dropped and logged with its id and reason, as other directives are today.
- A `set` or `do` directive never becomes a `highlights` or `tours` entry, which today's Activity Player would show as a highlight.
- A kept one is written on the reply's assistant doc as an entry of `changeRequests`, `{directiveId, op, interactiveId, targetId, value, label, basis: {stateEpoch, stateCursor}, order}`, the list AP-163 reads, and the key is left out when there are none.

### Events and signals for a suggested change

- A log whose `data` carries `assisted: true`, and an `AssistedChange` log whose `data.source` is `"tutor"`, is sent with `actor: "system"`: in `between_turn_activity.events`, and in any Attention signal built from it. Neither carries `initiated_by`.
- A system `setting_changed` signal waiting for Attention's upload merges only with a later system change of the same setting, never with the student's own, so neither replaces the other.
- An `AssistedChange` whose `source` is anything else (`"test"`, from `window.test.actions`) is the student's, as today.
- The Activity Player's record of a tutor suggestion's outcome becomes one event named `setting_change` (a setting) or `action_result` (an action), with `actor: "system"`, `initiated_by: "tutor"`, its `directive_id`, `command_id`, `authorization_ref` and `outcome`, and `details` exactly `{target_id, requested, from, to}` for a setting and `{target_id, requested}` for an action. A record that does not fit that shape, or breaks the contract's outcome rule (a rejected or failed `setting_change` has `to` equal to `from`), is left out with a warning and never fails the turn, since ForeverLearning refuses a whole request carrying one.
- A `setting_change` or `action_result` event is never folded out of a turn's event list, whether the list is over 12 events, over 24,576 bytes, or making room for an event turn's observation: an event of another kind is folded instead. Only when every event in the list is one of these two does the oldest of them go, since the schema allows no more than 12.

### Rollout

- report-service's schemas and rules ship before any Activity Player build sends declarations or outcome records, and before Wildfire declares on a session that accepts them: the rules refuse an `interactive` map with a field they do not list, which would refuse the whole turn doc, and today's reply schema fails any reply with a change request.

### Sessions that accept none of it

- A turn on a session whose catalog answer has no `accepts` builds exactly the context it builds today, byte for byte (`unsaved_answers` included, decided by `FL_ATTENTION_RELEASES` as today), and a reply with only `highlight`, `focus` and `tour` directives is written exactly as today.
- A turn whose interactive declares no settings or actions sends no `settings`, `actions`, `"set"` or `"do"`; its guidance ids and unsaved answers still follow the session's `accepts`.

### Tests

- Each new test is named for the mutation it catches: deleting or inverting the line it guards turns it red.
- Fixtures come from the contract's example payloads, unchanged, beside the existing ForeverLearning fixtures and listed in `__fixtures__/README.md`; a reply that has to be replayed as a stream is built from an example's `packet` the way `synthetic/tour-reply.sse` was built.
- The examples' contexts and replies pass the new schemas, and today's tests stay green with the new ones.

## Technical Notes

- **Files.** `functions/src/chat/fl/schemas/` (both schemas, and the folder's `README.md` provenance and hashes), `fl/validate.ts`, `fl/catalog.ts` (`ApCatalog.accepts`), `chat/interactive-packet.ts` (`interactiveParts`, `advertisedBy`), `chat/directives.ts` (`mapDirectives`), `fl/reply.ts`, `fl/provider.ts` (`buildBody`, the reply mapping), `fl/activity-buffer.ts` (`eventOfLog`, `foldKindOf`, `foldOne`), `fl/attention-signals.ts` (`actionSignals`), `chat/drain.ts` (the assistant doc's fields), `firestore.rules`, `functions/README.md`.
- **Limits from the schema.** `MAX_ADVERTISED_TARGETS` is read from the context schema today; the 12 settings and 8 actions are read the same way rather than written twice.
- **Size.** The contract's richer example context (nine settings and four actions with Wildfire's descriptions) is 5,258 bytes without `unsaved_answers`, against the 24,576-byte limit; `fitToBytes` folds events, never declarations, so the declarations always fit with room to spare.
- **The snapshot keeps the settings.** Checked with throwaway code against `flattenContext`: a Wildfire context with all ten settings (zone count left to the student), Hazbot's two values and `simulation.state` keeps every setting and both Hazbot values and drops only `simulation.state`, as WM-74's doc predicts (depth first, then alphabetical). With the zone count fixed by the author there are nine settings, and all twelve values fit. So the rule that a setting is sent only with its value in the snapshot leaves nothing out for Wildfire today.
- **ForeverLearning's checker** (`check.mjs`, read, not run) adds rules the schemas do not carry: a setting's value in the snapshot, numbers at most 1,000,000 with 6 decimal places, ids unique across settings and actions, a list key present only with its operation. The requirements above follow it.
- **Staging test.** ForeverLearning's second assignment on `ap-learn-setting-changes-v1` (Terry Boyle, #foreverlearning, 2026-12-27) is for report-service-dev's test students: Doug makes its key and changes `FL_ASSIGNMENT_ID` and `FL_API_KEY` together, code that sends that release's sessions their unsaved answers (REPORT-231's list or this story's `accepts` check) is deployed first, and the test uses a new class or new test students, since a student's saved session belongs to the old assignment. A session keeps the release it started with (`session.ts`).

## Contract differences from the AI instructions

The contract is followed where it differs from the Jira story's AI instructions:

1. **The actions' operation is `"do"`**, with directives of `tier: "act"`; the AI instructions left the name open.
2. **Actions are gated on their own `accepts` entry, `actions`**, not on `settings`.
3. **Actions are limited to 8**; the AI instructions gave limits for guidance ids, settings and snapshot values only.
4. **An action's result is its own event, `action_result`**, with `initiated_by: "tutor"` like `setting_change`, and it is never dropped either. The AI instructions say only `setting_change` carries `initiated_by` and only it is kept when the list is full.
5. **`AssistedChange` is the system's only when its `source` is `"tutor"`**; the AI instructions mark every `AssistedChange` as the system's.
6. **Descriptions travel as each entry's own `description`** (up to 300 characters), not a separate descriptions field.
7. **A setting is sent only with its current value in the snapshot**, and its number limits are the checker's; the AI instructions say only that the values are in the context under the same ids.
8. **The contract's context schema has no `unsaved_answers`**; Terry's correction of 2026-12-27 keeps report-service's own section.

## Out of Scope

- Writing the `setting_change` and `action_result` records, the receipts for a change request, and turning a directive into Wildfire's action request: AP-163.
- The interactive API's fields (`kind`, a request's `label`, a result's `changeId` and `confirmationId`): LARA-237.
- Adding the two current releases to `FL_ATTENTION_RELEASES`: REPORT-231, whose change is in place before any session moves to `ap-learn-setting-changes-v1`. Replacing the list with `accepts` is this story's.
- Which settings and actions Wildfire declares, and leaving out fire lines, helitack drops and the spark where sparks are graded at fixed places: WM-74.
- Checking a directive's `value` against the declared range: ForeverLearning checks it before sending, and Wildfire refuses a value it does not allow as `invalidParameters`.
- ForeverLearning's session-end patch from the same 2026-12-27 message, which Doug holds separately.
- Letting Apply start a tutor turn: ForeverLearning's possible later change; the tutor learns the outcome with its next turn.

## Open Questions

### RESOLVED: How do the interactive's declarations reach report-service?
**Context**: Wildfire declares settings and actions to the Activity Player through `setAiActions`, and report-service reads only the turn doc's `interactive` map, whose fields the rules fix at four. Neither story says which field carries the declarations or which side turns Wildfire's JSON Schema parameters into ForeverLearning's shapes. AP-163 says the Activity Player passes on whatever is declared, with no Wildfire-specific filtering.
**Options considered**:
- A) The Activity Player adds `actionsJson` to the `interactive` map: its declarations as given (`name`, `label`, `description`, `kind`, `parameters`) serialized as JSON, at most 16,384 characters, as `contextJson` is (Firestore refuses nested arrays, which a JSON Schema can hold). report-service converts them into ForeverLearning's shapes, where the rest of the contract lives. The rules gain the optional key.
- B) The same, as a Firestore list of maps `actions`, with the rules capping its length.
- C) The Activity Player converts them and writes ForeverLearning's `settings` and `actions` shapes, and report-service only gates and forwards them.

**Recommendation**: A. It is the pattern `contextJson` already set (the Activity Player's `turn-interactive.ts` serializes for the same reasons: nested arrays and undefined values), it keeps every ForeverLearning shape and limit in report-service beside the schema that checks it, and it leaves the Activity Player generic, as AP-163 asks. Wildfire's full set of declarations is well under 16,384 characters. The map is on `user`, `interactive` and event-turn `log` docs alike, so every turn kind gets the declarations.

**Decision**: A, recommended and not needing Doug's call. AP-163's implementation spec independently plans the same field (`actionsJson`, the declarations as sent, serialized like `contextJson`, only when the interactive declares any), so the two specs agree.

### RESOLVED: How does a kept `set` or `do` directive reach the Activity Player?
**Context**: AP-163 turns the tutor's change request into Wildfire's action request, so report-service has to write it on the reply doc. It cannot go in `highlights`, which today's Activity Player reads as a highlight whatever its `op`. Neither story names the field.
**Options considered**:
- A) A new `changeRequests` list on the assistant doc, `{directiveId, op: "set" | "do", interactiveId, targetId, value, label, basis: {stateEpoch, stateCursor}, order}`, mirroring a highlight's fields plus `value`, left out when empty. Today's Activity Player ignores it.
- B) A single `change` object, since the contract allows at most one change request per reply.
- C) Leave relaying to a later story; this story only lets the reply pass the schema, and drops the directive with a reason.

**Recommendation**: A. A list with `order` matches `highlights` and `tours`, so the Activity Player merges all three by `order` with one rule, and the limit of one stays ForeverLearning's to enforce. C would leave AP-163 with nothing to read.

**Decision**: A, named `changeRequests`, recommended and not needing Doug's call. AP-163's requirements spec proposes the same entry shape under that name, and it keeps the field distinct from Wildfire's result `changes` (`[{field, from, to}]`), which AP-163 also handles.

### RESOLVED: What does the Activity Player's outcome record look like when it reaches report-service?
**Context**: AP-163 writes the outcome of a suggestion; report-service turns logs into events. Today every log becomes an event with `name` its `action`, `actor: "student"` and `details` its flattened payload, which loses the three ids and the outcome the contract requires at the event's top level.
**Options considered**:
- A) A `log` doc with `action` `"setting_change"` or `"action_result"` and `data` holding the event's own fields `{directive_id, command_id, authorization_ref, outcome, details}`; report-service lifts them into the event and adds `actor: "system"` and `initiated_by: "tutor"`. No rules change: a log's `data` may hold any JSON.
- B) A new doc kind of its own, with rules for each field.
- C) The same log as A, with the fields at the doc's top level, which needs new log keys in the rules.

**Recommendation**: A. It travels the existing log path (forwarding, the buffer, acceptance and folding), needs no rules change, and keeps the event's shape in one place: report-service's builder, checked against the contract's examples.

**Decision**: A, recommended and not needing Doug's call. AP-163's specs plan the same log doc, its `data` holding exactly the three ids, `outcome` and `details`, and leave `actor` and `initiated_by` to report-service, which sets them itself, so a log can never claim another actor; `outcomeFields` reads only those five fields.

### RESOLVED: What decides unsaved answers for a session whose catalog answer has no `accepts`?
**Context**: The contract (section 1) says "Catalog answers your server saved before this release don't have the list. For those, keep using your `FL_ATTENTION_RELEASES` list." report-service keeps each session's catalog answer for 30 days (`FL_CATALOG_TTL_MS`, `keptCatalog`), so a session's kept answer can predate the release for up to a month after it ships. The contract also says "A session keeps the release it started on, so only sessions started on this release take any of it", and a session lasts 180 days in live mode, restarted by every tutor request (concord-knowledge `ap-attention`, release `concord-knowledge-20261222-2`). It does not say whether a session on an earlier release (`ap-learn-round-two-v1`, say; a session keeps its release for its life) gets `accepts` when its catalog is first read after the release; if it does not, those sessions have no list for as long as they last. Doug's decision settles sessions with the list and leaves these.
**Options considered**:
- A) Keep `FL_ATTENTION_RELEASES` as the fallback for a catalog with no `accepts`, frozen at the four releases it holds since REPORT-231; no release is added to it again, since every later one answers with `accepts`. Its `ap-learn-setting-changes-v1` entry is then never read (that release's catalog lists `accepts`) and can stay or go; the three earlier ones are what the fallback is for. It can be deleted once no kept catalog answer lacks `accepts`: about 30 days after the release if ForeverLearning adds `accepts` to earlier releases' catalogs, otherwise not while a pre-release session is still in use, which a live session's restarting 180 days may make never.
- B) No `accepts`, no unsaved answers: delete `FL_ATTENTION_RELEASES` now. Every session on an earlier release, production's included, stops getting the student's just-changed answers for as long as it lasts, since a session never changes release.
- C) As A, but read the fallback from a setting rather than code, so it can change without a deploy.

**Recommendation**: A. It is what the contract prescribes, it is right under either reading of the contract above, it changes nothing for today's sessions, and it ends the hand-kept list's growth, which was the point of Maureen's question. B stops unsaved answers at once for every session open today, `ap-learn-round-two-v1`'s live ones included, with no fixed end, since those sessions never move release, and C adds a setting for a list that no longer grows.

**Decision**: A (Doug, 2026-12-29). Whether earlier releases' catalogs gain `accepts` after the release goes to Terry Boyle; the answer changes only how long the fallback lives, not this story's code.

### RESOLVED: Judgment call: a declaration that breaks the contract is left out, not the turn failed
**Context**: Every outgoing context is validated, and an invalid one fails the turn as `CONTEXT_INVALID`; ForeverLearning refuses a whole request that breaks its checker's rules.
**Options considered**:
- A) Leave out each declaration that cannot be sent as the contract allows, with a warning.
- B) Send what was declared and let validation fail the turn.

**Decision**: A. A student's message should not fail because the interactive declared one setting badly; the tutor simply cannot suggest that one.

### RESOLVED: Judgment call: only logs flagged `assisted` are the system's
**Context**: A tutor-started run's `SimulationStarted` is assisted, but its `sim_run` Attention signal is built later, from the run's unflagged `SimulationEnded`.
**Options considered**:
- A) Follow the contract: a log is the system's only when its own `data.assisted` is true (or it is a tutor `AssistedChange`).
- B) Also carry "started by the tutor" in the run memory and mark the whole run's signal as the system's.

**Decision**: A. The contract names the flagged entries only, the run itself is the student's to watch and stop, and B goes past what the Jira story asks.

### RESOLVED: Judgment call: the directive check does not re-check the value
**Context**: The kept-directive check today tests the operation and target against what was advertised; a `set` or `do` also has a `value`.
**Options considered**:
- A) Check operation and target only, as for other directives.
- B) Also check the value against the declared range, step or choices.

**Decision**: A. ForeverLearning checks the value before sending, and Wildfire validates every request again and refuses one it does not allow; a third check would duplicate the contract's arithmetic for no student-visible gain.

## Self-Review

Roles: Senior Engineer, QA Engineer, DevOps Engineer, Education Researcher, Security Engineer, Product Manager.

### Senior Engineer

#### RESOLVED: Declared guidance ids could fail the whole turn
`declaredTargetIds` (`interactive-packet.ts`) keeps any string id, and today only ids the catalog lists get through. Sent directly, an empty id, one over 128 characters (the schema's limit) or a repeat would fail `validateContext` and the turn with `CONTEXT_INVALID`. Fixed in place: such ids are left out with a warning.

#### RESOLVED: "Never folded" had no answer when every event is an outcome record
`foldOne` falls back to the oldest entry when no setting change or other log is left, and the schema caps the list at 12. Fixed in place: the oldest outcome record goes only when nothing else is left.

#### RESOLVED: `accepts` also says whether a session takes `unsaved_answers`
The contract's section 1 makes each `accepts` entry decide what it covers, `unsaved_answers` included. Recommended at stage 8 to leave this for a later story; Doug decided otherwise on 2026-12-29 (from Maureen E. Zitouni's question on REPORT-231's PR #457) and added it to the Jira story. Now the Unsaved answers requirements; a catalog answer without the list falls back to `FL_ATTENTION_RELEASES` (resolved in Open Questions).
---

### DevOps Engineer

#### RESOLVED: Deploy order was unstated
`chatInteractiveMapOk` requires `hasOnly(['interactiveId', 'targets', 'basis', 'contextJson'])`, so an Activity Player build that writes a new field before the rules allow it has every turn doc refused. Fixed in place: a Rollout requirement puts report-service first.

---

### Product Manager (scope)

#### RESOLVED: "Declares nothing" was promised today's context byte for byte
On a session whose `accepts` lists `target_ids` or `unsaved_answers`, `interactiveParts` and `unsavedFor` change the context whether or not the interactive declares anything, so the promise held only for a session with no `accepts`. Fixed in place: the byte-for-byte rule covers that session, and a declaring-nothing turn is promised only no settings, actions, `set` or `do`. Scope otherwise checked against the Jira text: no requirement goes past it or the contract.

---

### Senior Engineer (second pass)

#### RESOLVED: The outcome-log decision misquoted AP-163
AP-163's implementation spec now writes `data` as the event less its name and leaves `actor` and `initiated_by` to report-service. Fixed in place in that decision's text; the behavior is unchanged.
