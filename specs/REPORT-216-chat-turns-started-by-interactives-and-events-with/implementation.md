# Implementation Plan: Chat turns started by interactives and events, with interactive directives

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-216
**Requirements Spec**: [requirements.md](requirements.md)
**Status**: **In Development**

## Implementation Plan

This plan builds on REPORT-213's code (Thu Dec 10) and REPORT-214's code as merged to master (`a1851f0f`, which this branch sits on; cited by path): `provider.ts`, `assistants.ts`, `seed-assistants.ts`, `handle-create.ts`, `openai-provider.ts`, `drain.ts` (`processAndDrain`, `requestWake`, `MAX_DRAIN_TURNS`), `delivery.ts` (`recordPending`, `recordFailure`, `deliveryFence`), `session.ts` (`SessionDoc.resend`), and under `fl/`: `errors.ts` (`DeliveryFailure`, `SessionRefused`, `refusalFailure`), `client.ts` (`FlClient.chat`), `reservation.ts`, `session.ts` (`openClassSession`, which prepares inside `withClassLease`), `lease.ts`, `packet.ts` (`buildContext`), `interval.ts`, `reply.ts` (`toReply`), `receipts.ts`, `staging-map.ts`, `stub.ts` and `constants.ts`. REPORT-214 keeps no log buffer and has no request lookup; this plan adds the buffer (the step "ForeverLearning: the between-turn log buffer") and, for a lost event outcome, the result fetch `GET /v1/requests/{id}` by addition to REPORT-214's client. Attention runs entirely inside the chat drain: AP-157's `answer` docs are drained like logs, the backend reads the answer docs only when a session is prepared, and uploads happen at most once per drain, with no timer, task queue or function of their own (requirements R28a to R35).

**A build-time check on dev.** `requestResult` (R17a) is built to the Learn contract's JSON `Replay` schema. Before the provider uses it, one `GET /v1/requests/{id}` is made on dev for a request already made there (it runs no turn); if its answer does not match the schema, the build stops and reports back before going further. ForeverLearning answered the open questions on 2026-12-15 ([Terry, 2026-12-15](https://concord-consortium.slack.com/archives/C0BBR9FES5A/p1797369144505529?thread_ts=1797358585.377539&cid=C0BBR9FES5A)): folded logs count in `dropped` only when ForeverLearning did not get them as accepted signals (R15a, R16), and an event turn left unsettled is checked again later and its reply released with `stale` (R17c).

**Base:** this branch sits on master at `a1851f0f`, the merge of REPORT-214 (#455), rebased there on 2026-12-15 with Doug's go.

**AP-157 depends on** the first six steps, which are built and tested first: "Rules for interactive turns, the event observation and answer docs", "The interactive context convention", "Directive mapping", "Assistant entries: the upload switches and the `eventTurns` setting", "Seam and drain: interactive units, answer units, error replies and the fetch host" and "ForeverLearning: interactive context, triggers and directives". After them an interactive turn is answered into its interactive on either provider, with highlights and tours, on REPORT-214's class session, and `matchAssistant` returns `uploadInteractiveState`. If the build runs past one day, the later steps are what continues: event turns ("Seam and drain: event turns", the log buffer, "ForeverLearning: event turns, recovery and closed sessions" and "ForeverLearning: later checks of an unsettled event turn"), sessions per activity, the Attention steps and the docs.

### Rules for interactive turns, the event observation and answer docs

**Summary**: R1 to R4, R3a and the B10 rules, the `answer` kind included. Rules ship before functions (REPORT-213 R25), and nothing writes these fields until AP-157, so this step is safe alone.

**Files affected**:
- `firestore.rules`: three check functions, two new kind clauses, two list additions.
- `tests/chat-rules.test.js`: one `describe` block for the new fields.

**Estimated diff size**: ~300 lines (rules ~75, tests ~225)

Rules, beside REPORT-213's per-kind lists:

```
    // An interactive's state basis, echoed back on the tutor's directives (AP-157 mints it).
    function chatBasisOk(b) {
      return b is map
        && b.keys().hasOnly(['stateEpoch', 'stateCursor'])
        && b.keys().hasAll(['stateEpoch', 'stateCursor'])
        && b.stateEpoch is string && b.stateEpoch.size() > 0 && b.stateEpoch.size() <= 128
        && b.stateCursor is string && b.stateCursor.size() > 0 && b.stateCursor.size() <= 20;
    }

    // The interactive a turn came from or is about. contextJson is the interactive's own context,
    // free-form and serialized, which the backend parses and flattens.
    function chatInteractiveMapOk(m) {
      return m is map
        && m.keys().hasOnly(['interactiveId', 'targets', 'basis', 'contextJson'])
        && m.keys().hasAll(['interactiveId', 'targets', 'basis'])
        && m.interactiveId is string && m.interactiveId.size() > 0 && m.interactiveId.size() <= 128
        && m.targets is list && m.targets.size() <= 64
        && chatBasisOk(m.basis)
        && (!('contextJson' in m) || (m.contextJson is string && m.contextJson.size() <= 16384));
    }

    // The host state AP-157 reports on each log of an interactive that has reported a run.
    function chatObservationOk(o) {
      return o is map
        && o.keys().hasOnly(['current', 'completedRun', 'runActive', 'learnerRequestActive',
                             'typing', 'guidanceActive'])
        && o.keys().hasAll(['current', 'completedRun', 'runActive', 'learnerRequestActive',
                            'typing', 'guidanceActive'])
        && o.current is bool && o.completedRun is bool && o.runActive is bool
        && o.learnerRequestActive is bool && o.typing is bool && o.guidanceActive is bool;
    }

    // The page visit's capture completeness, reported with an observation (R3).
    function chatCompletenessOk(c) {
      return c is map
        && c.keys().hasOnly(['collectionActive', 'unknownPeriods', 'dropped'])
        && c.keys().hasAll(['collectionActive', 'unknownPeriods', 'dropped'])
        && c.collectionActive is bool && c.unknownPeriods is bool
        && c.dropped is int && c.dropped >= 0;
    }

    function chatIdOk(v) {
      return v is string && v.size() > 0 && v.size() <= 128;
    }

    function chatInteractiveKeys() {
      return ['kind', 'createdAt', 'activityUrl', 'activityId', 'pageId', 'pageVisitId',
              'sequenceTitle', 'activityTitle', 'activityIndex', 'activityCount',
              'text', 'replyTo', 'targetId', 'interactive'];
    }

    // A saved answer AP-157 forwards for Attention (R28a): the question's embed ref_id and the answer as the
    // student sees it, or cleared with no text.
    function chatAnswerKeys() {
      return ['kind', 'createdAt', 'activityUrl', 'activityId', 'pageId', 'pageVisitId',
              'refId', 'answerText', 'cleared'];
    }
```

`chatUserKeys()` gains `'interactive'` and `chatLogKeys()` gains `'observation'`, `'runId'`, `'completeness'` and `'interactive'`. `chatLearnerKindOk()` changes:

- the `user` clause adds `&& (!('interactive' in d) || chatInteractiveMapOk(d.interactive))`;
- the `log` clause adds `&& (!('observation' in d) || chatObservationOk(d.observation)) && (!('runId' in d) || chatIdOk(d.runId)) && (!('completeness' in d) || chatCompletenessOk(d.completeness)) && (!('interactive' in d) || chatInteractiveMapOk(d.interactive))`;
- the `receipt` clause's status list gains `'dismissed'`, and its `component` limit rises from 64 to 128 to match a directive id (R3a);
- a new clause:

```
        || (d.kind == 'interactive'
               && d.keys().hasOnly(chatLearnerOwnerKeys().concat(chatInteractiveKeys()))
               && d.activityUrl is string
               && (!('text' in d) || d.text is string)
               && d.replyTo in ['interactive', 'chat']
               && chatIdOk(d.targetId)
               && chatInteractiveMapOk(d.interactive))
        || (d.kind == 'answer'
               && d.keys().hasOnly(chatLearnerOwnerKeys().concat(chatAnswerKeys()))
               && d.activityUrl is string
               && chatIdOk(d.refId)
               && d.cleared is bool
               && (d.cleared ? !('answerText' in d)
                             : ('answerText' in d && d.answerText is string && d.answerText.size() <= 16384)))
```

The `answer` clause takes the same owner, `createdAt` and place checks as every learner kind (REPORT-213 B1). The old path's whitelist is unchanged, so an `interactive` or `answer` doc there is denied by its `kind` check.

Tests (`tests/chat-rules.test.js`, a `describe("interactive turns and event observations")` using REPORT-213's `learnerTokenApp` and learner message path): fixtures `interactiveMap(over)` and `observation(over)` built per test. `it.each` tables, each asserting its length first:
- allowed: an `interactive` doc with `text`, one without, one with `text: ""`, each `replyTo`, one with all four orientation fields as AP-157 writes them (`sequenceTitle`, `activityTitle`, `activityIndex`, `activityCount`); a map with and without `contextJson`, and with a 16,384-character one; a `user` doc with and without `interactive`; a `log` doc with and without `observation`, `runId`, `completeness` (`dropped: 0` and `3`) and `interactive`; `targets` of 64 entries; a `receipt` with `status: "dismissed"`; a `receipt` with a 128-character `component`; an `answer` doc with `answerText` and `cleared: false`, one with `cleared: true` and no `answerText`, and one with a 16,384-character `answerText` (fixture `answerDoc(over)`).
- denied: every R4 case (an `interactive` doc missing `interactive`, `replyTo` or `activityUrl`, a bad `replyTo`, a missing, empty or 129-character `targetId`, an extra field; the map with an extra key such as `interactiveUrl`, an empty or 129-character `interactiveId`, a string `targets`, 65 `targets`, a `basis` with an extra or a missing key or a 21-character `stateCursor`, a map or 16,385-character `contextJson`; a `targetId` on a `user` doc; an `observation` with a string flag, a missing flag, or `runId` inside it; an empty `runId`; a `completeness` with a missing key, an extra key, a string flag, `dropped: -1` or `dropped: 1.5`; a receipt with status `"hidden"`, a receipt with a 129-character `component`), an `interactive` doc on the old path with anonymous fields, and R4's `answer` cases (a missing, empty or 129-character `refId`; a 16,385-character or numeric `answerText`; `cleared: "true"`; `cleared: true` with `answerText`; `cleared: false` without it; an extra `answer_text`; no `activityUrl`; an `answer` doc on the old path).

REPORT-213's receipt test that denies `dismissed` moves into the allowed table.

Each denial differs from an allowed fixture by one field. The interactive and observation shapes were run against the emulator before this plan (requirements, Technical Notes); the `answer` clause was not, so its tests are its first run.

---

### The interactive context convention

**Summary**: F1 to F7 as one pure module with its tests (R22's first part). Nothing calls it until the step "ForeverLearning: interactive context, triggers and directives".

**Files affected**:
- `functions/src/chat/interactive-context.ts` (new)
- `functions/src/chat/interactive-context.test.ts` (new)

**Estimated diff size**: ~315 lines (module ~150, tests ~165)

```ts
// interactive-context.ts
// An interactive's free-form AI context turned into ForeverLearning's flat snapshot and feedback items.
// functions/README.md ("Interactive context") states the convention interactives follow.
export const FEEDBACK_ITEMS_KEY = "aiFeedbackItems";
export const MAX_SNAPSHOT_VALUES = 12;
export const MAX_SNAPSHOT_STRING = 64;
export const MAX_SNAPSHOT_PATH = 64;
export const MAX_FEEDBACK_ITEMS = 4;
export const MAX_FEEDBACK_TEXT = 512;
export const DEFAULT_FEEDBACK_SOURCE = "interactive";

export type SnapshotValue = string | number | boolean | null;

export interface FeedbackItem {
  source: string;
  text: string;
  run_id: string | null;
  rule_id: string | null;
}

// The context JSON string an interactive sends; undefined when absent, unparsable or not a JSON object.
export function parseContext(contextJson: unknown): Record<string, unknown> | undefined {
  if (typeof contextJson !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(contextJson);
    return isPlainMap(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export interface Flattened {
  snapshot: Record<string, SnapshotValue>;
  dropped: number;
}

// Cuts by code point, as ForeverLearning's schema counts length, so a surrogate pair is never split.
export function cutText(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) {
    return text;
  }
  return chars.slice(0, max - 1).join("") + "…";
}

function leafValue(value: unknown): SnapshotValue | undefined {
  if (value === null) {
    return null;
  }
  if (typeof value === "string") {
    return value === "" ? null : cutText(value, MAX_SNAPSHOT_STRING);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "boolean") {
    return value;
  }
  return undefined;
}

// JSON objects and Firestore maps arrive as plain objects; anything else (a Date, a Timestamp) does not.
function isPlainMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

interface Leaf {
  path: string[];
  value: SnapshotValue;
}

// Iterative, so a deeply nested context cannot overflow the stack. Each segment after the first adds a ".", so
// a leaf more than MAX_SNAPSHOT_PATH + 1 segments deep is over the path limit: it is counted, not kept.
function collectLeaves(root: Record<string, unknown>, out: Leaf[]): number {
  let tooDeep = 0;
  const stack: Array<{ value: unknown; path: string[] }> = Object.entries(root)
    .filter(([key]) => key !== FEEDBACK_ITEMS_KEY)
    .map(([key, value]) => ({ value, path: [key] }))
    .reverse();
  while (stack.length > 0) {
    const { value, path } = stack.pop()!;
    const children = Array.isArray(value) ? value.map((item, index) => [String(index), item] as const)
      : isPlainMap(value) ? Object.entries(value) : null;
    if (children === null) {
      const leaf = leafValue(value);
      if (leaf !== undefined) {
        if (path.length > MAX_SNAPSHOT_PATH + 1) {
          tooDeep++;
        } else {
          out.push({ path, value: leaf });
        }
      }
      continue;
    }
    for (let i = children.length - 1; i >= 0; i--) {
      const [key, item] = children[i];
      stack.push({ value: item, path: path.length > MAX_SNAPSHOT_PATH + 1 ? path : [...path, key] });
    }
  }
  return tooDeep;
}

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Ranked by depth, path, then segments (two paths can join to one key), so arrival order never matters.
export function flattenContext(context: unknown): Flattened {
  if (!isPlainMap(context)) {
    return { snapshot: {}, dropped: 0 };
  }
  const leaves: Leaf[] = [];
  const tooDeep = collectLeaves(context, leaves);
  const ranked = leaves
    .map(leaf => ({ key: leaf.path.join("."), segments: JSON.stringify(leaf.path), depth: leaf.path.length, value: leaf.value }))
    .filter(leaf => Array.from(leaf.key).length <= MAX_SNAPSHOT_PATH)
    .sort((a, b) => a.depth - b.depth || byCodeUnit(a.key, b.key) || byCodeUnit(a.segments, b.segments));
  // defineProperty and a Set, so a "__proto__" path is an ordinary key rather than a prototype assignment.
  const snapshot: Record<string, SnapshotValue> = {};
  const seen = new Set<string>();
  for (const leaf of ranked) {
    if (seen.size === MAX_SNAPSHOT_VALUES) {
      break;
    }
    if (!seen.has(leaf.key)) {
      seen.add(leaf.key);
      Object.defineProperty(snapshot, leaf.key, { value: leaf.value, enumerable: true, writable: true, configurable: true });
    }
  }
  return { snapshot, dropped: leaves.length - seen.size + tooDeep };
}

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value !== "";

// The reserved key's items, at most MAX_FEEDBACK_ITEMS, in the interactive's order.
export function feedbackItems(context: unknown): FeedbackItem[] {
  const list = isPlainMap(context) ? context[FEEDBACK_ITEMS_KEY] : undefined;
  if (!Array.isArray(list)) {
    return [];
  }
  const items: FeedbackItem[] = [];
  for (const item of list) {
    if (items.length === MAX_FEEDBACK_ITEMS) {
      break;
    }
    if (nonEmptyString(item)) {
      items.push({ source: DEFAULT_FEEDBACK_SOURCE, text: cutText(item, MAX_FEEDBACK_TEXT), run_id: null, rule_id: null });
    }
  }
  return items;
}
```

Tests (`interactive-context.test.ts`, pure), each naming the rule it guards:
- `parseContext`: a JSON object string gives the object; `undefined`, a number, `"not json"`, `"[1]"` and `"null"` give `undefined`.
- `{"__proto__": 1, "a": 2}` parsed gives a snapshot with both keys, `Object.keys` in order `["__proto__", "a"]`, and a prototype of `Object.prototype` (F1; catches a plain assignment, which drops the value).
- `{"a": [[1, 2], [3]]}` parsed gives `a.0.0`, `a.0.1`, `a.1.0` (F1, arrays in arrays, which only the string form can carry).
- WM-72's context `{hazbot: {ruleSetId: "23", categoryId: 1}, aiFeedbackItems: [...]}` gives exactly `{"hazbot.categoryId": 1, "hazbot.ruleSetId": "23"}` (key order asserted with `Object.keys`) and `dropped: 0` (F1, F4).
- A list of maps gives indexed paths (`zones.1.vegetation`) (F1).
- `""` becomes `null`, a 65-character string becomes 63 characters and `…` (64 code points), a string of 70 emoji is cut to 64 code points with no lone surrogate, `NaN` and `Infinity` become `null`, `{}` and `[]` add nothing, a `Date` value is skipped (F1, F2).
- A 65-character path is skipped and counted in `dropped` (F3).
- 13 values one level down plus one top-level value: the top-level one is kept, the two last by path are dropped, `dropped: 2` (F4; catches a sort that ignores depth or keeps insertion order).
- `{a: {b: 1, a: 2}, c: 3}` and `{c: 3, a: {a: 2, b: 1}}` give equal snapshots with equal key order (F5).
- A key `"f.g"` beside `{f: {g: 2}}`: the depth-1 leaf wins (F1's duplicate rule).
- `{"a.b": {c: 1}, a: {"b.c": 2}}` and the same keys in the other order give equal snapshots with the single key `a.b.c` (F5, the segment tie-break).
- A `contextJson` nested 8,000 arrays deep gives `{snapshot: {}, dropped: 1}` and does not throw (F3).
- `feedbackItems`: strings become items with `source: "interactive"` and null ids; a map with `text`, a number, `""` and `null` are skipped; a fifth string is not kept; a 600-character text is cut to 512 and a 162-character one is kept whole; a context whose `aiFeedbackItems` is a string gives `[]`; `flattenContext` never includes `aiFeedbackItems` (F7).

The module and these cases were compiled with the functions' TypeScript (4.9.5, `--strict`) and run as a throwaway before this plan.

---

### Directive mapping

**Summary**: R10 to R13 as one pure module with its tests, and the `Highlight` type widened (C7) so the seam can carry the new fields.

**Files affected**:
- `functions/src/chat/directives.ts` (new)
- `functions/src/chat/directives.test.ts` (new)
- `functions/src/chat/provider.ts`: `Highlight` moves to `directives.ts` (re-exported) with optional fields; REPORT-214's `Reply` gains `tours?` and `errorCode?`.

**Estimated diff size**: ~230 lines (module ~95, types ~15, tests ~120)

```ts
// directives.ts
// ForeverLearning's directives (ap.response.v1), checked against what the turn advertised and written in
// the shapes the Activity Player reads for highlights and for its tour runner.
export interface StateBasis {
  stateEpoch: string;
  stateCursor: string;
}

export interface Highlight {
  label: string;
  op?: string;
  interactiveId?: string;
  targetId?: string;
  directiveId?: string;
  basis?: StateBasis;
  order?: number;                 // the directive's index in ForeverLearning's directives list
}

export interface TourStep {
  interactiveId: string;
  targetId: string;
  text: string;
  advance: "button";
  receiptStepId: string;          // ForeverLearning's step_id, reported back as the receipt's stepId
}

export interface Tour {
  tourId: string;                 // the directive_id, which is also the receipt's component
  basis: StateBasis;
  order: number;                  // the directive's index in ForeverLearning's directives list
  steps: TourStep[];
}

// What the turn's interactive_context offered ForeverLearning.
export interface Advertised {
  interactiveId: string;
  targetIds: string[];
  operations: string[];
}

export type DropReason = "no_context" | "op_not_advertised" | "target_not_advertised";

export interface MappedDirectives {
  highlights: Highlight[];
  tours: Tour[];
  dropped: Array<{ directiveId: string; reason: DropReason }>;
}

interface FlTarget {
  interactive_id: string;
  target_id: string;
}

const basisOf = (b: any): StateBasis => ({ stateEpoch: b.state_epoch, stateCursor: b.state_cursor });

function targetAdvertised(target: FlTarget | undefined, advertised: Advertised): boolean {
  return !!target && target.interactive_id === advertised.interactiveId
    && advertised.targetIds.includes(target.target_id);
}

function dropReason(d: any, advertised: Advertised | null): DropReason | null {
  if (advertised === null) {
    return "no_context";
  }
  if (!advertised.operations.includes(d.op)) {
    return "op_not_advertised";
  }
  const targets: FlTarget[] = d.op === "tour" ? d.steps.map((s: any) => s.target) : [d.target];
  return targets.every(t => targetAdvertised(t, advertised)) ? null : "target_not_advertised";
}

// The reply has already passed the ap.response.v1 schema check, so each directive's fields are present.
export function mapDirectives(directives: any[], advertised: Advertised | null): MappedDirectives {
  const out: MappedDirectives = { highlights: [], tours: [], dropped: [] };
  directives.forEach((d, order) => {
    const reason = dropReason(d, advertised);
    if (reason) {
      out.dropped.push({ directiveId: d.directive_id, reason });
    } else if (d.op === "tour") {
      out.tours.push({
        tourId: d.directive_id,
        basis: basisOf(d.basis),
        order,
        steps: d.steps.map((s: any) => ({
          interactiveId: s.target.interactive_id,
          targetId: s.target.target_id,
          text: s.caption,
          advance: "button",
          receiptStepId: s.step_id,
        })),
      });
    } else {
      out.highlights.push({
        label: d.label,
        op: d.op,
        interactiveId: d.target.interactive_id,
        targetId: d.target.target_id,
        directiveId: d.directive_id,
        basis: basisOf(d.basis),
        order,
      });
    }
  });
  return out;
}
```

`provider.ts`: `export { Highlight, Tour } from "./directives";` replaces the seam's `Highlight` (REPORT-213's `{label}`, which REPORT-214 widens to `{label, op}`; the new type keeps both as they are and adds optional fields); REPORT-214's `Reply` interface gains `tours?: Tour[]` and `errorCode?: string` and keeps its own fields (`needsReservation` and `historyOnly` included), and `TurnResult.reply` stays `Reply | null`. Text passes through unchanged (R13): `label` and `caption` are copied as sent.

Tests (`directives.test.ts`, pure): the `focus` directive from the probes' recorded reply (`fl-api-probes` p2.1, its packet vendored as `functions/src/chat/fixtures/fl-reply-focus.json`, about 1 KB) becomes one highlight with every field; a `highlight` on an undeclared target and on another `interactive_id` are each dropped as `target_not_advertised`, one with `op` not in `operations` as `op_not_advertised`, and any directive with `advertised: null` as `no_context`, each with its id; a two-step tour is kept with `receiptStepId`s in step order and `advance: "button"`; with a dropped directive at index 0, a kept highlight at 1 and a kept tour at 2 carry `order` 1 and 2; a tour with one step on an unadvertised target is dropped whole and none of its steps appear; `advertised: null` keeps nothing. The module and these cases ran as a throwaway against the recorded reply before this plan.

---

### Assistant entries: the upload switches and the `eventTurns` setting

**Summary**: R28 and R14. AP-157 needs this step's `uploadInteractiveState` key in `matchAssistant`'s response. `eventTurns` exists, is validated by the seed, is on for the dev 855, 856, 767 and 768 entries, and stays out of `matchAssistant`'s response; nothing reads it until the step "Seam and drain: event turns". `uploadInteractiveLogs` and `uploadInteractiveState` exist, are validated by the seed and are on for the dev 855, 856, 767 and 768 entries; `uploadInteractiveState` is always in `matchAssistant`'s response and `uploadInteractiveLogs` never is.

**Files affected**:
- `functions/src/chat/assistants.ts`: `AssistantEntry.eventTurns?`, `uploadInteractiveLogs?`, `uploadInteractiveState?` (booleans); `MatchAssistantResponse` gains `uploadInteractiveState` (boolean, required); `assistantSettings` sets it, `false` when absent.
- `functions/src/chat/seed-assistants.ts` and its test: accept the three keys, refuse a non-boolean.
- `functions/chat-assistants.json`: `"eventTurns": true` on `wildfire-855`, `wildfire-856`, `wildfire-767` and `wildfire-768`. The two upload switches are set `true` on those entries by the step "Attention: uploads, receipts and retries", so a build stopped after the first six steps never tells AP-157 to forward answers the backend cannot yet upload.
- `functions/src/chat/assistants.test.ts` and the `matchAssistant` test: the response's keys.

**Estimated diff size**: ~90 lines

The seed's "no other keys" check gains the three keys, each valid when absent or a boolean; `buildAssistantConfig` copies each onto the entry in `assistants` only when present. `assistantSettings` picks fields explicitly, so `eventTurns` and `uploadInteractiveLogs` never reach AP. Tests: a table row per key with the value `"yes"` is refused with its own message; an entry with each key `true` keeps it in the built doc; the real-file test asserts `eventTurns: true` on each of the four dev entries (`wildfire-855`, `wildfire-856`, `wildfire-767`, `wildfire-768`, each named, so an entry left without it fails; the uploads step extends it to the two switches) and that the production list is empty; `assistantSettings` of an entry with `eventTurns: true` equals `assistantSettings` of the same entry without it (`toEqual`, keys and values), for an entry with `pageIds` and one without; `assistantSettings` of an entry without `uploadInteractiveState` has it `false`, of one with it `true` has it `true`, and of one with only `uploadInteractiveLogs: true` has `uploadInteractiveState: false` and no `uploadInteractiveLogs` key.

---

### Seam and drain: interactive units, answer units, error replies and the fetch host

**Summary**: R5, R6, R9a, R17b for `interactive` units, R20, R28b, and the drain part of R22, provider-neutral. After this step an `interactive` doc is answered (OpenAI with text, `TEXT_REQUIRED` without), a failed `replyTo: "interactive"` turn gets an error reply and leaves the conversation `idle`, and an `answer` doc is drained without a provider call. Event turns are the step "Seam and drain: event turns".

**Files affected**:
- `functions/src/chat/provider.ts`: `ChatUnit.kind` gains `"interactive"` and `"answer"`; `TutorProvider.onAnswers?`.
- `functions/src/chat/handle-create.ts`: the create handler acts on `interactive` and `answer` docs.
- `functions/src/chat/drain.ts`: pending kinds, unit extraction, the assistant write, quiet failures, the turn cap, the resend.
- `functions/src/chat/fetch-activity.ts`: `unitActivityUrl`.
- `functions/src/chat/openai-provider.ts`: interactive units; the fetch host.
- `functions/src/chat/drain.test.ts`, `openai-provider.test.ts`: new cases.

**Estimated diff size**: ~320 lines (code ~125, tests ~195)

Types (`provider.ts`):

```ts
export interface ChatUnit {
  kind: "user" | "log" | "interactive" | "answer";
  docs: QueryDocumentSnapshot[];
}
```

`TutorProvider` gains `onAnswers?(turn): Promise<{state, serverDocs?, classWrites?}>`, called for an `answer` unit in place of `processTurn` (absent: the unit only advances the cursor; ForeverLearning implements it in the saved answers step).

`handle-create.ts`: `kind` `interactive` and `answer` run the same body as `user` and `log` (owner check, `acquireLock`, `processAndDrain`). The old path's handler gets the same list, and the rules keep both kinds off that path.

`drain.ts`:
- `isPending` accepts `user`, `log`, `interactive` and `answer`.
- `extractUnit(pending, sameUnit)`: a first doc of kind `user` or `interactive` is a lone unit with its own kind; a first `answer` doc starts a run of adjacent `answer` docs, cut by `sameUnit` and `MAX_COALESCED_LOGS` as a log run is (without this, REPORT-214's loop breaks on the first non-log doc and returns a `log` unit with no docs). The existing pure tests call it unchanged.
- **`answer` units (R28b).** Routed as a log unit is; never passed to `processTurn`, whatever the provider (an OpenAI log-like unit is a billed turn). When the routed provider has `onAnswers`, the drain calls it, and commits its state, server docs and class writes with the cursor in one batch, as a log unit's; otherwise the commit only advances the cursor. `countsTowardCap` is false for it, the `pageIds` check does not apply (it reaches no provider call), and REPORT-214's delivery fence holds it like any doc.
- **Quiet failures (R9a).** A unit is quiet when it is an `interactive` unit whose doc has `replyTo: "interactive"`, on any provider (the step "Seam and drain: event turns" adds event turns). Every error `processTurn` throws on a quiet unit (a `DeliveryFailure`, a `PermanentUnitError`, or a `ChatTurnError` such as `PROVIDER_ERROR`; any other throw is coded `PROVIDER_ERROR` first, as REPORT-213 B3 does) goes to `settleQuietly(ctx, unit, turn, e)` instead of REPORT-214's `recordFailure` or REPORT-213's skip and retry. It writes one batch: the parent's `delivery` deleted (REPORT-214's `markPending` set it to `REQUEST_PENDING`; a no-op when the error came before the request), the reservation doc deleted (so the next unit does not meet another unit's saved request; likewise a no-op when there is none), the cursor advanced to the unit's last doc, and an `assistant` doc `{kind: "assistant", userText: null, errorCode, createdAt: FieldValue.serverTimestamp(), sourceMessageId, activityId, pageId, owner fields}`, with `errorCode` the `DeliveryFailure`'s `code`, else `errorCodeOf(e)`. It never sets the skip's `error` and `skippedCode`, so the conversation settles `idle`, not `error`, for a turn the student did not type. It logs `[chat] quiet failure ${code} on ${unit.kind} ${docId}`, and the drain continues with the next unit, within the turn cap (the quiet unit counts). A quiet unit's errors thrown before `processTurn` (routing, the page check, the learner load: `PAGE_NOT_FOUND`, `ACTIVITY_FETCH_FAILED`, `PAGE_NOT_ENABLED`, `PROVIDER_UNAVAILABLE`) go to `settleQuietly` too. REPORT-214's fence, finding a `REQUEST_PENDING` `delivery` left by a dead drain, reads the doc its `messageId` names and settles quietly when it is a quiet unit, so a crashed Hazbot turn never becomes a recovery row; it does so before the drain runs recovery controls, which a quiet turn never offers; likewise REPORT-214's commit path for a pending turn "answered but not saved" (`drain.ts`, which calls `recordFailure`) settles a quiet unit quietly.
- **Turn cap (R17b, B3).** This step adds `countsTowardCap(unit)` to `drain.ts`, in place of REPORT-214's inline `unit.kind === "user"` in the cap check before the provider call, the skip's `countTurn` and the commit's `countTurn`: true for `unit.kind` `user` or `interactive`, whatever the unit's outcome (answered, skipped or settled quietly). So the drain hands off before the next counted unit, and plain log and `answer` units still run in the invocation they reach. REPORT-214's own hand-off at `MAX_DRAIN_TURNS` and `MAX_DRAIN_SKIPS` counts every provider call already and needs no change.
- **A retried `interactive` turn (R9a).** REPORT-214 routes a retried message back through the provider that sent it only when `unit.kind === "user"` and `session.resend.messageId` is the unit's doc (`drain.ts`, `resendTo`). This step widens that check to `user` and `interactive` units, so a chat-surface interactive turn's retry is resent by the provider that recorded its delivery. Quiet units never reach it: they record no delivery and offer no retry.
- The commit writes the assistant doc when `reply` is not null and `unit.kind` is `user` or `interactive`, in place of REPORT-214's `unit.kind === "user"`, with `tours` when non-empty and `errorCode` when present beside REPORT-213's fields. A `log` unit keeps REPORT-213's dropped reply. `pageIds` treats an `interactive` unit as a `user` unit (`PAGE_NOT_ENABLED`).

`fetch-activity.ts`:

```ts
// The activity URL a unit fetches: its first doc's own activityUrl, whatever its kind. Logs from older
// Activity Player builds carry none; only those fall back to the project's authoring host.
export function unitActivityUrl(doc: { get(field: string): any }, activityId: string, defaultHost?: string): string {
  const activityUrl = doc.get("activityUrl");
  if (typeof activityUrl === "string" && activityUrl !== "") {
    return resolveActivityUrl({ activityUrl, messageActivityId: String(doc.get("activityId") ?? activityId), paramActivityId: activityId });
  }
  return defaultActivityUrl(activityId, defaultHost);
}
```

On an anonymous or old conversation `activityId` is the path's, as today; a log doc without `activityId` compares the path's with itself.

`openai-provider.ts`: `composePageSystemPrompt` fetches `unitActivityUrl(turn.unit.docs[0], turn.activityId, defaultAuthoringHost)` instead of choosing between the user doc's URL and `defaultActivityUrl`, and reads orientation hints from the first doc of a `user` or `interactive` unit (both carry them). In `processTurn`, before any OpenAI call:

```ts
      if (turn.unit.kind === "interactive") {
        const text = String(turn.unit.docs[0].get("text") ?? "").trim();
        if (text === "") {
          return { reply: { userText: null, errorCode: "TEXT_REQUIRED" }, state: turn.state };
        }
      }
```

An `interactive` unit with text then runs exactly as a `user` unit, its trimmed text as the user input, and returns `reply: {userText}`.

`codes.ts`: `TEXT_REQUIRED` joins the code list with a comment that it is written only on an `assistant` doc.

Tests (`drain.test.ts`, emulator, a stub provider registered as `fake` beside the existing OpenAI fake):
- An `interactive` doc between two `user` docs: three replies in order, the middle one's `sourceMessageId` is the interactive doc's id, and the stub saw `unit.kind: "interactive"` with the doc's `text` and `replyTo`.
- On OpenAI, a textless `interactive` doc: an `assistant` doc with `userText: null` and `errorCode: "TEXT_REQUIRED"`, no `conversations.create` or `responses.create` call, and the parent `idle` with no `errorCode`; one with `"  why?  "` gets OpenAI's reply to `"why?"`.
- Turn cap (R17b), with a stub provider whose `maxTurnsPerDrain` is 1: a `user` doc then an `interactive` doc are answered by two invocations (one `chatWakes` doc between them); the number of provider calls per invocation is asserted, so a cap that ignores the `interactive` kind fails.
- Quiet failures with a stub that throws `DeliveryFailure("failed", "DEVELOPER_INVALID_REQUEST")`: on an `interactive` doc with `replyTo: "interactive"` the result is an error `assistant` doc with that code, carrying `kind: "assistant"` and a `createdAt`, no `delivery` on the parent, no reservation doc, no notice, the parent `idle`, and, with the stub's `maxTurnsPerDrain` at 1, a following `user` doc answered by the wake's invocation (one `chatWakes` doc), not held behind the failure; on an `interactive` doc with `replyTo: "chat"`, REPORT-214's recorded `delivery` and notice.
- On an `interactive` doc with `replyTo: "interactive"`, a stub that throws `PermanentUnitError("…", "CONTEXT_INVALID")`, and one that throws `ChatTurnError("PROVIDER_ERROR")`: each gives an error `assistant` doc with that code, the cursor past the doc, and the parent `idle` with no `error` or `errorCode`; with the stub's cap at 1, a following `user` doc is answered by the wake's invocation. The same on the OpenAI provider: a rejection on a `replyTo: "interactive"` doc with text gives an error reply coded `PROVIDER_ERROR` and the parent `idle`.
- Resend (R9a): with the session doc's `resend` naming an `interactive` doc with `replyTo: "chat"` and provider `fake`, and the assistant config now routing the page to OpenAI, the unit goes to the stub provider; the same for a `user` doc still passes (REPORT-214's case).
- `answer` units (R28b): two `answer` docs between two logs make units `[log]`, `[answer, answer]`, `[log]` (a pure `extractUnit` case asserting each unit's kind and doc count, so an empty unit fails); on OpenAI and on the stub, an `answer` doc makes no `processTurn` call and no assistant doc and moves the cursor past it; the stub's `onAnswers` is called once with both docs and its returned state is saved with the cursor; with the stub's `maxTurnsPerDrain` at 1, a `user` doc, an `answer` doc and an `interactive` doc take two invocations, the `answer` unit in the first.
- Fetch host (R20): a learner log-first conversation with the default host set to staging and a log whose `activityUrl` is `https://authoring.concord.org/activities/14384` fetches `https://authoring.concord.org/api/v1/activities/14384.json` (the stub fetch records the URL); an old-path log without `activityUrl` fetches from the default host.

`openai-provider.test.ts` gains the textless and text `interactive` cases against the fake client, and a log unit whose doc carries `activityUrl` on another allowlisted host fetching from that host.

---

### ForeverLearning: interactive context, triggers and directives

**Summary**: R7 to R9 and R10 to R13 (R12a and R12b included) wired into REPORT-214's provider for `user` and `interactive` units, and the ForeverLearning half of R22. Changes REPORT-214's provider by addition and runs on REPORT-214's class session (`fl/session.ts`): nothing here calls `openActivitySession`. A `replyTo: "interactive"` turn that finds the class session closed meets REPORT-214's `DeliveryFailure("closed", "SESSION_CLOSED")`, which the drain settles quietly as R9a's error reply, so the interactive falls back; R9b's move to an open session for the activity comes with sessions per activity, in the step "ForeverLearning: event turns, recovery and closed sessions".

**Files affected**:
- `functions/src/chat/interactive-packet.ts` (new): the packet parts this story owns.
- `functions/src/chat/interactive-packet.test.ts` (new).
- REPORT-214's ForeverLearning provider: calls into `interactive-packet.ts`; applies `mapDirectives`.
- REPORT-214's `fl/catalog.ts`: `ApCatalogPage` widened by addition (below), and its test.
- REPORT-214's `fl/packet.ts`: `turnPlace` lifted out of `buildContext`; `ContextInput` gains optional `place`, `trigger`, `interactiveContext` and `feedbackContext`, defaulting to REPORT-214's R15 and R17 values (`{kind: "learner_text", origin: "chat"}`, `null`, `[]`), so its own callers and tests are unchanged.
- REPORT-214's packet tests and stub: new cases and fixtures.
- REPORT-214's `fl/reply.ts` and `fl/receipts.ts` (R12b): `ResponsePacket.delivery` gains `interactive_id?: string | null` and the reply record gains `deliveryInteractiveId` (the packet's `delivery.interactive_id`, required by `ap.response.v1` as a string or null); `bindingOf` returns `{interactive_id: record.deliveryInteractiveId ?? null, basis: null}` for `component === "message"`, so a record without the field binds `null` as before. Tests in `fl/reply.test.ts` and `fl/receipts.emulator.test.ts`.

**Estimated diff size**: ~290 lines (module ~100, catalog, packet, reply, relay and provider ~60, tests ~130)

What this step uses from REPORT-214: `buildContext`, whose `ContextInput` this step widens as above (REPORT-214 builds R15's fixed trigger and R17's `null` and `[]` itself, and its `doc` is any unit doc, an `interactive` doc included, since each carries `activityUrl` and `pageVisitId`); the catalog page `catalogPlace` returns for the turn's page (`target_ids`, `operations`), which this step lifts out of `buildContext` as `turnPlace` (the staging IDs and `catalogPlace`, returning a `TurnPlace`): the provider calls it once and passes it in as `ContextInput.place`, so `interactiveParts` and the packet see the same page; `toReply`'s schema-validated `ap.response.v1` packet, which `ReplyParts` gains as `packet` (today it returns only the reply, record and accepted interval), and reply record; the advertised targets are read back from the sent body's `interactive_context` (`advertisedBy`) on every send, so a resend of a saved request, which skips `buildBody`, is checked against what its own body offered; `FlClient.chat`; and `DeliveryFailure` and the states `fl/errors.ts` maps codes to.

`fl/catalog.ts`: `ApCatalogPage` declares only `page_id` and `task_ids`, though the session catalog lists `model_urls`, `target_ids` and `operations` on every page (lists of strings; `operations` from `highlight`, `focus` and `tour`; both empty on a page with no interactive, as REPORT-214's `__fixtures__/probes/catalog.json` shows). This step adds, by addition:

```ts
export interface ApCatalogPage {
  page_id: string;
  task_ids: string[];
  target_ids?: string[];    // the page's advertised guidance targets (R8)
  operations?: string[];    // the directive ops the page allows (R8)
}
```

Optional, so REPORT-214's code and fixtures that build pages without them still compile; `interactiveParts` reads a non-list as empty. Test (`catalog.test.ts`): `catalogPlace` on `__fixtures__/probes/catalog.json` for activity 14384, page 164319 returns a page whose `target_ids` are the eight Wildfire ids in the catalog's order (`restart-button` first) and whose `operations` are `["highlight", "focus", "tour"]`, and page 164310 of activity 14383 returns both empty.

```ts
// interactive-packet.ts
// The parts of a ForeverLearning context packet an interactive's turn adds: its interactive_context and
// feedback_context, the targets it advertised, and the trigger a typed or interactive turn sends.
import { Page } from "./types";
import { getVisibleEmbeddables, getVisibleSections } from "./page-walk";
import { flattenContext, feedbackItems, parseContext, FeedbackItem } from "./interactive-context";
import { Advertised } from "./directives";
import { ApCatalogPage } from "./fl/catalog";

export const MAX_ADVERTISED_TARGETS = 16;
export const MAX_MODEL_URL = 1024;

export interface InteractiveParts {
  interactiveContext: Record<string, unknown> | null;
  feedbackContext: FeedbackItem[];
  dropped: number;                 // leaves the snapshot left out, for the operational log
  contextUnreadable: boolean;      // contextJson present but not a JSON object, for the operational log
}

// The embed's URL as authored: an MwInteractive's url, a ManagedInteractive's library base_url.
export function embedUrl(page: Page, refId: string): string | null {
  for (const section of getVisibleSections(page)) {
    for (const e of getVisibleEmbeddables(section) as any[]) {
      if (e.ref_id === refId) {
        const url = e.type === "ManagedInteractive" ? e.library_interactive?.data?.base_url : e.url;
        return typeof url === "string" && url !== "" && url.length <= MAX_MODEL_URL ? url : null;
      }
    }
  }
  return null;
}

// The ids of the interactive's declared targets. targets is client-written and the rules check only that it is
// a list, so each entry's shape is checked here.
function declaredTargetIds(targets: unknown): Set<string> {
  const ids = new Set<string>();
  for (const t of Array.isArray(targets) ? targets : []) {
    if (t && typeof t === "object" && typeof t.id === "string") {
      ids.add(t.id);
    }
  }
  return ids;
}

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

// What an interactive_context offered ForeverLearning, read back from a sent body so a reply is checked
// against what its own body advertised, a resent one included.
export function advertisedBy(interactiveContext: any): Advertised | null {
  if (!interactiveContext) {
    return null;
  }
  return {
    interactiveId: interactiveContext.interactive_id,
    targetIds: stringList(interactiveContext.capabilities?.target_ids),
    operations: stringList(interactiveContext.capabilities?.operations),
  };
}

// The interactive_context and feedback_context from a doc's interactive map (rules-checked) and the
// catalog's entry for the page.
export function interactiveParts(map: any, page: Page, catalogPage: ApCatalogPage | null): InteractiveParts {
  const none: InteractiveParts = { interactiveContext: null, feedbackContext: [], dropped: 0, contextUnreadable: false };
  if (!map) {
    return none;
  }
  const modelUrl = embedUrl(page, map.interactiveId);
  if (!modelUrl) {
    return none;
  }
  const declared = declaredTargetIds(map.targets);
  const targetIds = stringList(catalogPage?.target_ids).filter(t => declared.has(t)).slice(0, MAX_ADVERTISED_TARGETS);
  const operations = targetIds.length > 0 ? stringList(catalogPage?.operations) : [];
  const context = parseContext(map.contextJson);
  const { snapshot, dropped } = flattenContext(context);
  return {
    interactiveContext: {
      interactive_id: map.interactiveId,
      model_url: modelUrl,
      basis: { state_epoch: map.basis.stateEpoch, state_cursor: map.basis.stateCursor },
      snapshot,
      capabilities: { target_ids: targetIds, operations },
    },
    feedbackContext: feedbackItems(context),
    dropped,
    contextUnreadable: "contextJson" in map && context === undefined,
  };
}

// The trigger and prompt for a user or interactive unit. An interactive-origin trigger always names its
// target, which ForeverLearning requires but does not need to find in the catalog.
export function turnTrigger(kind: "user" | "interactive", doc: any) {
  const text = String(doc.text ?? "").trim();
  if (kind === "user") {
    return { prompt: text, trigger: { kind: "learner_text", origin: "chat" } };
  }
  return {
    prompt: text,
    trigger: {
      kind: text ? "learner_text" : "learner_help",
      origin: "interactive",
      target: { interactive_id: doc.interactive.interactiveId, target_id: doc.targetId },
    },
  };
}
```

Provider changes (REPORT-214's ForeverLearning provider):
- `user` and `interactive` units, with `doc = turn.unit.docs[0].data()` (both functions take plain data, not a snapshot): `interactiveParts(doc.interactive, page, catalogPage)`, `turnTrigger(turn.unit.kind, doc)`; the packet carries `interactive_context` (or `null`) and `feedback_context`; operational logs (no source asks for them): `dropped > 0` logs `[chat] snapshot dropped ${dropped} values for ${interactive_id} in ${parentPath}`, and `contextUnreadable` logs `[chat] unreadable contextJson for ${interactive_id} in ${parentPath}`.
- Outcomes: on a `user` or `interactive` unit a `disposition: "no_reply"` keeps REPORT-214's `userText: null` reply, which carries no `needsReservation` (`fl/reply.ts`) and, since silence carries no directives, no `highlights` or `tours` (R12a). A reply returns `mapDirectives(packet.directives, advertisedBy(sent body's interactive_context))`'s `highlights` and `tours` in place of `toReply`'s label-only highlights (REPORT-214's reply record keeps every directive for its relay, unchanged), and logs `[chat] dropped directive ${directiveId} (${reason}) in ${parentPath}` for each dropped one.

Tests:
- `interactive-packet.test.ts` (pure): `embedUrl` on activity 14384's page 164319 (from REPORT-214's `fl/__fixtures__/activity-14384.json`, the production activity JSON its packet tests already use) returns the catalog's `model_url` for `106719-MwInteractive` and `null` for an unknown `ref_id` and a hidden embed; a ManagedInteractive returns its library `base_url`; `interactiveParts` with the catalog page read from `__fixtures__/probes/catalog.json` advertises only declared ids the catalog lists in the catalog's order, one with `visible: false` included, skips a `targets` entry that is a string or has a numeric `id`, gives `operations` `[]` when none are advertised and when the catalog page has no `target_ids`, `interactiveContext: null` for an unknown `ref_id`, an empty snapshot with `contextUnreadable: true` for `contextJson: "{"`, and an empty snapshot with `contextUnreadable: false` with no `contextJson`; `turnTrigger` gives `learner_text`/`chat` with no target, `learner_text`/`interactive` with text, `learner_help` with whitespace only and with `text: ""`, and on every interactive trigger `target` `{interactive_id, target_id}` from the doc, including `hazbot-help-button`, which no catalog lists.
- Schema (ajv, REPORT-214's vendored `ap.context.v1`): packets for a typed turn with an `interactive` map, a textless Help turn and a turn whose `targetId` is advertised all validate.
- Stub ForeverLearning (REPORT-214's): an interactive turn's reply with a `focus` on an advertised target and a tour is written with R11's and R12's fields; a `no_reply` to an `interactive` doc with `replyTo: "interactive"` and to one with `replyTo: "chat"` each writes an `assistant` doc with `userText: null` whose data has no `needsReservation`, `highlights` or `tours` key (R12a); a `message` receipt on a typed turn's reply (the stub's packet with `delivery.interactive_id: null`) is relayed with `binding.interactive_id: null`, and one on a `replyTo: "interactive"` turn's reply (the stub's packet with `delivery.interactive_id` the interactive's `ref_id`) with that id, `basis: null` and the receipt's `page_visit_id` in both (R12b); a reply record with no `deliveryInteractiveId` relays `null`; a refused `replyTo: "interactive"` turn gets an error reply with the refusal's code and no `delivery`, and with the class session marked closed, a `replyTo: "interactive"` turn gets an error reply coded `SESSION_CLOSED` and no `delivery` or notice, while a `user` turn there gets REPORT-214's `closed` `delivery`.

---

### Seam and drain: event turns

**Summary**: R15's unit boundary, R17b and R17's write and failure rules for event turns, R18, and the drain part of R19, provider-neutral, added to the step "Seam and drain: interactive units, answer units, error replies and the fetch host". After this step a provider that declares event turns gets them; ForeverLearning declares them in the step "ForeverLearning: event turns, recovery and closed sessions".

**Files affected**:
- `functions/src/chat/provider.ts`: `ChatTurn.event`; `TutorProvider.eventTurns?`.
- `functions/src/chat/drain.ts`: routing before extraction, `endsAfter`, `event`, `eventRuns`, event turns in the quiet settle, the turn cap and the assistant write.
- REPORT-213's `functions/src/chat/codes.ts` (`ChatTurnError`) and `permanent-error.ts` (`PermanentUnitError`), and REPORT-214's `functions/src/chat/fl/errors.ts` (`DeliveryFailure`): each class gains an optional property `turnState?: Record<string, unknown>`, the provider state a quiet settle saves (R17); `codes.ts` gains `turnStateOf(e)`, which returns it when it is an object.
- `functions/src/chat/drain.test.ts`: new cases.

**Estimated diff size**: ~200 lines (code ~80, tests ~120)

Types (`provider.ts`):

```ts
export interface EventObservation {
  current: boolean;
  completedRun: boolean;
  runActive: boolean;
  learnerRequestActive: boolean;
  typing: boolean;
  guidanceActive: boolean;
}

// An event turn: the unit's last log is the first completed log of its run (R15).
export interface EventTrigger {
  docId: string;
  opportunityId: string;          // `opportunity-${docId}`, stable across resends (R16)
  interactiveId: string;          // the log's interactive_id, the key in the session doc's eventRuns
  runId: string;
  observation: EventObservation;
  occurredAt: Date;               // the log doc's createdAt
}
```

`ChatTurn` gains `event: EventTrigger | null`; `TutorProvider` gains `readonly eventTurns?: boolean` (absent: the provider never gets an event, OpenAI's case).

`drain.ts`:
- `extractUnit` gains a third parameter, `endsAfter = () => false`: a log run also ends after a doc for which `endsAfter(doc)` is true. The existing pure tests call it unchanged.
- After REPORT-213's owner-check walk and before extracting, the drain routes `pending[0]` as REPORT-213 does (`activityHost` of its `activityUrl`, `resolveAssistant`), and passes `endsAfter` (`startsEvent`, below) only when `assistant?.eventTurns === true` and the routed provider has `eventTurns`, so an OpenAI conversation's log runs are cut exactly as today. A log run never crosses an activity or page (REPORT-213), so every doc in it routes to the same entry.
- `startsEvent(doc, eventRuns)` is true when `doc.get("observation")?.completedRun === true`, `doc.get("runId")` is a non-empty string, `doc.get("interactive_id")` is a non-empty string (the rules leave its type open, and an empty key makes the `eventRuns` write throw, so such a log would wedge the queue), and `eventRuns[interactive_id] !== runId`, where `eventRuns` is the in-memory session doc's (REPORT-213 B4) `eventRuns ?? {}`. The drain passes `endsAfter = doc => startsEvent(doc, session.eventRuns ?? {})`.
- `event` for the turn: when the unit is `log`, the entry and provider allow events as above, and the last doc satisfies `startsEvent`, it is `{docId, opportunityId: "opportunity-" + docId, interactiveId, runId, observation, occurredAt: createdAtDate(doc.get("createdAt"))}`; otherwise `null`. The rules let `createdAt` be a timestamp, an int or a float (REPORT-213's `chatCreatedAtOk`), and the admin SDK returns a number as a plain number with no `toDate`, so `createdAtDate` takes a `Timestamp`'s `toDate()`, a finite number as epoch milliseconds (`Date.now()`'s unit), and anything else as the drain's clock.
- When `turn.event` is set, the commit's session write merges `{eventRuns: {[interactiveId]: runId}}` (a nested object with `merge: true`, so an id holding `.` is one key, not a field path), whatever the reply, and the in-memory session takes it, so the next unit of the same drain sees it. A unit that throws before its commit records nothing, and its retry is the same event.
- **Quiet failures (R17).** An event turn is a quiet unit too, on any provider. `settleQuietly` writes, for it, no `assistant` doc, and adds to its batch `eventRuns` and the provider's state from `turnStateOf(e)` when the error carries one (`addSessionWrite`, as a commit writes it; the step "ForeverLearning: event turns, recovery and closed sessions" sets it on every event-turn failure so the unit's logs stay buffered, R17). REPORT-214's fence settles quietly when the doc a `REQUEST_PENDING` `delivery` names is a log doc (only an event turn sends a request for a log unit), so a crashed event turn never becomes a recovery row. An event turn's pending delivery commits its buffer state (the unit's logs, `nextCursor` past the observation) as the session write `recordPending` already makes, so a drain that dies keeps the logs; and when the fence or the "answered but not saved" path settles an event turn, it records R17c's check from the reservation first: with the `request_id` when one is known (the delivery's, else the reservation's), else in its resend form, (the step "ForeverLearning: later checks of an unsettled event turn").
- **Turn cap (R17b).** `countsTowardCap(unit, event)` is also true for a `log` unit whose `event` is set, whatever its outcome.
- The commit writes the assistant doc also for a `log` unit when `turn.event !== null` and `reply` is not null. A `log` unit without an event keeps REPORT-213's dropped reply.

Tests (`drain.test.ts`, emulator, the stub provider):
- Event boundary, entry with `eventTurns: true` and a stub with `eventTurns: true`: logs A, B (completed observation, `runId` `r1`), C make two units, `[A, B]` with `event.docId` B and `[C]` with `event: null`; the stub's reply to `[A, B]` is written with `sourceMessageId` B and B's `activityId` and `pageId`; a reply of `null` writes nothing and the parent ends `idle`.
- The same docs with `eventTurns` absent, then `false`: one unit `[A, B, C]`, `event: null`, and a stub reply is dropped (no assistant doc).
- A stub without `eventTurns` on an entry with `eventTurns: true`: one unit, `event: null`.
- An observation with `completedRun: false`, and a completed one with no `runId`: no cut, `event: null`.
- Sticky flag (R15): logs B1, B2, B3 completed with `runId` `r1` on interactive `i1`, then B4 completed with `r2`: the stub sees exactly two event turns, ending at B1 and B4; the session doc's `eventRuns` is `{i1: "r2"}`; a later drain over a completed `r2` log of `i1` sends no event, and one of `i2` with `r1` does. The count of event turns is asserted, so a drain that starts one per log fails.
- Turn cap (R17b), with the stub's `maxTurnsPerDrain` at 1: a `user` doc, two plain logs, then a completed-run log: the `user` turn runs in the first invocation, and the logs with the event turn (one unit) in the wake's; the number of provider calls per invocation is asserted, so a cap that ignores event turns fails. With two plain logs on another page between the `user` doc and the completed-run log, those logs run in the first invocation.
- `pageIds: [1]` with `eventTurns: true`: a completed log on page 2 advances the cursor with no provider call and no event (R15).
- Quiet failures on an event turn: a stub that throws `DeliveryFailure("failed", "DEVELOPER_INVALID_REQUEST")` gives no doc at all and `eventRuns` set, and with a `turnState` on the failure the session doc's `providerState` for the stub equal to it; one that throws `PermanentUnitError("…", "CONTEXT_INVALID")`, and one that throws `ChatTurnError("PROVIDER_ERROR")`: no assistant doc, the cursor past the log, `eventRuns` set, and the parent `idle` with no `error` or `errorCode`; with a `turnState` set on each error, the session doc's `providerState` for the stub equals it, so a settle that saves state only from a `DeliveryFailure` fails.
- A completed log whose `interactive_id` is absent, and one whose `interactive_id` is a number: no cut, `event: null`, and the drain settles `idle` (an empty `eventRuns` key would make the commit throw, checked against the emulator).
- OpenAI on an old-path conversation with an observation log: one silent log turn, no assistant doc (today's behavior, R18).
- An event log whose `createdAt` is an int (`1796408533668`): the stub sees `occurredAt` equal to `new Date(1796408533668)`; `createdAtDate` alone is also tested on a `Timestamp`, an int, a float and a string.

---

### ForeverLearning: one session per activity

**Summary**: R23 to R27, and the session R9b moves to. REPORT-214's class session becomes one record per activity in the same class doc; the first doc of an activity prepares its session, a doc from another activity records a close for the previous one, the drain sends waiting closes at its end, and the turn's request goes out in its activity's session. It comes before the buffer step and the step "ForeverLearning: event turns, recovery and closed sessions", which use the activity's record and `openActivitySession`; the interactive-turn steps before it run on REPORT-214's class session. No upload yet: the first upload is a hook that the Attention steps fill, and the uploads step puts the idle upload before the closes.

**Files affected**:
- `functions/src/chat/fl/session.ts`: replaced by per-activity functions (below), `sendCloses` among them; `SESSION_SETUP` unchanged.
- `functions/src/chat/provider.ts`: the hooks `switchActivity`, `beforeTurn` and `atIdle`; `functions/src/chat/session.ts`: `activityCurrent`.
- `functions/src/chat/fl/reservation.ts`: the tutor-request mark in `reserve` and `renewKey`; `functions/src/chat/fl/errors.ts`: `RequestInProgress` and `atDoor`; `functions/src/chat/fl/emulator-harness.ts`: `recordOf`.
- `functions/src/chat/fl/lease.ts` and its test: `withClassLease` gains a `field` parameter (the lease's field name under `providerState.foreverlearning`, `"lease"` for every existing caller), so the uploads step can take `uploadLease` with the same code.
- `functions/src/chat/fl/client.ts` and its test: `FlRequestError` gains `flCode` (the error body's `code`; `code` is already `ChatTurnError`'s), since R26 tells `429 DEVELOPER_PREPARATION_LIMIT` and `403 DEVELOPER_OPERATION_REFUSED` apart by it and REPORT-214's `request` keeps only the status; `end(userId, sessionId, operationId)` and `discard(userId, sessionId, operationId)`, `POST /v1/sessions/{id}/end` and `/discard` with `{operation_id}`, the Activity Player key and the common headers, no `Idempotency-Key`; each returns `"completed"`, `"pending"`, `"refused"` (a 403) or `"in_progress"` (a `409 REQUEST_IN_PROGRESS`), and throws `FlRequestError` for no answer, a 5xx, any other refusal or an answer with no `status`. A chat answered `409` with an in-progress code throws `RequestInProgress` before REPORT-214's table, and a `DeliveryFailure` from a refusal before any stream began carries `atDoor`, so the provider can tell a refusal at the door from one in the stream. `prepare` returns the answer's `content_release` and `expires_at` beside `session_id` and `status`.
- `functions/src/chat/fl/provider.ts`: every call takes the turn's activity's session; the 409 resend (R26); the closed check per activity.
- `functions/src/chat/fl/activity-switch.ts` (new): what the drain calls for each learner doc on a ForeverLearning conversation.
- `functions/src/chat/drain.ts`: one call per handled learner doc, and the end-of-drain hook (below).
- `functions/src/chat/fl/constants.ts`: `FL_IN_PROGRESS_RETRY_MS`, `FL_PREPARE_RETRY_MS` and `FL_ATTENTION_RETENTION_DAYS_DEFAULT`.
- `functions/src/chat/fl/stub.ts`: `/v1/sessions/{id}/end` and `/discard`, each answer scriptable (`completed`, `pending`, `403`, a 5xx) and every request recorded.
- Tests: `fl/session.emulator.test.ts` (rewritten), `fl/activity-switch.emulator.test.ts` (new), `fl/client.test.ts`, `fl/provider.emulator.test.ts`, `fl/recovery.emulator.test.ts`, `fl/lease.emulator.test.ts`, `drain.test.ts` (the hooks).

**Diff size as built**: about 1,700 lines added, most of them tests.

The class doc's `providerState.foreverlearning` (R23), and `current` in the conversation's state:

```ts
export interface ActivitySession {
  sessionId?: string;
  prepareKey?: string;          // saved before prepare, deleted on a refusal (REPORT-214's rule)
  closed?: boolean;
  contentRelease?: string;      // from prepare; R35 sends unsaved_answers only for FL_ATTENTION_RELEASES
  expiresAt?: string;           // from prepare, when present
  preparedAt?: number;
  firstUploadAt?: number;       // R27's clock: the first upload receipt's time, reset at R27's re-read
  firstUploadQueued?: boolean;  // R30: the first upload's signals are queued
  acceptedLogs?: string[];      // R16: log ids whose signals a receipt accepted, newest 300
  screened?: Record<string, string>; // R34: questionId to a hash of a text a receipt named screened
  restoredAt?: number;          // the restore read's server read time, ms (R32)
  tutorRequests?: string[];     // R25: the keys of saved requests that still count, added before the call
  uploaded?: Record<string, string>; // questionId to a hash of the text a receipt last covered (R32)
}
export interface PendingClose {
  recordKey: string;            // `<resource_link_id>:<activityId>`
  kind: "end" | "discard";
  operationId: string;          // saved before the call, sent again unchanged
  recordedAt: number;           // closes are sent oldest first
}
export interface ClassFlState {
  lease?: Lease;                          // REPORT-214's, unchanged
  uploadLease?: Lease;                    // the uploads step's
  activities?: Record<string, ActivitySession>;
  closes?: Record<string, PendingClose>;  // by session id, so a replaced session keeps its close
  attention?: AttentionState;             // the Attention steps
}
```

`current` (the activity this conversation last saw) lives on the conversation's session doc as a server-written field, `activityCurrent`, outside `providerState`, since REPORT-214's `providerStateFor` (`session.ts`) gives a provider an empty state when the conversation's assistant entry changes, and a lost `current` would leave a session never closed; so two offerings of one class each keep their own (R23). A record's key in `activities` is `<resource_link_id>:<activityId>` (the conversation's offering and the doc's activity), so an activity reached through two offerings of a class (on its own and in a sequence, or in two sequences) has one session per offering (R23).

Functions (all transactions on the class doc, every ForeverLearning call under REPORT-214's `withClassLease`):
- `openActivitySession(classRef, client, userId, recordKey, budget)` (`recordKey` is `<resource_link_id>:<activityId>`, from `recordKeyOf(owner, activityId)`): REPORT-214's `openClassSession` with the record at `activities.<resource_link_id>:<activityId>`. A record is open when it has a `sessionId`, is not `closed`, has no entry in `closes`, is not unused past `expiresAt`, and, unless its activity is `current`, is not past R27's limit (`isStale(record, now, retentionDays)`: `now - (firstUploadAt ?? preparedAt) > 0.9 * retentionDays * 86_400_000`); a stale `current` record stays open and gets R27's re-upload. A new session's `firstUpload` hook runs after the record is written (the Attention steps).
- `markActivitySessionClosed(classRef, recordKey, sessionId)`.
- `updateTutorMarks` adds the request's `Idempotency-Key` to `tutorRequests` in the same transaction REPORT-214 uses to save `{parent}/server/request`, so no request is ever sent before its mark. `unmarkTutorRequest` removes it when the request ends in a suppressed receipt, or was never accepted: `retryable` or `failed` at the door, `DEVELOPER_OPERATION_REFUSED` in whichever state REPORT-214's status check gives it (`closed`, `blocked`, or `unknown` when the check gets no answer; nothing is stored for a request refused at the door, [Terry, 2026-12-15](https://concord-consortium.slack.com/archives/C0BBR9FES5A/p1797357804782699?thread_ts=1797356234.302859&cid=C0BBR9FES5A)), or REPORT-214's `SESSION_BUSY` delivery as `retryable` (the chat's lease was never had, so nothing was sent). Any other `unknown` or `blocked`, `SESSION_BUSY` as `unknown` (a same-key resend whose first send may have landed) and any accepted answer keep it (R25).
- The mark is written inside REPORT-214's `reserve` transaction (`fl/reservation.ts`), which this step widens to the class doc, and `renewKey` replaces the old key with the new one in its own transaction, so a renewed request never leaves its old key counting.
- Preparing follows R26: a `429 DEVELOPER_PREPARATION_LIMIT`, or a `403 DEVELOPER_OPERATION_REFUSED` while another unused record exists, discards the oldest unused record (by `preparedAt`; one whose discard is waiting counts, and its saved `operationId` is reused) and prepares once more after `completed`. Both calls are made under the lease `openActivitySession` already holds (no second `withClassLease`), and, for a turn, only when what remains of its lease deadline covers two more `FL_REQUEST_TIMEOUT_MS` calls (a preparation for a log or answer, whose lease covers all four calls, has no such check); otherwise the turn ends as a failed preparation and the next doc tries again; a limit refusal, like any refusal, deletes `prepareKey`, so the next preparation sends a new key; an answer with `status: "closed"` deletes `prepareKey` and prepares again with a new one; anything else throws `ChatTurnError("PROVIDER_ERROR")`, REPORT-214's failed preparation.

`activitySwitch(turnContext)` (`activity-switch.ts`), called by the drain once for every learner `user`, `interactive`, `log` and `answer` doc it handles on a conversation whose routed entry names ForeverLearning or whose session doc has an `activityCurrent` (so moving to an OpenAI entry still closes the last ForeverLearning session), before the unit's provider call and outside the turn's budget for logs and answers:
1. In one transaction over the class doc and the conversation's session doc, reading the record's openness against the `current` from before this doc (so a return to an activity past R27's limit replaces its session rather than keeping it as current): when the doc is not an `answer` doc, its `activityId` differs from the conversation's `current`, and `current` has a record with a session, add `closes.<sessionId>` for it (`end` when `tutorRequests` is not empty, else `discard`, with a new UUID `operationId`) and set `current`. An `answer` doc never sets or moves `current` (R24, R25).
2. (Built with the saved answers step, which brings `restoreRead`.) When the doc's activity is `current`, its record is past R27's limit and the doc is on another page than the last one seen, R27's re-read runs in place (the saved answers step's `restoreRead`, queued as `restored`, with `firstUploadAt` reset to now in the same transaction); a tutor request does the same before its pre-request upload.
3. When the doc's activity has no open record, `openActivitySession` prepares one now for a `log` doc, and for an `answer` doc whose activity is `current` (no student waits on either), waiting for the lease no longer than one `FL_REQUEST_TIMEOUT_MS`; a preparation that fails is not tried again for that record by a log or answer for `FL_PREPARE_RETRY_MS` (30 seconds), so a queue of logs cannot hold the drain past its function timeout; an `answer` doc for another activity prepares nothing (R24). A `user` or `interactive` doc's turn opens it in the provider as REPORT-214 does today, inside the turn's budget, which already counts one preparation.

`sendCloses(classRef, turn)` sends each entry in `closes` under the class lease (`withClassLease(classRef, "lease", …)`), oldest first, and is called:
- on a drain with no turn, at its end;
- on a drain with a turn, after the turn's commit; or before the turn only when the time left from the turn doc's `createdAt` to `AP_REPLY_TIMEOUT_MS` covers `FL_TURN_BUDGET_MS` plus one `FL_REQUEST_TIMEOUT_MS` per close, so a close never makes a student's reply late (R25).

The drain reaches the switch through an optional hook, `switchActivity({conversation, owner, doc, learnerId, routed})`, called on the routed provider when it has one, else on ForeverLearning while the session doc has an `activityCurrent`, for each doc of a unit after routing and before the call, and also for a doc the drain steps over or fails for its page or its provider (a page outside `pageIds`, no provider), and for an `answer` unit the routed provider has no `onAnswers` for, so a move to such a page still moves `current`; `routed` is false unless the doc is routed to the provider called, and a switch that is not routed records the move and its close but prepares nothing, so a log in an activity ForeverLearning does not serve never prepares a session there; the drain then re-reads the session doc, since the switch also drops from the conversation's `sessions` the entry of each session it records a close for (so a later turn in that activity opens a new session rather than meeting `SESSION_CLOSED`), and the turn's state must start from that. It reaches the closes through two more optional hooks, `beforeTurn(turn)` and `atIdle({conversation, owner, turnPending})`, the second called after the drain's last unit, before it releases its lock, before each hand-off to a wake with `turnPending: true`, when ForeverLearning sends no closes (the wake's turn comes first), and when the drain ends on a recorded delivery or stops at the delivery fence, so a held conversation's closes still go; `beforeTurn` gives `sendCloses` a lease deadline of only the slack its time check measured, so a wait for the lease cannot make the reply late; ForeverLearning implements both with `sendCloses` (the uploads step puts the idle upload first in `atIdle`).

`completed` and `refused` delete the `closes` entry, and the record at its `recordKey` only when it still names that session; `pending`, no answer, a 5xx or a `409 REQUEST_IN_PROGRESS` keep it, with the same `operationId`, for the next drain. A close whose session still has waiting signals, in the queue or the saved batch, is skipped until they are uploaded (the uploads step adds that check). Whether a close is an end or a discard is decided from `tutorRequests` when it is sent, under the lease, not when it is recorded. A `409 REQUEST_IN_PROGRESS` answer is a fourth result of `end` and `discard`, `"in_progress"`, and keeps the close. Whatever the upload switches, closes are sent, since R37 keeps sessions per activity with uploads off. A record that is not open when its activity becomes `current` again (past R27's limit) gets its close recorded by the switch, and `openActivitySession` records one for any other replaced session that still needs it (not closed, not already closing, not an unused one past `expiresAt`). Until the configuration step, `retentionDays` is a provider option defaulting to `FL_ATTENTION_RETENTION_DAYS_DEFAULT` (30).

The provider (`fl/provider.ts`): `state.sessionId` becomes `state.sessions[recordKey]`; the closed check compares it with the class doc's record for the turn's activity; REPORT-214's `recover` answers `new_session` by dropping the held message's activity's entry from `state.sessions` (it drops `sessionId` today), so the turn's next send opens that activity's session instead of meeting the closed one again. A chat answered `409` with `DEVELOPER_REQUEST_IN_PROGRESS` or `REQUEST_IN_PROGRESS` waits `FL_IN_PROGRESS_RETRY_MS` (1,000), or, when the class doc's `eventChecks` holds a check for the turn's session in its `/recover` form, makes that check in place of the wait (a resend-form check is left for a later drain) (the step "ForeverLearning: later checks of an unsettled event turn"), and sends the same body under the same key once, with the chat timeout cut to what remains of `FL_TURN_BUDGET_MS`, so the turn still ends inside the Activity Player's 75-second wait; a second `409`, or no time left, is REPORT-214's unconfirmed outcome. The class doc's old class-level `sessionId`, `closed` and `prepareKey` (written on dev by REPORT-214's deploy) are never read; a session prepared under them lapses by itself.

Tests:
- `session.emulator.test.ts`: two activities in one class get two sessions, and the stub records two prepares with different keys; two drains of one conversation preparing one activity at once end with one session (REPORT-214's case, per record), and one activity reached through two offerings of a class (a sequence offering and a single-activity one) gets two sessions, and a move on in one never closes the other's; a refused prepare deletes the key and the next uses a new one; `429 DEVELOPER_PREPARATION_LIMIT` with an unused record discards it, then prepares; with no unused record it fails the turn with `PROVIDER_ERROR`; an answer with `status: "closed"` prepares again under a new key; an unused record past `expiresAt` is not reused; `isStale` at 27 days minus a second is false and plus a second is true for `retentionDays` 30, counting from `firstUploadAt`, or `preparedAt` without one.
- `activity-switch.emulator.test.ts`: a log in activity A prepares A's session and sets the conversation's `current`; a log in B adds A's close as `discard` when A had no tutor request and as `end` when a tutor request was marked, sends it at the drain's end with both upload switches off, and prepares B; a reload (a second log in A while A is `current`) prepares nothing; with A `current` and past R27's limit, a log on another page of A re-reads A's saved answers in place (a new `restoredAt`, every one queued as `restored`, `firstUploadAt` reset), prepares nothing, and the next page change does not re-read again; logs in A, B, then A again in one drain prepare a new session for A, and the drain's end closes both the first A session and B's while the new A record stays; an end answered `pending` keeps the close and the next drain sends the same `operationId`; `refused` drops it; a session marked by a request whose outcome is unknown is ended, never discarded, and one whose only request was suppressed is discarded; a `current` record past R27's limit is kept and a new doc there prepares nothing; two conversations of one class, one in A and one in B, each keep their own `current` and record no close; an `answer` doc for B while `current` is A records no close and prepares nothing, and B's next restore read uploads its answer; on a conversation with no `current` an `answer` doc prepares nothing and sets no `current`; with a `user` doc pending behind B's first log, the close is sent after the turn's commit (the stub records the chat before the end), and before it when the turn doc's `createdAt` leaves enough of the 75 seconds.
- `provider.emulator.test.ts`: a typed turn in activity B goes out with B's `session_id` while A's record stays; the stub answering `409 REQUEST_IN_PROGRESS` once gets the same `Idempotency-Key` and body again and the reply is written; two `409`s give REPORT-214's unconfirmed `delivery`; after a `closed` `delivery`, the `new_session` control makes the held turn go out on a newly prepared session for its activity.

---

### ForeverLearning: the between-turn log buffer

**Summary**: R15a. REPORT-214 sends every turn an empty interval; after this step a ForeverLearning conversation keeps its forwarded logs as events and every turn sends them, with `unknown_periods: true`. The step "ForeverLearning: event turns, recovery and closed sessions" (below) adds the observation and the log's own completeness.

**Files affected**:
- `functions/src/chat/fl/activity-buffer.ts` (new) and `activity-buffer.test.ts`: the buffer, replacing REPORT-214's `fl/interval.ts` and its test, which are deleted (their one caller is the provider).
- `functions/src/chat/fl/provider.ts`: log units buffered; turns built from the buffer; a reply's accepted interval applied to it.
- `functions/src/chat/fl/packet.ts` and `fl/reply.ts`: `betweenTurnActivity` and `AcceptedActivity` from the new module.
- `functions/src/chat/fl/validate.ts`: `contextBytes`, the one measure `validateContext` and `fitToBytes` share.
- `functions/src/chat/fl/stub.ts`: a recorded reply accepts the interval its request sent, as ForeverLearning does.
- `functions/src/chat/interactive-context.ts` (the convention step): `flattenContext` reused for `details`.
- Tests: `fl/provider.emulator.test.ts`, `fl/recovery.emulator.test.ts`, `fl/packet.test.ts`, `interactive-packet.test.ts`.
**Diff size as built**: about 600 lines added, most of them tests.
**Estimated diff size**: ~300 lines (code ~110, tests ~190)

```ts
// fl/activity-buffer.ts
export const ADAPTER_VERSION = "report-service-fl-1";   // moved from interval.ts, unchanged
export const MAX_EVENTS = 12;                           // ap.context.v1's maxItems

export interface Flags { collection_active: boolean; unknown_periods: boolean; dropped: number }
// R15a's default for every turn without an observation.
export const NO_OBSERVATION: Flags = { collection_active: true, unknown_periods: true, dropped: 0 };

export interface BufferedEvent {
  event_id: string; observation_cursor: string; name: string; actor: "student" | "system";
  occurred_at: string; run_id: string | null; details: Record<string, string | number | boolean | null>;
}

// R15a's folding order: setting changes first, then other logs, a run's own event last.
export type FoldKind = "setting" | "other" | "run";
export const SETTING_ACTIONS = ["WindUpdated", "ZoneUpdated", "ZonesCountChanged"];  // R31's setting_changed rows
export const RUN_ACTIONS = ["SimulationEnded"];                                     // R31's sim_run row

export interface ActivityBuffer {
  sessionId?: string;        // the activity session the events were collected in
  captureEpoch: string;
  acceptedRevision: number;  // the last revision ForeverLearning accepted for this epoch
  nextCursor: number;        // the revision the next event takes
  coalesced: number;
  entries: { event: BufferedEvent; fold: FoldKind }[];  // oldest first, at most MAX_EVENTS
  folded: { logId: string; run: boolean; revision: number }[];  // folds an accepted interval has not covered (R16)
  foldOverflow: number;                                  // folds past MAX_FOLDED, counted in coalesced; an event turn also counts them in dropped
}

export function newBuffer(sessionId?: string): ActivityBuffer;
// The buffer when it belongs to sessionId or to no session yet; else a new epoch for it.
export function forSession(buffer: ActivityBuffer, sessionId: string): ActivityBuffer;
// One event per log doc, in order; beyond MAX_EVENTS, foldOne's choice folded into coalesced.
export function addLogs(buffer: ActivityBuffer, docs: { id: string; data: DocumentData }[]): ActivityBuffer;
export function betweenTurnActivity(buffer: ActivityBuffer, flags: Flags = NO_OBSERVATION);
// The entry R15a folds next: the oldest setting change, else the oldest other log, else the oldest.
export function foldOne(entries: { fold: FoldKind }[]): number;
// Drops the events and folds at or below an accepted to_revision of this epoch; anything else changes nothing.
export function acceptInterval(buffer: ActivityBuffer, accepted: AcceptedActivity | null | undefined): ActivityBuffer;
export const MAX_FOLDED = 200;
export const FEEDBACK_ACTIONS: string[];
// The state's buffer; a saved REPORT-214 interval keeps its epoch and revision.
export function bufferOf(state: { buffer?: ActivityBuffer; interval?: unknown }): ActivityBuffer;
// The buffer a resent body's interval belongs to.
export function sentBuffer(buffer: ActivityBuffer, sessionId: unknown, between: unknown): ActivityBuffer;
export function fitToBytes<C extends object>(buffer: ActivityBuffer, build: (buffer: ActivityBuffer) => C): { context: C; buffer: ActivityBuffer };
```

- An event from a log doc: `event_id` the doc id (`h-` and the first 40 hex digits of its SHA-256 when over 128 characters, R16), `observation_cursor` `String(nextCursor)`, `name` `action` cut to 80 code points (`InteractiveLog` when not a non-empty string), `actor` `"system"` when the log's `action` is in `FEEDBACK_ACTIONS` (`HazbotFeedbackShown`, `HazbotTourCompleted`, `HazbotTourDismissed`, exported from this module; the signals step's `feedback_shown` row imports it, so the two cannot drift) and `"student"` otherwise, `occurred_at` `createdAtDate(createdAt).toISOString()` (the helper from the step "Seam and drain: event turns"), `run_id` `runId` when a non-empty string of at most 128 characters, else `null`, and `details` `flattenContext({value, data})`'s snapshot, so F1 to F5 bound it to 12 scalars of at most 64 characters (a log with neither gives `{}`).
- An entry's `fold` is `"run"` when the log's `observation.completedRun` is true or its `action` is in `RUN_ACTIONS`, else `"setting"` when its `action` is in `SETTING_ACTIONS`, else `"other"`; the signals step imports both lists, so the folding and R31's table cannot drift. Each fold removes `foldOne`'s entry, adds one to `coalesced` and appends `{logId: event_id, run: fold === "run", revision}` to `folded`, which keeps at most `MAX_FOLDED` (200) and counts the rest in `foldOverflow`; `acceptInterval` drops the folds at or below the accepted revision, sets `coalesced` to the folds still unaccepted, and clears `foldOverflow` only when the accepted revision reaches the newest overflow fold (`foldOverflowTo`), since the overflow folds are newer than every named one.
- `fitToBytes(buffer, build)`: rebuilds the context through `build`, folding one event by `foldOne`, until `contextBytes` is within 24,576 bytes, and returns the context with the buffer it was built from; the provider calls it in `buildBody`. `contextBytes` leaves `unsaved_answers` out: the list has its own 16,384 bytes, which do not count toward the context's (§8).
- `betweenTurnActivity`: `capture_epoch`, `from_revision` `String(acceptedRevision)`, `to_revision` the last revision taken (`nextCursor - 1`), so an event folded away, even the newest, lies inside the interval and is counted in `coalesced`, and an accepted interval covers every buffered event, `events` (the entries' events), REPORT-214's `provenance` (`observed`), and `completeness` `{...flags, coalesced}`.
- The conversation's state (`session.providerState.foreverlearning`) holds `buffer` in place of REPORT-214's `interval`. `bufferOf` turns a saved `interval` into `{captureEpoch, acceptedRevision, nextCursor: acceptedRevision + 1, coalesced: 0, entries: [], folded: []}`, so a conversation REPORT-214 already started keeps its epoch. `sentState` keeps reading the trace from the saved body as REPORT-214 does, and the buffer from the state, unless the body's `capture_epoch` differs from it (a first turn that failed never saved its state): `sentBuffer` then rebuilds the interval from the body, `acceptedRevision` its `from_revision` and `nextCursor` one past its `to_revision`, so the reply's accepted interval applies to the epoch the body was sent with; events the conversation buffered for the same session since then follow it, renumbered after its `to_revision`. A fold made by `fitToBytes` is not saved: it lies inside the sent interval, so the reply's acceptance covers it.
- Log units: REPORT-214's early `return {reply: null, state: turn.state}` becomes `{reply: null, state: {...state, buffer: addLogs(forSession(state.buffer, sessionId), docs)}}`, where `sessionId` is the class doc's record for the unit's activity (the sessions step prepares it for a log doc; with none yet, the buffer keeps its session). Log units make no ForeverLearning call.
- Turns: `buildBody` passes `between: betweenTurnActivity(forSession(state.buffer, openSession))`; the result's state takes `acceptInterval(buffer, accepted)` in place of REPORT-214's interval. The reservation saves the body, so a resend sends the events it was built with.
- The buffer lives in the session doc beside REPORT-214's state; 12 events of at most 12 short details each stay far below Firestore's 1 MiB.

Tests:
- `activity-buffer.test.ts` (pure): three logs give three events with cursors 1, 2, 3 after accepted 0, `from_revision` `"0"`, `to_revision` `"3"`; a fourteenth log leaves 12 events and `coalesced` 2; 12 logs with two setting changes among the newest, then two more logs, fold those two setting changes and keep the older logs; a `SimulationEnded` log and a completed-run log are kept while any other log can be folded, and are folded oldest first when nothing else is left, with `folded` naming each fold and its `run` flag; `acceptInterval` at a revision keeps the folds above it; a completed-run log whose `action` is `WindUpdated` folds as a run event; a context of 12 events each with 12 64-character multibyte details is cut to fit 24,576 bytes by `fitToBytes` and passes the real `validateContext`; a context whose 20 unsaved answers take it over that size folds no event; `acceptInterval` at `"2"` keeps only event 3, one with another epoch or a non-numeric revision changes nothing; `forSession` keeps a buffer of the same session and starts a new epoch (accepted 0, no events) for another; a log with `action` of 90 characters gets an 80-character `name`, one without `action` `InteractiveLog`; `details` of a nested `data` equal `flattenContext`'s snapshot; `runId: ""` gives `run_id: null`; a saved REPORT-214 `interval` at revision 5 gives `acceptedRevision` 5 and `nextCursor` 6; every built `between_turn_activity` validates against the vendored `ap.context.v1` (the packet test).
- Stub ForeverLearning: three plain logs, then a typed message: the stub's body carries the three events with `unknown_periods: true` and `coalesced: 0`; after the stub's reply accepts `to_revision` `"3"`, the next typed message carries no events and `from_revision` `"3"`; a refused typed turn keeps the events for the retry's body (the saved one); a log in a second activity, then a typed message there, sends a new `capture_epoch` with only that log.

---

### ForeverLearning: event turns, recovery and closed sessions

**Summary**: R9b, R16, R17, R17a and the ForeverLearning half of R19, added to the step "ForeverLearning: interactive context, triggers and directives". It comes after "ForeverLearning: one session per activity" (R9b and the closed check use `openActivitySession` and the activity's record) and "ForeverLearning: the between-turn log buffer" (the observation extends the buffer's interval).

**Files affected**:
- `functions/src/chat/interactive-packet.ts` and its test: the event parts (below).
- REPORT-214's ForeverLearning provider: `eventTurns: true`; event turns; R9b on quiet units; `/recover` on event turns; the opportunity receipt.
- REPORT-214's `fl/client.ts` (`recover`; `requestResult`, `GET /v1/requests/{id}`, read as JSON; `chat` reads `X-Request-Id`; an optional timeout on `chat` and `requestResult`).
- REPORT-214's `fl/stub.ts` (answers `{recover: <state>}`, `{stored: true}` for the stored reply of the request asked for, and `{body}` for an inline JSON body): `/recover` scriptable per state (`committed`, `recoverable`, `in_progress`, `retired`, `failed`, `suppressed`) and `GET /v1/requests/{id}` serving a `CommittedReplay` or `PendingReplay` body, every request recorded; `POST /v1/chat` answers carry `X-Request-Id`, and a same-key resend can be scripted to answer `409 REQUEST_IN_PROGRESS`, `409 REQUEST_FAILED` or `422 IDEMPOTENCY_KEY_REUSED`.
- REPORT-214's `fl/constants.ts` and `constants.test.ts`: `FL_EVENT_TURN_DEADLINE_MS`.
- REPORT-214's `fl/schemas/`: `ap.opportunity-receipt.v1.schema.json`, copied byte for byte from the package's `contracts/ap/schemas/` with its sha256 added to that folder's `README.md`; `fl/validate.ts` gains `validateOpportunityReceipt`.
- REPORT-214's packet tests and stub: new cases and fixtures.

**Estimated diff size**: ~330 lines (module ~50, client, schema, stub and provider ~100, tests ~180)

What this step uses: from REPORT-214, `buildContext` as the step "ForeverLearning: interactive context, triggers and directives" widened it (its `doc` may be a log), `FlClient.chat`, `toReply` and `DeliveryFailure`; from this plan, `interactiveParts`, `openActivitySession` and the activity's record (the sessions step), and `betweenTurnActivity(buffer, flags)` (the buffer step), whose `to_revision` the observation extends. Telling a suppressed `ap.opportunity_receipt.v1` from a reply on a `system_event` turn is this step's, since REPORT-214 sends no event turns.

```ts
// interactive-packet.ts, added
import { EventTrigger } from "./provider";
import { NO_OBSERVATION } from "./fl/activity-buffer";

// R16: the log's completeness as betweenTurnActivity's flags, or R15a's default without one.
export function completenessFlags(doc: any) {
  const c = doc.completeness;
  return c ? { collection_active: c.collectionActive, unknown_periods: c.unknownPeriods, dropped: c.dropped } : NO_OBSERVATION;
}

// R16: the event trigger and the observation event that ends between_turn_activity.
export function eventTrigger(event: EventTrigger) {
  return {
    kind: "system_event", origin: "activity_player", opportunity_id: event.opportunityId, reason: "run_completed",
  };
}

export function opportunityObservedEvent(event: EventTrigger, cursor: string) {
  const o = event.observation;
  return {
    event_id: event.opportunityId,
    observation_cursor: cursor,
    name: "APOpportunityObserved",
    actor: "system",
    occurred_at: event.occurredAt.toISOString(),
    run_id: event.runId,
    details: {
      current: o.current,
      completed_run: o.completedRun,
      run_active: o.runActive,
      learner_request_active: o.learnerRequestActive,
      typing: o.typing,
      guidance_active: o.guidanceActive,
    },
  };
}
```

Provider changes (REPORT-214's ForeverLearning provider):
- `eventTurns: true`.
- `log` units with `turn.event`, with `doc` the last log's data: the packet's `prompt` is `""`, its trigger `eventTrigger(turn.event)`, and `interactive_context`, `feedback_context` and `advertised` from `interactiveParts(doc.interactive, page, catalogPage)` (`null`, `[]` and `null` without a map); `between_turn_activity` is `betweenTurnActivity(withLogs, completenessFlags(doc))` (`withLogs` the buffer after `addLogs` of the unit), then `opportunityObservedEvent(turn.event, next)` appended as the last event, where `next` is `withLogs.nextCursor`, the revision after the unit's last log, and `to_revision` set to `next`. When that object already holds `MAX_EVENTS` (12) events, one more is folded by `foldOne` (into `coalesced`, and named in `folded`) before the append, since the schema allows at most 12 and `addLogs`' folding ran before the observation existed. The flags carry AP-157's values, except that `dropped` gains `unreceived(folded, acceptedLogs)`: each folded run's own event, each other folded log whose id is not in the activity's record's `acceptedLogs` (the uploads step), and `foldOverflow`, read after R35's pre-turn upload so a receipt that just came in counts ([Terry, 2026-12-15](https://concord-consortium.slack.com/archives/C0BBR9FES5A/p1797369144505529?thread_ts=1797358585.377539&cid=C0BBR9FES5A)). Tests: an event turn after 14 logs (13 buffered setting changes and the triggering log) whose folded ids are all in `acceptedLogs` sends AP-157's `dropped: 0` and `coalesced` 3; the same with one folded id missing from `acceptedLogs` sends `dropped: 1`; one whose folds include a `SimulationEnded` log sends `dropped: 1` although its id is in `acceptedLogs`; with AP-157's `dropped: 2` and nothing folded it sends 2. The observation is never added to the buffer kept for later turns, but that buffer's `nextCursor` becomes `next + 1` whatever the outcome, so the next log's cursor is above an accepted `to_revision` of `next` (ForeverLearning requires cursors strictly above `from_revision`). The state for that buffer (`withLogs` with the new `nextCursor`, before any interval is accepted) is attached as `turnState` to every error an event turn throws: the event branch runs in one `try` after `addLogs`, and its `catch` sets `turnState` on a `DeliveryFailure`, `PermanentUnitError` or `ChatTurnError` (anything else is first coded `ChatTurnError("PROVIDER_ERROR")`, as `asProviderError` does) and rethrows it. So an activity fetch, session, catalog or packet failure keeps the unit's logs for the next turn as a refused request does (R17).
- **A closed session on a quiet unit (R9b).** In REPORT-214's closed-session check (`fl/provider.ts`), which the sessions step runs against the turn's activity's record, when the unit is quiet (an event turn, or an `interactive` unit with `replyTo: "interactive"`) and the class doc's record for the turn's activity names another session or is marked closed, the provider does not throw `DeliveryFailure("closed", "SESSION_CLOSED")` (which until this step the drain settles as R9a's error reply): it drops the activity's session from the state and takes `sessionId = await openActivitySession(...)` (the step "ForeverLearning: one session per activity"), which uses the activity's open session or prepares one with its first upload, as the turn after REPORT-214's `new_session` control does; it writes no notice and continues the turn. When the turn's own request is refused at the door (the HTTP answer, not a stream `error` event, which may follow an accepted request) and the status check answers `closed`, a quiet unit marks the activity's record closed, opens a new session for the activity (with its first upload) and sends the turn once more as a new request (a new `client_request_id` and `Idempotency-Key`), for an interactive unit only within what remains of `FL_TURN_BUDGET_MS` and for an event turn within what remains of `FL_EVENT_TURN_DEADLINE_MS` (its chat timeout cut to that, as R17a's fetch and resend are); when that resend fails or there is no time left, the failure it throws carries as `turnState` the state the settle would save (for an event turn, the buffer above) without that activity's session, so the conversation's next turn there takes a new one. `user` units and `replyTo: "chat"` units keep REPORT-214's closed check and refusal handling. The drain's quiet settle saves the `turnState` a failed quiet unit carries, an `interactive` unit's as an event turn's, so a failed R9b move leaves the conversation without that activity's session. A quiet unit never meets a saved request of its own (its settle deletes it), so REPORT-214's same-key resend after a close is never in its way; R9b's resend deletes the unit's reservation and reserves the new body under a new key in one transaction.
- **The 409 after a missed end (R26)** is caught by `DeliveryFailure.code` (`REQUEST_IN_PROGRESS`, mapped `unknown`; `DEVELOPER_REQUEST_IN_PROGRESS`, mapped `retryable`) before any other handling, in the step "ForeverLearning: one session per activity".
- `/recover` (R17a): `FlClient` gains `recover(userId, sessionId, requestId)`, `POST /v1/activity-player/sessions/{id}/recover` with `{request_id}`, the common headers and no `Idempotency-Key`, returning `{status}` (a string; anything else is a refusal) and, for `suppressed`, the opportunity receipt validated by `validateOpportunityReceipt`. The guide shows no capture of the other states' bodies, so the stub's answers are the guide's state names and the first staging run checks the shape. The `/recover` call and a `recoverable` resend take the class lease with REPORT-214's `oneMoreTry` (one try past the turn's lease deadline, as its status check does), since a chat that failed late has used the turn's lease window. On an event turn, a `DeliveryFailure` with state `unknown` and a `requestId` (the failure's, else the reservation's, as REPORT-214's provider fills it) is caught once. That includes a `DEVELOPER_OPERATION_REFUSED` whose status check got no answer, which REPORT-214 maps to `unknown`: ForeverLearning stored nothing for it, so `/recover` names no request it knows and the turn ends as R17's failure, its logs kept. `FlClient` also gains `requestResult(userId, requestId, {timeoutMs})`, `GET /v1/requests/{id}` with the common headers and no `Idempotency-Key`, by addition (ForeverLearning's `ap-week-one-integration` question 22: it "retrieves the native request result/replay"). Its answer is JSON, the Learn contract's `Replay` (`learn-developer-runtime.openapi.json`, `developerReplay`; "Read-only replay: never invokes another model turn"): a `CommittedReplay` whose `request_id` is the one asked for and whose `result.parts` hold exactly one `part: "display"` gives the `CollectedTurn` `{requestId, packet: JSON.parse(that part's text), sessionEnded: result.session_ended}`, a broken packet being `failed` `RESPONSE_INVALID` as in `chat`; a `PendingReplay` (`in_progress` or `unavailable`) and any body that does not match throw `unconfirmed(requestId)`; a refusal goes through `refusalFailure`. The SSE captures question 22 mentions are replays of an identical `POST /v1/chat` resend, not of this call.
- **`X-Request-Id`.** `chat` reads the `X-Request-Id` header as soon as `fetch` resolves ("the original durable turn ID for chat/replay", the Learn contract's `POST /v1/chat` 200 headers) and, on a 2xx answer, takes it as `requestId` and calls `onRequestId` with it before reading the stream; a `metadata` id that differs replaces it (`onRequestId` called again) and is logged with `console.warn`. On a refusal the body's `request_id` is used, as before.
- **An event turn lost before any `request_id`** (R17a): a failure from `chat`'s `fetchImpl` itself (no HTTP answer: `chat` throws it as `unconfirmed()` with no `requestId`, and `DeliveryFailure` gains an optional `noAnswer: true` that only this path sets) is caught once; an answer without a `request_id` (a `409` or `5xx` body) is not, and R26's second `409` on an event turn is R17's failure. For it, the reservation's `bodyJson` is sent again under its `key` (`client.chat`, the time limit below). Its answer is handled as the first's would have been; by code, `REQUEST_IN_PROGRESS` and another unconfirmed answer record R17c's check in its resend form, `REQUEST_FAILED` (final for the key, not charged) ends the turn as R17's failure with no new request, and `IDEMPOTENCY_KEY_REUSED` ends it as R17's failure, logged with `console.error`, never resent.

By `recover`'s status:
  - `committed`: `requestResult` for the failure's `requestId`, with `timeoutMs` what remains of `FL_EVENT_TURN_DEADLINE_MS` from the turn's start (no call when under `FL_REQUEST_TIMEOUT_MS` remains); its answer goes through the same handling as the first (`toReply`, `no_reply`). No `chat` is sent.
  - `recoverable`: the reservation's `bodyJson` sent again under its `key` (`client.chat(userId, key, bodyJson, onRequestId, {timeoutMs})`, the same time limit), handled the same way.
  - `suppressed`: handled as a suppressed `chat` answer (below).
  - `in_progress`, `retired`, `failed`, anything else, a refusal, and a failed fetch or resend: rethrow the original failure with `turnState` set, which the drain settles quietly. `/recover` never answers `claimed` ([Terry, 2026-12-15](https://concord-consortium.slack.com/archives/C0BBR9FES5A/p1797369144505529?thread_ts=1797358585.377539&cid=C0BBR9FES5A)). For `in_progress`, a `recover` call with no answer (a timeout, `408`, `429` or `5xx`), a failed `requestResult` after `committed`, and a `recoverable` resend whose outcome is unconfirmed again, the provider first records R17c's pending check (the next step) in the class doc's `eventChecks`. No path sends the turn under a new key. `fl/constants.ts` gains `FL_EVENT_TURN_DEADLINE_MS = (CHAT_FUNCTION_TIMEOUT_S - 10) * 1000` (110 s), and `constants.test.ts` asserts `FL_TURN_BUDGET_MS + FL_REQUEST_TIMEOUT_MS < FL_EVENT_TURN_DEADLINE_MS < CHAT_FUNCTION_TIMEOUT_S * 1000`, so a result fetch or resend always has some time and the turn ends before the function timeout. `chat` gains an optional fifth argument `{timeoutMs}`, defaulting to the configured `FL_CHAT_TIMEOUT_MS`.
- **A receipt on another turn.** Only an event turn takes a suppressed receipt as its outcome; a receipt answering any other turn, or with another status, is `unconfirmed(request_id)`.
- **The opportunity receipt from `chat`.** A suppressed opportunity is not a stream: ForeverLearning answers `POST /v1/chat` with 200 and `Content-Type: application/json` holding `ap.opportunity_receipt.v1` (probe p3.1's capture), which REPORT-214's collector would report as an unconfirmed stream. `chat` therefore returns `{opportunity: receipt}` instead of a `CollectedTurn` for a 2xx JSON answer that `validateOpportunityReceipt` accepts, and keeps REPORT-214's handling for everything else; a 2xx JSON answer that does not validate is `unconfirmed(requestId)` as before.
- `log` units without an event: buffered by the buffer step, `reply: null`.
- Outcomes: a receipt with `status: "suppressed"`, from `chat` or from `recover`, returns `{reply: null, state, serverDocs: {request: null}}`, where `state`'s buffer is `acceptInterval(buffer, receipt.accepted_activity)` when it is not `null` ("Advance from the accepted interval only", `ap-integration.md`; the probes' suppressed receipts each advanced the interval), and the reservation is deleted so the next unit does not meet it as a damaged reservation (REPORT-214's `reserve`), and `unmarkTutorRequest` removes its key (R25); any other status from `chat` is a failure as above. A `disposition: "no_reply"` on an event turn returns `reply: null` (the drain writes nothing). An event reply's directives are mapped as an interactive turn's are (R10).

Tests:
- `interactive-packet.test.ts` (pure): `completenessFlags` copies all three values (each set alone) and gives `NO_OBSERVATION` without a map; `opportunityObservedEvent` copies all six flags under ForeverLearning's names, each set alone so a swapped pair fails, and `run_id` from the trigger's `runId`.
- Schema (ajv, REPORT-214's vendored `ap.context.v1`): an event turn's packet after two buffered logs validates, and its last event is the observation with `observation_cursor === to_revision`; an event turn after 12 buffered `InteractiveLog` logs (one fold priority, so the oldest goes) validates with 12 events, the observation last, the oldest log gone and `coalesced` one higher than the buffer's; an interactive turn naming a target the catalog does not list validates as a whole request; `validateOpportunityReceipt` accepts probe p3.1's suppressed receipt (its response body, a fixture beside REPORT-214's probe captures) and refuses it without `accepted_activity`.
- Client (`client.test.ts`, a fake `fetchImpl`): `chat` with `{timeoutMs: 100}` aborts a fetch that never answers after 100 ms; a 200 `application/json` answer with the p3.1 receipt makes `chat` return `{opportunity}`; the same body with a broken schema value gives `unknown`; `recover` posts `{request_id}` to `/v1/activity-player/sessions/<id>/recover` with no `Idempotency-Key`; `requestResult` sends `GET /v1/requests/<id>` with no `Idempotency-Key` and no body and returns the collected turn from a `CommittedReplay` (its display packet and `session_ended`); a `PendingReplay` with `in_progress`, one with `unavailable`, a `CommittedReplay` with two display parts and one naming another `request_id` each throw `unknown`; `chat` passes a 200's `X-Request-Id` to `onRequestId` before the first stream event, so a stream that drops before `metadata` throws `unknown` carrying that id; a `metadata` id that differs calls `onRequestId` again.
- Stub ForeverLearning (REPORT-214's): an event turn on an entry with `eventTurns: true` is sent once with `prompt: ""` and `opportunity_id` `opportunity-<docId>`, the triggering log's `completeness` in the packet unchanged (`dropped: 3` included) and its `interactive` map as `interactive_context`, and a `focus` on an advertised target in the event reply is written; `/recover` after a stream dropped past `metadata` answering `committed` makes the stub receive `GET /v1/requests/<that id>` and no second `chat`, and writes the fetched reply; answering `recoverable` makes the stub receive the same body under the same `Idempotency-Key` once more and writes its reply; an event turn whose `chat` fetch fails before any headers makes no `/recover` call and sends the identical body under the same key once more: a stored reply is written, `409 REQUEST_FAILED` writes nothing and sends nothing more, `422 IDEMPOTENCY_KEY_REUSED` writes nothing and logs an error, and `409 REQUEST_IN_PROGRESS` leaves a check in its resend form; `in_progress`, `retired`, `failed` and `suppressed` write nothing and send no second `chat` or `GET`; and no case but R9b's door-refused resend on a new session sends a `chat` under a new key; the stub's reply is written with `sourceMessageId` the log's id; Terry's sanitized `system_event` body (a REPORT-214 fixture) and the built packet agree on every trigger and observation field name; a suppressed receipt and a `no_reply` write no doc; a suppressed receipt accepting `to_revision` `n` leaves no `server/request`, a buffer with `fromRevision` `n`, and a following typed message answered with its first log's cursor above `n`; an event turn whose chat request fails (`DeliveryFailure("retryable", …)`), whose packet fails validation (`CONTEXT_INVALID`) and whose session preparation fails (`PROVIDER_ERROR`) each leaves the unit's logs in the saved buffer, and the next typed turn's `between_turn_activity` carries them; with the class doc's record for the turn's activity marked closed and naming another session, a `replyTo: "interactive"` turn and an event turn are each sent with the open session's `session_id`, write no `delivery` or notice and save that session, while a `user` turn in the same setup gets REPORT-214's `closed` `delivery`; with no open session the quiet turn prepares one; a quiet turn refused with a 403 whose status check answers `closed` is sent once more on a newly prepared session for its activity, with that session's `firstUpload` hook called, with a new `Idempotency-Key`, and its reply is written; when that resend is also refused, the turn saves a state without the activity's session and the next interactive turn there prepares a new one; an event turn whose chat is refused with a 5xx error body holding a `request_id` calls `recover` with that id; with `eventTurns` absent nothing is sent.

---

### ForeverLearning: later checks of an unsettled event turn

**Summary**: R17c (Doug, 2026-12-15, from [Terry, 2026-12-15](https://concord-consortium.slack.com/archives/C0BBR9FES5A/p1797369144505529?thread_ts=1797358585.377539&cid=C0BBR9FES5A)). An event turn R17a leaves unsettled is checked again with `/recover` on later drains; once it answers `committed`, the backend reserves the reply's `message` and reports `stale`, so the page visit's later event turns are not held, and a request on the session that meets ForeverLearning's `409 REQUEST_IN_PROGRESS` makes the check that clears it. After "ForeverLearning: event turns, recovery and closed sessions", which records the check.

**Files affected**:
- `functions/src/chat/fl/event-recovery.ts` (new), `event-recovery.test.ts` (pure) and `event-recovery.emulator.test.ts`.
- `functions/src/chat/fl/provider.ts`: the record written when R17a leaves a turn unsettled; the check before an event turn, in place of R26's one-second wait, and in `atIdle` before the idle upload.
- `functions/src/chat/fl/constants.ts` and `constants.test.ts`: `FL_EVENT_RECHECK_MS = [67_000, 193_000, 251_000, 317_000]` (the wait before each check, the last repeated) and `FL_EVENT_RECHECK_MAX_MS = 24 * 3_600_000`.
- `functions/src/chat/fl/stub.ts`: a scriptable session lock (every request answers `409 REQUEST_IN_PROGRESS` until a `/recover` call that answers anything but `in_progress`) and `/recover` answers scripted per call.

**Estimated diff size**: ~320 lines (about 110 of code)

```ts
// fl/event-recovery.ts
export interface EventCheck {
  requestId: string | null;  // null: the turn's id was never known, so a check is the identical resend
  resend?: { key: string; bodyJson: string };  // present exactly when requestId is null
  sessionId: string;
  conversation: string;      // the conversation's path; atIdle runs checks its conversation made
  turnAt: number;            // ms, the event turn's start
  binding: { page_visit_id: string; interactive_id: string | null; basis: null };
  checks: number;            // checks made so far
  dueAt: number;             // turnAt + FL_EVENT_RECHECK_MS[0], then each check's time plus the next wait
  committed?: boolean;       // a check answered committed; the reservation and stale are still to make
}

// The binding from the saved request's body: page_visit_id from context, interactive_id only for an
// interactive-origin trigger.
export function checkFromRequest(bodyJson: string, requestId: string | null, sessionId: string, turnAt: number, key: string,
                                 conversation: string): EventCheck;
// One check: "done" ends it, "stay" keeps it with the next dueAt, "release" means committed (reserve and stale next).
export async function check(client: FlClient, learnerId: string, c: EventCheck, now: number,
                            opts: { timeoutMs: number }): Promise<"done" | "stay" | "release">;
export async function release(client: FlClient, learnerId: string, c: EventCheck): Promise<"done" | "stay">;
```

- **The record.** `checkFromRequest` reads the reservation's `bodyJson` before R17's settle deletes it: `binding.page_visit_id` its `context.activity_context.page_visit_id` (where `fl/packet.ts` puts it), `interactive_id` its `context.interactive_context.interactive_id` when `context.trigger.origin === "interactive"`, else `null` (always `null` for R16's `origin: "activity_player"`), `basis: null`. The provider writes it to the class doc as `providerState.foreverlearning.eventChecks.<sessionId>` (one per session: an event turn is not sent while one stays) in a transaction, before it rethrows the turn's failure. It is keyed by the session, not kept on the activity's record, because the `409` it explains meets every request on that session and a record can be replaced by a new session. A check is claimed before it runs (`claimedUntil`, set in a transaction when absent or past, for twice the check's own call timeout (`FL_REQUEST_TIMEOUT_MS`, or `FL_CHAT_TIMEOUT_MS` in its resend form) plus twice `FL_REQUEST_TIMEOUT_MS`, which covers the call, its lease wait and the receipts), so two drains never run one at once, and every update (`dueAt`, `checks`, `committed`, deletion) is written in a transaction that checks it still names that `requestId`.
- **`check`:** past `turnAt + FL_EVENT_RECHECK_MAX_MS`, `"done"` with no call, logged with `console.warn`. Otherwise one `client.recover(learnerId, sessionId, requestId)` under the class lease (`withClassLease`, its wait and the call's timeout cut to `opts.timeoutMs`), as REPORT-214 makes its status check: `committed` gives `"release"`; `recoverable`, `retired`, `failed`, `suppressed` and any other status give `"done"`, with nothing sent; `in_progress`, no answer, a `408`, `429` or `5xx`, or no lease give `"stay"`. Every check logs one line, `[fl] event recovery` with the conversation path, session id, `request_id`, `turnAt` as an ISO time and the answer, so the session id and time ForeverLearning asks for in the rare stuck case are one Cloud Logging query away (`textPayload:"[fl] event recovery"` on the chat functions).
- **`check` in its resend form** (`requestId` null): instead of `/recover`, `client.chat(learnerId, resend.key, resend.bodyJson, onRequestId, {timeoutMs})` under the lease. A stored reply gives `"release"` with `requestId` set from the answer (saved before the release; the reply is not shown); a `no_reply`, a suppressed receipt, `REQUEST_FAILED` and any other refusal at the door give `"done"`; `IDEMPOTENCY_KEY_REUSED` gives `"done"` logged with `console.error`; `REQUEST_IN_PROGRESS`, no answer, a `408`, `429` or `5xx` give `"stay"`. Every update's transaction checks the record still names that `resend.key`.
- **`release(…, {deadline})`:** `committed: true` is saved before either call, so an interrupted release resumes at the next check. Then REPORT-214's `client.delivery` (not under the lease, as receipts are) with `{request_id, component: "message", step_id: "", status: "reserved", binding}`, then the same with `status: "stale"`, each made once per check, with its timeout cut to the deadline. A `403` on the reservation gives `"done"`; on `stale`, a 2xx, a `403` or a `422` gives `"done"`; a `400` on either gives `"done"` and is logged with `console.error` (the binding is wrong); no answer, a `408`, `429` or `5xx` gives `"stay"`, and the next check makes the call again.
- **Where it runs.**
  - `atIdle`, first, and also when the drain returns early on a held delivery, but not when it hands a waiting turn to a wake (`turnPending`), as with closes: for each of the class doc's `eventChecks` that is due and whose `conversation` is this conversation, `check` then, on `"release"`, `release`, with the invocation's deadline (what remains of `FL_EVENT_TURN_DEADLINE_MS` from its start) passed to both, and each skipped when that is under its timeout. `"done"` deletes the check; `"stay"` writes the next `dueAt` and `checks + 1`.
  - Before an event turn, when `eventChecks` holds the turn's session: `check` and `release` as above, whatever `dueAt`, inside `FL_EVENT_TURN_DEADLINE_MS`; when the check stays, the turn throws `ChatTurnError("PROVIDER_ERROR")` (message: an earlier event turn is unsettled) with its `turnState` (the buffer kept), which the drain settles quietly (R17).
  - In R26's `409` handling (the sessions step), when `eventChecks` holds the turn's session: `check` takes the place of the one-second wait, its timeout `FL_REQUEST_TIMEOUT_MS` cut to what remains of `FL_TURN_BUDGET_MS`, then the same-key resend as before. Its result is saved as in `atIdle` (`"done"` deletes it, `"stay"` moves `dueAt`), and a `"release"` is saved as `committed: true` with `dueAt` now, so `atIdle` makes the reservation and `stale` after the turn.

- **As built.** `check(client, learnerId, c, leased)` takes the lease as a runner (`classLease(classRef, timeoutMs)`, whose wait and call share the timeout, the call handed what is left), so the pure tests drive it with a fake client; the 24-hour stop, the claim, the saves and the receipts are in `runCheck(client, classRef, learnerId, claimed, deadline, {receipts, cut})`, with `claimCheck` (which in `atIdle` also requires the check to be due), `settleCheck` and `recordCheck`. The drain reaches the provider through a new seam hook, `lostEvent({conversation, owner, requestId, turnAt})`, called before the fence's or the commit path's quiet settle of an event turn (from the delivery's recorded provider on the fence's path); `IdleInput` gains `startedAt`, and `markPending(requestId, state)` takes the event turn's kept buffer. A `/recover` answer other than `committed`, `in_progress` or `recoverable` during the turn settles it, so no check is recorded; a `recoverable` turn whose resend is unconfirmed again is checked. After a chat with no HTTP answer, a resend that leaves the outcome open (unknown, or a `408`, `429` or `5xx`) records the resend-form check. A `409 REQUEST_IN_PROGRESS` on `reserved` or `stale` keeps the check, as it keeps a close; a failure of the backend's own (not an answer) keeps a `/recover`-form check. Before an event turn the session is the conversation's, else the activity record's, since a failed turn never saves its session to the conversation. In the `409` path a check another drain holds falls back to the one-second wait.

Tests:
- `event-recovery.test.ts` (pure, a fake client): `checkFromRequest`, fed a body built by the real `buildContext`, gives `interactive_id` from `interactive_context` for `origin: "interactive"` and `null` for `"activity_player"`, with the body's `activity_context.page_visit_id` and `basis: null`; `check` maps each `/recover` status and no answer as above; past 24 hours it makes no call; `release` sends `reserved` then `stale` with the same binding and no `GET`; a `403` on `reserved` sends no `stale`; a `400` is logged as an error and ends; an unanswered `stale`, and a `503` on it, keep the check with `committed: true`, and the next check's `stale` that answers 200 ends it; two concurrent `atIdle` calls make one `/recover`; a check for a session whose activity record was replaced by a new session still runs against its own session; the waits are 67, 193, 251, 317 and again 317 seconds; a resend-form check sends the saved body under the saved key and makes no `/recover` call, and is recorded with the conversation's path; and maps a stored reply to `"release"` with its `request_id`, `REQUEST_IN_PROGRESS` to `"stay"`, `REQUEST_FAILED` to `"done"` and `IDEMPOTENCY_KEY_REUSED` to `"done"` with an error logged.
- `event-recovery.emulator.test.ts` (the stub): an event turn whose stream drops past `metadata`, with `/recover` answering `in_progress`, leaves `eventChecks.<sessionId>` with the request's binding; a log drained 30 seconds later makes no call, and one drained after 67 seconds makes one `/recover`; when it answers `committed` the stub receives `reserved` then `stale` for the `message` and no `GET`, and the check is gone; with the stub's lock on, a typed turn gets `409`, a `/recover` call follows in place of the wait, and the same-key resend is answered once the lock clears; with `/recover` still `in_progress`, a second `409` gives REPORT-214's `unknown` delivery; a completed-run log while the check stays sends no `chat` and keeps its logs for the next turn; a drain that dies after the stream's `metadata` (the fence's path) and one whose reply commit fails each leave the check and keep the unit's logs; the stub checks the binding's `page_visit_id` on both receipt calls; an event turn whose `chat` fetch fails before any headers, with the stub's resend answering `409 REQUEST_IN_PROGRESS`, leaves a resend-form check, and a log drained after 67 seconds resends the same body under the same key, with the stub then serving the stored reply: the stub receives `reserved` and `stale` for that reply's `request_id`, nothing is written to the conversation, and the check is gone; with a resend-form check held, a typed turn answered `409` makes no resend-form call in the turn and goes through R26's wait and resend; a drain that dies after reserving an event turn's request and before any response leaves a resend-form check; an event turn answered `409 REQUEST_IN_PROGRESS` with no `request_id` in the body leaves no check; 24 hours after the turn the check ends with no call and a warning; constants: `FL_EVENT_RECHECK_MS[0] < 120_000` (about a minute) and each wait is not a whole minute.

---

### Attention: the Memory key, client call and fixtures

**Summary**: R29 and the stub for R38. The upload call exists, with its secret and params, and the stub answers it from ForeverLearning's captures.

**Files affected**:
- `functions/src/chat-tutor.ts`: `defineSecret("FL_MEMORY_KEY")`, `defineString("FL_MEMORY_ASSIGNMENT_ID")`, `defineString("FL_ATTENTION_RETENTION_DAYS")`, declared on the three chat functions, which make every upload; passed into the provider's config. No new function.
- `functions/.env.report-service-dev`, `functions/.env.report-service-pro`: `FL_MEMORY_ASSIGNMENT_ID=9564f9dd-bb9a-44fa-8892-73c018694ad7` and `FL_ATTENTION_RETENTION_DAYS=30`, beside REPORT-214's `FL_` params.
- `functions/src/chat/fl/client.ts` and its test: `uploadEvents(userId, key, bodyBytes)`, `POST /v1/attention/events` with `Authorization: Bearer <FL_MEMORY_KEY>`, `X-Assignment-Id: <FL_MEMORY_ASSIGNMENT_ID>`, `X-User-Id`, `FL-API-Version` (REPORT-214's `FL_API_VERSION`, `2026-12-01`, the examples' value) and `Idempotency-Key`; the body sent as the saved bytes, unchanged; returns `{status, body, retryAfterSeconds}` for every HTTP answer and throws `FlRequestError` for no answer or a timeout (`FL_REQUEST_TIMEOUT_MS`).
- `functions/src/chat/fl/stub.ts`: `/v1/attention/events`; scriptable answers (a status, a held receipt, a `Retry-After`), every request recorded.
- `functions/src/chat/fl/__fixtures__/attention/`: the eight `ap-example-attention-00` to `07` files from `concord-integration-attention-v1.zip` (`reference` examples, every id and answer made up), named as ForeverLearning names them, with a README line naming the knowledge release.

**Estimated diff size**: ~200 lines

- **As built.** The Memory key and assignment reach the client as `FlConfig.memory`; `uploadEvents` throws an `FlRequestError` with no call when either is unset (the production `.env` holds the assignment id, and the `FL_MEMORY_KEY` secret must exist before a deploy). The examples come from ForeverLearning's knowledge service, release `concord-knowledge-matrix-1`, which now publishes them in place of `concord-integration-attention-v1.zip`; each file matches its published sha256. The stub answers an upload whose body matches no example with a `202` accepting every event.

The client never logs a header. Tests: the request has exactly the headers above and the body bytes it was given; a `202` returns the receipt; `429` returns `retryAfterSeconds` from `Retry-After`; a fetch that never answers throws after the timeout. The stub, given `01-open-activity`'s request body, answers that file's receipt (`accepted` equal to the batch's signal count).

---

### Attention: signals from the conversation's docs

**Summary**: R30 and R31. Pure functions that turn a learner doc into the signals R31's table gives, and an activity's start into R30's first signals.

**Files affected**:
- `functions/src/chat/fl/attention-signals.ts` (new) and `attention-signals.test.ts`.

**Estimated diff size**: ~330 lines (about 140 of code)

```ts
export type SignalType = "activity_opened" | "page_opened" | "setting_changed" | "sim_run" | "feedback_shown" | "answer_saved";
export interface Signal { eventId: string; type: SignalType; occurredAt: string; actor: "user" | "system"; fields: Record<string, string | number | boolean> }

// ids: the catalog ids of the doc's place (REPORT-214's catalogIds), already translated on dev.
export function signalsForDoc(doc: DocumentData, docId: string, ids: CatalogIds, memory: SignalMemory): { signals: Signal[]; memory: SignalMemory }
export function activityOpened(ids: CatalogIds, restoredAnswers: number, at: Date): Signal
```

- `eventId` is `<docId>` for a doc's one signal and `<docId>:<n>` when a doc gives several (a `ZoneUpdated` with `terrain` and `vegetation`), so a resend of a doc never makes a second id.
- `SignalMemory` (kept in the class doc's `attention`, per activity): the last `pageVisitId` seen, and per interactive the current run's first `SimulationStarted` `createdAt` (kept until its `SimulationEnded`, since Wildfire logs `SimulationStarted` again on each resume) and its latest setup (`zones`, `wind`, `sparks` count), which `sim_run` needs.
- An id field (`interactive_id`, `run_id`, `rule_set_id`) longer than 64 characters is left out (§4 "Ids").
- Wildfire's labels map through two fixed tables, each checked against `ap-attention-signals`' enums: `Plains`, `Foothills`, `Mountains`; `Grass`, `Shrub`, `Forest`, `Forest With Suppression`; `No Drought`, `Mild Drought`, `Medium Drought`, `Severe Drought` (wildfire-model's `terrainLabels`, `vegetationLabels`, `droughtLabels`). A label not in its table leaves that field out and is logged once per conversation.
- Numbers are checked against the signal list's ranges (`simulated_hours` 0 to 10,000, `wind_speed_mph` 0 to 500, `wind_direction_deg` 0 to 360, burn percents 0 to 100, `category` 0 to 1,000, `level` 1 to 4, counts and durations whole numbers 0 or more); a value outside is left out.
- Burst merging (R31's `setting_changed` row) happens in the queue (next step), where the waiting signals are.
- The `setting_changed` and `sim_run` rows match `action` against `SETTING_ACTIONS` and `RUN_ACTIONS` from `fl/activity-buffer.ts`, as `feedback_shown` matches `FEEDBACK_ACTIONS`, so R15a's folding order and R31's table name the same logs.

- **As built.**
  - **Ids.** A new visit's `page_opened` is `<docId>:page`, so its id does not depend on the memory; the doc's own signals keep `<docId>` and `<docId>:<n>`. `activityOpened` takes the session id and is `<sessionId>:opened`. Every id goes through `activity-buffer`'s `eventId`.
  - **Memory, bounded.** The latest 16 page visits (a late doc of a visit already seen, such as an answer saved on leaving the page, R24, gives no second `page_opened`); the latest 16 interactives' runs as a list, newest last, since a Firestore map does not keep order; a run's first three zones and a count of all; labels of at most 64 characters; and at most 32 unknown labels already logged, so each is logged once.
  - **Lookups.** Label and reason tables are read through own properties only, so `__proto__` or `constructor` gives no field.
  - **Wildfire only.** Only logs whose `interactive_url` is on `wildfire.concord.org` give signals.
  - **Wind.** `wind_speed_mph` is `wind.speed / wind.scaleFactor`, rounded to 4 decimals, since Wildfire logs model units (`src/hazbot/wildfire/types.ts`); without a positive `scaleFactor` it is left out.
  - **Run ends.** A run's first `SimulationEnded` gives its `sim_run` and marks it ended; a repeat (Wildfire logs one on Restart, Clear All and reload, `logSimulationEnded`) gives nothing until the next start. An end with no run of its page visit gives a `sim_run` without setup or `duration_ms`, or nothing when it has no simulated time (the top bar's reload before any run).
  - **Run starts.** Wildfire logs no end when its page is left, so a run lives within one page visit. A start resumes the run only after a `SimulationStopped` paused it; any other start begins a new run, and `duration_ms` counts from the run's first start.
  - **Coalescing limits.** The forwarder's 3-second per-action coalescing can merge a start, Restart and start into one start and one end, reported as a short `restarted` run whose successor's end then gives nothing, and a burn-out followed by a Restart into one `restarted` end.
  - **Fixtures.** The two signal lists are in `__fixtures__/attention/`, from the same knowledge release.

Tests: one per row of R31's table, from a log doc shaped as AP-156's C4 log with Wildfire's `data`; `ZoneUpdated` with `terrain` and `vegetation` gives two signals with distinct `eventId`s; `SimulationEnded` with each of the four `reason` values gives its `ended_by`; a `sim_run` after a start, a pause and a resume (two `SimulationStarted` logs) takes the later setup and a `duration_ms` from the first start, and the next run's start begins a new duration; a 65-character `runId` gives a `sim_run` without `run_id`; a `SimulationEnded` with no start before it gives a `sim_run` without the setup's fields; `Forest With Suppression` gives `forest_with_suppression`; an unknown label and a `categoryId` of 2,000 are left out; a log with another `action` gives nothing; `page_opened` comes only from a `pageVisitId` not among the latest 16 seen, so a late doc of an earlier visit gives none; the staging page 3146 (activity 1533) gives `page_id` `164319` through REPORT-214's map fixture; every signal built in these tests validates against `ap-attention-signals` and `ap-attention-signals-text` read as a field list (an ajv schema derived from them in the test).

---

### Attention: the queue

**Summary**: R33's queue and its TTL. Signals from a unit are queued in the same commit as the drain's cursor; nothing is uploaded yet.

**Files affected**:
- `functions/src/chat/fl/attention-queue.ts` (new) and `attention-queue.emulator.test.ts`.
- `firestore.indexes.json`: three `fieldOverrides` entries, `{"collectionGroup": "attentionQueue", "fieldPath": "expireAt", "ttl": true, "indexes": []}` and the same for `attentionBatches` and `attentionReceipts`, so the TTL policies deploy with the indexes (the file already declares `ttl: false` overrides) and no single-field index is kept on a field only TTL reads.
- `functions/src/chat/fl/provider.ts`: a log unit's signals (the signals step) returned as the unit's `classWrites`; a new session's `activity_opened` written by the first upload's own transaction (the saved answers step).

**Estimated diff size**: ~200 lines (about 80 of code)

The seam's `TurnResult.serverDocs` reaches only `{parent}/server/{id}` (`provider.ts`, `session.ts`), so this step adds `TurnResult.classWrites`: sets and deletes under the turn's class doc, committed in the unit's batch with the cursor. Queue docs are written with `set` and `merge`, `sources` with `FieldValue.arrayUnion`, so no read is needed; a queue doc an upload has just moved into a batch and deleted is written again, and its newer signal goes in the next batch.

Storage, server-only under the class doc (`sources/{source}/chats/{uid}/classes/{context_id}`):
- `.../attentionQueue/{queueId}`: one doc per waiting signal, `{activityId, sessionId, signal, sources, at, expireAt}`, where `sources` holds the ids of the log docs the signal stands for (a merged `setting_changed` adds each merged log's id; `page_opened` and `activity_opened` have none), at most 50, past which the earliest are dropped and so count in R16's `dropped`, where `at` is the signal's time (ms) and `expireAt` a `Timestamp` of `at` plus 26 hours (24 hours, §5's oldest accepted signal, plus a 2-hour margin). `queueId` is `<sessionId>:<eventId>` (a doc id alone could repeat across offerings), except that a `setting_changed` signal uses `setting:<sessionId>:<interactiveId>:<setting>` and an answer `answer:<sessionId>:<questionId>`, so a later signal of the same kind replaces the waiting one (R31's burst merging; R32's one signal per question).
- A Firestore TTL policy on `expireAt` for the `attentionQueue` collection group deletes what expires, with no function running; the policy is declared in `firestore.indexes.json` (above) and deployed with `firebase deploy --only firestore:indexes`.

`queueWrites(place, queued)` returns the `ClassWrite`s the provider hands back as the unit's `classWrites`, which the drain commits in one batch with the cursor, so a drain that retries a unit writes the same docs again rather than new ones. Nothing is queued when both switches are off or `FL_MEMORY_KEY` has no value (R37), or on an OpenAI conversation.

The rules match only `messages` below a conversation parent and nothing below a class doc, so the queue, and the batches and receipts of the next step, are denied to clients with no rules change (REPORT-214's note on `server/`); a rules test asserts a learner cannot read one.

- **As built.**
  - **Seam.** `ClassWrite {path, data, mergeFields?}` is declared beside `TurnResult` (and in `onAnswers`' result); the drain commits a unit's `classWrites` under the learner's class doc with its cursor. Queue docs are set with `mergeFields`, so a replaced signal is written whole and `sources` grows by `arrayUnion`; a signal with no sources writes `[]`, since `arrayUnion()` refuses no arguments.
  - **Which units.** `processTurn` queues the signals of every unit it is given (log, typed and interactive), so a typed turn's `page_opened` is queued with its reply. A failure building the signals drops them and keeps the reply. A quiet turn that fails carries its unit's signals on the error, and the drain's quiet settle commits them with the cursor; a failed typed turn's are built again when it is resent. A unit a dead drain left in flight gets its signals from the seam's `lostWrites(LostUnit)`, given the run of pending docs of the pending doc's kind and place that ends at it (receipts and other docs no unit holds are left out), and the settle commits them. A failure building `activity_opened` for a preparation leaves it to the next unit rather than holding the activity switch. A unit is queued on its activity's session record, and on none when that session is not open (none, closed, its close pending, or expired unused). A doc whose activityUrl or place is refused (a bad URL, or a place the staging map lacks) gives no signal; a failed read of the map fails the signals.
  - **Entry.** Each queue doc carries `entryId`, the assistant entry whose switches let it, which R37's deletion reads.
  - **Memory.** The signal memory is the class doc's `attention.memory.<recordKey>`, written by the unit's commit.
  - **activity_opened.** `Openness.firstUpload` queues it in the transaction that stores a new session, and sets `firstUploadQueued` on the record. A session prepared without it (before Attention was switched on, or by a doc whose place gave no ids) gets it, and the mark, from the next unit's commit. It is dated 1 ms before the doc that opens it, so it is the oldest signal of its session, and carries `restored_answers: 0` until the saved answers step adds the answers. It is queued when either switch is on and the Memory key is set.
  - **Ids.** Queue ids percent-encode each part, so an id holding `/` stays one document id.
  - **Sources.** `sources` is not capped here; the batch takes at most 50 and counts the rest as dropped (the uploads step).

Tests (emulator): a log unit with `uploadInteractiveLogs` on writes its signals' queue docs in the commit that moves the cursor (a commit made to fail leaves neither); each queue doc's `expireAt` is 26 hours after its signal's time; three `WindUpdated` speed logs leave one queue doc with the last speed; both switches off, and an empty `FL_MEMORY_KEY`, queue nothing; a new session's first doc queues `activity_opened`; a learner reading `attentionQueue` is denied.

---

### Attention: saved answers

**Summary**: R30 and R32. The restore read when a session is prepared, the `answer` doc to signal mapping, and the comparisons that count each save once. Signals go to the queue the next step defines; this step only builds them.

**Files affected**:
- `functions/src/chat/fl/attention-answers.ts` (new), `attention-answers.test.ts` (pure) and `attention-answers.emulator.test.ts`.
- `functions/src/chat/fl/provider.ts`: `onAnswers` (the hook from the step "Seam and drain: interactive units, answer units, error replies and the fetch host") and the `firstUpload` hook of `openActivitySession` call into it.
- `functions/src/chat/fl/session.ts`: `FirstUpload`'s two phases, the record's `restoredAt`, `lastPageId` and `uploaded`, and the preparation's longer lease.
- `functions/src/chat/fl/activity-switch.ts`: the doc's `pageId`, the `reread` hook and R27's re-read.
- `functions/src/chat/fl/staging-map.ts`: `catalogTaskId`.
- `functions/src/chat/fl/attention-queue.ts`: `answerHash` on each queue doc.

**Estimated diff size**: ~300 lines (about 130 of code)

- `restoreRead(db, source, owner, activity, catalog)`: the activity content and session catalog are loaded for it when the doc that prepares the session is a log or `answer` doc (REPORT-213's `fetchActivity` on the doc's `activityUrl`, REPORT-214's catalog call under the lease), since only turns fetch them today. One query on `sources/{source}/answers` with `platform_user_id` and `resource_link_id` equal to the conversation's owner fields (served by the existing `(resource_link_id, platform_user_id, question_id)` index in `firestore.indexes.json`), returning the answers and the query snapshot's `readTime` as `restoredAt`. It keeps, in code, docs whose `platform_id` and `context_id` also equal the owner fields (the Admin SDK bypasses the rules that check them on write) and whose `type` is `open_response_answer`, `multiple_choice_answer` or `image_question_answer` (never `interactive_state`), whose `question_id` maps to a ref id of an embed on a page of this activity that the entry's `pageIds` lists, or any page of it when `pageIds` is unset (the page found through the activity content the turn already fetches; an offering of a sequence covers every activity in it), and whose task id, translated through the staging map's per-page `task_ids` on dev (a new `catalogTaskId(map, place, stagingTaskId)` beside `catalogIds`, which translates only a page's default task), the catalog lists on that page. The map is the Activity Player's `answersQuestionIdToRefId` (`embeddable-utils.ts`): `managed_interactive_<n>` gives `<n>-ManagedInteractive`; a copy of that function, with its test cases, lives in this module. Text and `cleared` by `answerFields(answer, authoredState)`, which matches AP-157's `answerFieldsOf` (its implementation plan, `chat-answer-forwarder.ts`) so a restored answer and a forward of the same save give the same text: `open_response_answer` its `answer` when a string, else empty; `image_question_answer` its `answer.text`, or `"(drawing, no text)"` when it has no text and an `answer.image_url`; `multiple_choice_answer` the authored choices' `content` for each of `answer.choice_ids` in that order (ids compared as strings, an unknown id or empty content skipped), joined with `", "`, never `answer_text`. Empty text gives `{cleared: true}`; otherwise `{answerText: text.slice(0, 16_384), cleared: false}`.
- `restoredSignals(answers, restoredAt, ids)`: one `answer_saved` per answer, `origin: "restored"`, `actor: "system"`, `occurred_at` `restoredAt`, and `saved_before_ms` `restoredAt` minus the answer doc's `updateTime` (the server time of its last write; AP's `created` is the browser's clock at one-second resolution), at least 0. Called by `openActivitySession`'s `firstUpload` hook after `activityOpened` (the signals step), which writes the queue docs directly in one transaction with `restoredAt` and `firstUploadQueued: true` on the activity's record (not as the unit's `classWrites`, which commit only after the turn's pre-request upload), and `openActivitySession` runs it again for a record without `firstUploadQueued`, so an interrupted preparation is finished by the next doc; and by R27's re-read while `current`.
- `answerSignal(doc, ids)`: an `answer` doc (B10) as `answer_saved`: `question_id` its `refId` translated (nothing when the catalog does not list it), `origin` `cleared` with no `answer` when `cleared`, else `saved` with `answerText`; `actor: "user"`, `occurred_at` its `createdAt`, `saved_before_ms` 0; `eventId` the doc id.
- `cutAnswer(text)`: §4's cut (4,000 code units, never splitting a surrogate pair, stopping before a `[--name--]` tag or a control character other than a tab or line break; nothing left gives `over_length: true` and no `answer`).
- `onAnswers(turn)`, for each `answer` doc in the unit, after `activitySwitch`: skip it when its session has no record, or `createdAt` is at or before the record's `restoredAt`; skip it when the hash of its whole text (`cleared` hashes as its own value) equals the newest version held for the question: the queue doc `answer:<sessionId>:<questionId>` when there is one, else that question's signal in the saved batch, else `uploaded[questionId]`; the doc's `createdAt` is compared with `restoredAt` as Firestore `Timestamp`s, never as milliseconds; otherwise queue it, replacing that question's queue doc, so several saves before the next upload become one signal with the latest text and time (§5).
- Hashes: `uploaded[questionId]` is written only when a receipt covers the signal (the uploads step), never when it is queued.

Tests (pure): `answersQuestionIdToRefId`'s cases from the Activity Player's test; `answerFields` on AP-157's `answerFieldsOf` cases: an open response, a multiple choice with two chosen choices (one authored `correct: true`) giving `"A, B"` in `choice_ids` order with no `(correct)` though `answer_text` has it, an unknown choice id skipped, an empty open response, an image question with neither text nor `image_url`, and no choice selected each `{cleared: true}`, an image question with an `image_url` and no text `{answerText: "(drawing, no text)", cleared: false}` and one with both its text, a 16,385-character text cut to 16,384, and an `interactive_state` doc (nothing); with `pageIds: [1]`, an answer on page 2 is not restored; a cleared `answer` doc gives `cleared` with no `answer`; a 4,400-character answer gives 4,000 characters and `over_length: true` (as `07-answer-over-4000-characters`), an edit past character 4,000 is a change, and the three early-cut cases each cut where §4 says; a restored signal's `saved_before_ms` is the read time minus `updateTime`.

Tests (emulator, the stub): `restoreRead` never returns another student's answer, one from another offering, or one on another activity's page of the same sequence, and returns the query's `readTime`; a save restored and then its `answer` doc drained with a `createdAt` after `restoredAt` and the same text queues nothing new; an `answer` doc with a `createdAt` before `restoredAt` is skipped although its text differs (an older save); an `answer` doc landing after the read with new text replaces the restored one's queue doc (one signal per question while it waits, §5) unless the restored one is already in the saved batch, in which case it is queued after it; text A uploaded, B queued, then A saved again leaves A queued, not B; an answer doc with another `platform_id` or `context_id` and the same two queried ids is not restored; an `answer` doc on a page outside `pageIds`, or with the switch off, queues nothing; two `answer` docs for one question with `createdAt` in the same second leave one queue doc with the later text; a second identical save after a receipt queues nothing; a batch that failed leaves `uploaded` unwritten, so the same text saved again is compared with the batch's and not queued twice; after the activity's session is replaced, the new session's first upload carries every answer as `restored`.

- **As built.**
  - **Seam.** `FirstUpload` is `(sessionId) => Promise<FirstUploadWrite | undefined>`: `openActivitySession` calls it under the preparation's lease once a session is prepared and before the transaction that stores it, so the restore read and its catalog call (made directly, since the lease is held) happen only for a new session; the returned write queues the signals in that transaction and gives the record's `restoredAt`. A failure leaves the record unmarked, and the unit's own commit builds the first upload, restore read included, with its `classWrites`.
  - **Answers.** `onAnswers` returns the unit's class writes, and an answer unit commits as a log unit does: a failure building its signals (a busy lease, a failed catalog read or activity fetch) drops them with a log line rather than putting the conversation in error. A save lost so reaches Attention with the student's next save of that question, or the next restore read. Each queue doc carries `answerHash`, the whole answer's hash, which the comparison reads; the saved batch is read for it once the uploads step builds the batch.
  - **Restore.** An answer the read finds empty (cleared) is not restored, since no current work goes with it. Several stored answers for one question keep the one last written.
  - **R27's re-read.** `SwitchInput.reread`, a hook of `FirstUpload`'s shape that queues only the restored answers, runs after the switch's transaction for a `log` doc (a tutor request re-reads in its own step) when the doc's activity is `current`, its record is past R27's limit, and the doc's page differs from the record's `lastPageId` (written by the switch at each page change of an open record). A second transaction queues them and sets `restoredAt` and `firstUploadAt` unless the session was replaced or read again meanwhile; a failed read is left to the next page change. A restored signal's event id carries the read's time, so a re-read never reuses the first upload's. The re-read before a tutor request comes with that step.
  - **Lease.** The preparation's lease covers its first upload's activity fetch and catalog call too. A catalog read no student waits on (a re-read, an answer unit, a first upload built at a unit's commit) waits for the lease no longer than one request takes.
  - **Sources.** An answer signal's `sources` stays empty: it lists log docs only, which the uploads step counts and records as accepted logs.
  - **Question type.** A forwarded answer is queued only when its `refId` is an open response, multiple choice or image question embed (by its authored `questionType`) on the doc's page; the restore read keeps the same embeds.
  - **Cut.** An answer of 4,000 characters or fewer that holds a `[--name--]` tag or a control character other than a tab or line break is cut there too, with `over_length: true`, since ForeverLearning refuses it whole.

---

### Attention: uploads, receipts and retries

**Summary**: R33, R34, R36 and R37's upload half: at most one upload per drain, 5 seconds apart, at idle; the saved batch; §6's answers without timers; the safety record; and closes held until their session's signals are uploaded.

**Files affected**:
- `functions/src/chat/fl/attention-upload.ts` (new) and `attention-upload.emulator.test.ts`.
- `functions/src/chat/fl/provider.ts`: `atIdle` uploads before `sendCloses`.
- `functions/src/chat/fl/session.ts`: `sendCloses` skips a close whose session has waiting signals, unless uploads are off or refused.
- `functions/chat-assistants.json`: `"uploadInteractiveLogs": true, "uploadInteractiveState": true` on the four dev Wildfire entries, with the real-file test extended to assert them.
- `functions/src/chat/fl/emulator-harness.ts`: an injectable clock for the 5-second spacing and the 24-hour ages, with message times taken from it rather than its fixed 2023 dates; event-turn checks keep real time.
- `functions/src/chat/fl/attention-queue.ts`: the queue's expiry from `FL_SIGNAL_TTL_MS`.
- `functions/src/chat/fl/session.ts`: the record's `screened` and the class state's `attention`.
- `functions/src/chat-tutor.ts`: the provider gets `loadAssistants`.
- `functions/src/chat/fl/client.ts` and `client.test.ts`: `uploadEvents` takes the call's timeout.
- `tests/chat-rules.test.js`: a learner is denied the saved batch and the receipts as well as the queue.
- `functions/src/chat/fl/constants.ts` and `constants.test.ts`: `FL_UPLOAD_SPACING_MS = 5_000`, `FL_SIGNAL_MAX_AGE_MS = 24 * 3_600_000`, `FL_SIGNAL_TTL_MS = FL_SIGNAL_MAX_AGE_MS + 2 * 3_600_000`, `FL_UPLOAD_REFUSED_MS = 5 * 60_000`, with `60_000 / FL_UPLOAD_SPACING_MS <= 12` asserted.

**Estimated diff size**: ~480 lines (about 200 of code)

State, under the class doc:
- `providerState.foreverlearning.attention`: `{streamEpoch, seq, lastUploadAt?, skipUntil?, refused?}`. `streamEpoch` is a UUID created with the student's first upload; `skipUntil` is set by a `429` (`Retry-After`) or a refusal (5 minutes), and `refused` marks a refusal's; both are cleared when the next batch is prepared.
- `providerState.foreverlearning.uploadLease`: taken with `withClassLease(classRef, "uploadLease", …)` (the sessions step's field parameter). `streamEpoch`, `seq`, `lastUploadAt`, `skipUntil` and the saved batch change only in that lease's transactions.
- `.../attentionBatches/{batchId}`: the one saved batch, `{batchId, sessionId, bodyBytes, key, keysUsed, signals (each with its seq), expireAt}`, written before the first send, `expireAt` its oldest signal's time plus `FL_SIGNAL_TTL_MS`, with the same TTL policy as the queue. Building it moves its signals out of the queue in the same transaction.
- `.../attentionReceipts/{batchId}`: `{requestId, safety, sessionId, at, expireAt}`, written only when the receipt's `safety` is not `null` and its level is not `unknown`, with `expireAt` 90 days on and a TTL policy on the collection (R36); `accepted`, `dropped_events`, `dropped_fields` and `duplicate` are acted on and logged, never stored.

`uploadOnce(classRef, {deadline})`, one HTTP request at most:
1. Under the upload lease (its wait cut to `deadline`): return without sending when `skipUntil` is in the future, or `lastUploadAt` is less than `FL_UPLOAD_SPACING_MS` ago. When the lease cannot be had by `deadline`, `withClassLease` throws `ChatTurnError("SESSION_BUSY")`; `uploadOnce` catches it and returns without sending, so it never reaches the turn: inside REPORT-214's send path that error becomes the turn's own `SESSION_BUSY` delivery (`fl/provider.ts`, `busy`). Test: with the upload lease held past the deadline, a typed turn goes out with `unsaved_answers` and no delivery is recorded.
2. The saved batch, when there is one, is sent as it is, unless it holds a signal older than `FL_SIGNAL_MAX_AGE_MS` or one of a kind whose entry's switch is now off: then it is rebuilt without those signals under a new `batch_id` and key, keeping the others' `seq` numbers, as a `400` naming a signal does. Queue docs carry their entry's id, and a queue doc whose entry has its switch off is deleted when a batch is built. Otherwise build one from the queue, oldest `at` first, of one session: drop (delete) signals older than `FL_SIGNAL_MAX_AGE_MS`, stop at 100 signals, 8 written answers or 131,072 bytes, number it with the next `seq` values, and save it with a new `batch_id` and `Idempotency-Key`. Set `lastUploadAt`, then send with the call's timeout cut to `deadline`.
3. Apply R34:
   - Receipt: delete the batch; write `uploaded[questionId]` for each answer signal in it that `dropped_events` does not name; set the record's `firstUploadAt` to the receipt's time when it has none (R27's clock); add to the activity's record's `acceptedLogs` (the newest 300 kept; a log missing from it counts in R16's `dropped`, so a full list can only suppress help, never claim a log ForeverLearning lacks) each source log all of whose signals in the batch the receipt did not name in `dropped_events`, and remove from it a log any named signal came from; for a current answer (no queue doc for its question) dropped as `too_old` or `out_of_order`, unless its `eventId` already ends `:r`, queue it once more as `restored` (or `cleared`) with `eventId` `<eventId>:r`; record the text hash of each answer the receipt names `screened` in the record's `screened[questionId]`, which R35's list checks; `occurred_at` now and `saved_before_ms` its true age; log `dropped_fields` above 0; record a non-null `safety` (and log `critical` as an error).
   - No answer, a timeout, `408`, `425`, a `5xx`, a success with no receipt, `409 DEVELOPER_REQUEST_IN_PROGRESS`, `409 REQUEST_IN_PROGRESS`, `409 DEVELOPER_MEMORY_CONFLICT`: keep the batch unchanged. `429`: the same, and `skipUntil` from `Retry-After` or `retry_after_seconds`.
   - `409 REQUEST_FAILED`, `422 IDEMPOTENCY_KEY_REUSED`: a new `key` on the saved batch, `keysUsed` + 1; at the sixth, treat as a refusal.
   - `400` naming `events[i]`: rewrite the batch without signal `i` under a new `batch_id` and key, keeping the other signals' `seq` numbers (§4); `400` naming none: delete the batch and log it.
   - `409 DEVELOPER_ERASE_IN_PROGRESS`: delete the batch and every queue doc of the class doc.
   - `401`, `402`, `403`, `409 DEVELOPER_ATTENTION_SCHEMA_REQUIRED`, any other `4xx`: keep everything, set `skipUntil` 5 minutes ahead, and trim the queue to 1,000 docs, oldest non-answer signals first (§12), as `queueWrites` also does while a refusal's `skipUntil` is set.

`atIdle(ctx, {turnPending})` (the sessions step's hook): when `turnPending` is false, the drain has not uploaded yet, and an upload switch is on, it calls `uploadOnce` once, which returns without sending when `lastUploadAt` is less than `FL_UPLOAD_SPACING_MS` ago and leaves the signals queued for a later drain; then `sendCloses`. Nothing waits for the spacing or checks the queue again, and the drain never holds its lock to pace uploads: a drain that comes too soon after the last upload ends without one (R33). The drain records that it uploaded, so the pre-request upload of a later turn in the same invocation is skipped. Both the upload and the closes are skipped when what remains of `FL_EVENT_TURN_DEADLINE_MS` from the invocation's start is under their call timeout, so the function never runs past its 120 seconds.

Tests (emulator, the stub's scripted answers): one test per row of R34's table, each asserting what the stub received at the next upload (the same bytes and key, a new key, a new `batch_id` without the named signal and with the same `seq` numbers for the rest, nothing until `skipUntil`); a saved batch is sent before newer queue docs; a receipt adds the log ids of the signals it accepted to `acceptedLogs` and not those it names in `dropped_events`, and three merged `WindUpdated` logs all land there; a receipt with `dropped_events` `too_old` for a current answer queues one `restored` resend with a new `eventId`, and no hash is written for it until the resend's receipt; `seq` runs 1, 2, 3 across two batches; a ninth written answer, and 26 restored answers (activity 14384), split into batches of 8; two drains at once send one batch (the upload lease); a queue doc older than 24 hours is deleted and never sent; a `critical` safety block is recorded and logged as an error; a learner reading `attentionReceipts` is denied; 20 forwarded logs, one every 3 seconds, give at most 12 uploads in any minute and none less than 5 seconds after the last (the stub's request times), and with one more drain 5 seconds after the last log every log's signal reaches an upload; a saved batch holding a signal 25 hours old is sent without it under a new key; a queue doc of an entry switched off is never sent; a resent `:r` answer dropped again is not queued a third time; a drain 2 seconds after the last upload makes no upload, returns without waiting (its run time asserted under one second with a stub that answers at once, so a drain that waits out the spacing fails) and leaves its signals queued, and the next drain past the 5 seconds uploads them; an `answer` unit followed by a pending `user` doc makes no idle upload; a close waits while its session's queue holds signals and is sent by the drain that empties it, and is sent at once when uploads are refused; both switches off send nothing (R37).

- **As built.**
  - **Where.** `uploadOnce` and `signalsWaiting` live in `attention-upload.ts`; `sendCloses` (in `session.ts`) takes a `waits(sessionId)` check, which the provider gives as "uploads on and the session's signals waiting, unless refused". The client's `uploadEvents` takes the call's timeout, cut to the deadline.
  - **Clock.** The provider takes `now` for the spacing and the signals' ages, and the harness's `student({ clock })` dates docs from it; the lease and the call's timeout always use real time.
  - **Switches.** The provider reads the assistant entries (its `loadAssistants`) at each upload: `answer_saved` needs `uploadInteractiveState`, `activity_opened` either switch, every other signal `uploadInteractiveLogs`, all with the Memory key set.
  - **Idle.** The idle upload runs only when some entry has a switch on and the Memory key is set, and with none on a close does not wait for its session's signals. A saved batch left with nothing to send gives way to a batch built from the queue in the same upload. The closes after it are started only while a call still fits before the invocation's deadline.
  - **One upload per drain.** The provider keeps, per conversation, when it last tried an upload, whatever the outcome; the idle upload is skipped when that is at or after the drain's start. `loadAssistants` is required.
  - **Batches.** A batch is one session's, oldest `at` first, its `batch_id` a UUID and its keys `<batch_id>:k<n>`. A saved batch left with no signal after the 24-hour and switch checks is deleted.
  - **Receipts.** A signal dropped as `duplicate_event` or `seq_conflict` is one ForeverLearning already holds (§6), so it counts as accepted. `acceptedLogs` gains each source log none of whose signals the receipt otherwise dropped and loses each a dropped signal came from. A `:r` resend keeps the answer's hash, so its receipt writes `uploaded`. `screened[questionId]` is the text hash.
  - **Refusals.** The 1,000-signal trim runs at each refusal (one an upload's 5 minutes), not in `queueWrites`, which reads nothing, nor at each skipped upload, which would read the whole queue on every drain. A sixth `REQUEST_FAILED` or `IDEMPOTENCY_KEY_REUSED` is a refusal that also gives the batch a fresh key (key numbers only go up, so no refused key comes back), so it is offered again after the 5 minutes with a key ForeverLearning has not refused.
  - **Held answers.** A save is compared with the question's queued signal, else its signal in the saved batch, else the last receipt's hash, so an answer changed back while its change waits in the batch is still queued.
  - **Tests.** The queue and saved-answers suites stub `uploadOnce`, since an idle upload empties the queue they read.

---

### Attention: before a tutor request

**Summary**: R35. Every ForeverLearning tutor request in an Attention session first makes the drain's one upload and waits up to 3 seconds for the receipt; answers no receipt covers go in `context.unsaved_answers`. The turn is never delayed past the 3 seconds.

**Files affected**:
- `functions/src/chat/fl/provider.ts`: the step before the request is saved.
- `functions/src/chat/fl/packet.ts`: `unsaved_answers` in `context` when given.
- `functions/src/chat/fl/schemas/`: REPORT-214's vendored context schema gains `unsaved_answers`, from `ap-context-attention-schema` (its only difference).
- `functions/src/chat/fl/constants.ts` and `constants.test.ts`: `FL_ATTENTION_RELEASES: readonly string[] = ["ap-learn-attention-v1", "ap-learn-task-reference-v1"]`, the one list of releases that take `unsaved_answers` (R35), and `FL_ATTENTION_WAIT_MS = 3_000`, with `FL_TURN_BUDGET_MS + FL_ATTENTION_WAIT_MS < AP_REPLY_TIMEOUT_MS` and `FL_TURN_BUDGET_MS - FL_CHAT_TIMEOUT_MS + FL_ATTENTION_WAIT_MS < FL_LEASE_WAIT_MS` (the wait comes before the chat's lease, whose deadline REPORT-214 checks in the transaction that takes it; a turn past it sends nothing and records REPORT-214's `SESSION_BUSY` delivery, `retryable`, which a typed turn offers as Retry and a quiet turn settles: the chain leaves 21 of the 22 seconds).

**Estimated diff size**: ~180 lines (about 60 of code)

Before REPORT-214 saves the request: when `FL_ATTENTION_RELEASES` includes the activity's record's `contentRelease` and an upload switch is on (and, past R27's limit while `current`, after R27's re-read has queued every saved answer as `restored`), `uploadOnce` with `deadline` `FL_ATTENTION_WAIT_MS` from now, unless the drain has already uploaded; `uploadOnce` itself skips the send when the last upload was less than 5 seconds ago or uploads are refused. Its lease wait and its call's timeout are both cut to the deadline, so the step never takes longer than 3 seconds; a call cut short keeps its batch for the next upload, under the same key. The answer signals still waiting for this session (in the queue or the saved batch) become `unsaved_answers` by §8's rules (1 to 20, newest first, whole texts of 1 to 4,000 characters, none holding `[--…--]`, none whose text hash is in `screened[questionId]`, at most 16,384 bytes, `saved_before_ms` capped at one day); an empty list is left out. `prompt` stays `doc.text` trimmed, as REPORT-214 builds it.

Tests (stub): an `answer` doc written before a `user` doc is uploaded before the chat and the chat body has no `unsaved_answers` when the receipt comes at once; with the stub holding the receipt for 5 seconds, the chat goes out after 3 with one item, as `05-press-help-after-edit-tutor-request`'s `context.unsaved_answers`, and the next request, after the receipt, carries none (`06-upload-acknowledged-afterwards`); with an upload 2 seconds before the turn, the chat goes out with no upload and the list, without waiting; a restore of 26 answers followed at once by a typed turn uploads one batch of 8 and lists the rest (at most 20, newest first); a session prepared on `ap-learn-task-reference-v1` sends the list and one prepared on `ap-learn-contract-sanity-20261203` does not (both with the receipt held past 3 seconds and one changed answer waiting); an answer holding `[--two words--]` is left out of the list; the chat body's `prompt` equals the typed text when answers were saved (Jira: never added to `prompt`); the built context with the list validates against the updated schema.

- **As built.**
  - **Where.** `unsavedFor` in `provider.ts` runs in `buildBody`, so the step comes before every new request body (typed, interactive, event, and the quiet unit moved to a new session), never before a saved request's resend. It needs the turn's record to name the session the body is for, its `contentRelease` in `FL_ATTENTION_RELEASES`, and either of the turn's entry's switches on. A record past R27's limit has its saved answers read again first, through `activity-switch.ts`'s `rereadAnswers`, so the upload sends them as `restored`.
  - **One upload per drain.** The provider keeps, per conversation, when it last tried an upload, and `ChatTurn` carries `drainStartedAt`, the start `atIdle` is given. The pre-request upload and the idle upload are each skipped when the last try is at or after the drain's start, so a turn's upload is the drain's one upload even when the chat outlasts the 5-second spacing, a turn after an idle upload in the same invocation makes none, and a quiet unit moved to a new session builds its second body with no second upload and lists what waits.
  - **The list.** `unsavedAnswers` in `attention-upload.ts` reads the session's queued and saved-batch `answer_saved` signals still allowed by their entry's switches, keeps each question's newest save (save time is `occurred_at` less the signal's `saved_before_ms`, so a restored answer counts from its stored write), and lists them newest first. A question whose newest save was cut for its signal (`over_length`: over 4,000 characters, a `[--…--]` tag or a control character) or whose hash a receipt named `screened` is left out, never replaced by an older save. Items stop at 20; one that would take the list over 16,384 bytes is skipped and smaller older ones still go. `saved_before_ms` is capped at 86,400,000. The count and the cap are read from the vendored schema in `validate.ts`.
  - **Context size.** `contextBytes` leaves `unsaved_answers` out, and `validateContext` checks the list's 16,384 bytes on its own, so `fitToBytes` no longer drops answers.
  - **Schema.** `schemas/ap.context.v1.schema.json` is replaced by `ap-context-attention-schema` from ForeverLearning's knowledge release; its sha256 matches the published one, and `schemas/README.md` records the source and hash.
  - **Tests.** `attention-request.emulator.test.ts` (sessions prepared on a scripted `content_release`) covers the spec's list, plus the re-read before a request past R27's limit, the upload lease held past the wait (no upload, the list, no delivery), the drain's one upload when the chat outlasts the spacing and when an idle upload came first, both switches off, and `unsavedAnswers` directly: newest save of a question across the queue and the saved batch, cleared answers, screened and over-length answers, a disallowed entry, the 20 items, the 16,384 bytes and the one-day cap.

---

### Docs

**Summary**: R21.

**Files affected**:
- `functions/README.md`: new sections and updated ones.

**Estimated diff size**: ~170 lines

- **Interactive turns:** the `interactive` kind, its fields and the `interactive` map with `contextJson` (also on `user` docs), the reply routed by `sourceMessageId`, OpenAI's `TEXT_REQUIRED` reply, R9a's error reply for a turn answered in the interactive, and R9b's move to an open session for a quiet turn that finds its session closed.
- **Interactive context:** F1 to F7 for interactive authors, with WM-72's context and its snapshot as the worked example, and the advice to put what matters at the top.
- **Directives:** the `highlights` fields and `tours`, `receiptStepId`, and that anything the interactive did not declare is dropped.
- **Event turns:** the `observation` map, `runId`, `completeness` and the log's `interactive` map, quiet failures and `/recover`, R17c's later checks (the `eventChecks` record, the `stale` release, the session-wide `409`, the `[fl] event recovery` log lines, and the rare stuck session ForeverLearning clears by hand until its next release), one event turn per run (`eventRuns` on the session doc), the `eventTurns` entry setting (off when absent, on for the dev 855, 856, 767 and 768 entries, never returned by `matchAssistant`), what is sent, the no-reply outcomes, and that ForeverLearning alone decides cadence.
- **Fetch host:** every unit fetches from its own doc's `activityUrl`; `AUTHORING_HOST` only for docs without one.
- **The log buffer:** forwarded logs kept as events for the next turn, what each event carries, the 12-event fold and its order (setting changes first, a run's own event last), what an event turn counts in `dropped`, and `unknown_periods: true` on turns without an observation.
- **Sessions per activity:** the class doc's `activities` records and the conversation's `current`, when a session is prepared, ended or discarded (and that closes wait for a turn's commit and for their session's signals), the 409 resend, the preparation limits and R27's 27 days; "Class session and lease" rewritten to match.
- **Attention:** the two switches and `matchAssistant`'s new `uploadInteractiveState` key, the `answer` kind AP-157 writes and how the drain handles it, which signals come from which docs and Wildfire logs (R31's table), saved answers (the restore read at a session's start, `restoredAt`, hashes from receipts), the queue and its `expireAt`, the upload lease, when uploads happen (at most once per drain, 5 seconds apart, at idle or before a tutor request, with no timer; a drain less than 5 seconds after the last upload skips its upload rather than wait, and what that leaves waiting when a student stops), batching and retries, the safety record, the 3-second wait and `unsaved_answers`, that nothing is uploaded with the switches off, and that production stays off for real students until agreed.
- **Configuration:** `FL_MEMORY_KEY` (set in both projects before the deploy that declares it: `firebase functions:secrets:set FL_MEMORY_KEY --project <project>`), `FL_MEMORY_ASSIGNMENT_ID` and `FL_ATTENTION_RETENTION_DAYS` beside REPORT-214's params; "Deploying the chat tutor" gains the new secret and notes that the `expireAt` TTL policies on `attentionQueue` and `attentionBatches` come from `firestore.indexes.json`, so the indexes deploy goes before the first functions deploy that queues signals.
- **REPORT-214's sentences this story makes false** (R21), each rewritten in place:
  - "ForeverLearning" paragraph: "one `user` turn per invocation (`maxTurnsPerDrain: 1`)" becomes "one counted turn per invocation, a `user`, `interactive` or event turn (`maxTurnsPerDrain: 1`), with the log and `answer` units before the next counted turn handled in the same invocation".
  - Same paragraph: "Log docs are taken in without a call: every turn sends an empty between-turn interval with `unknown_periods: true`, since ForeverLearning's automatic event help stays off until its attention path is in place." becomes "Log docs are taken in without a call and kept as events for the next turn (see The log buffer): every turn sends them as its between-turn interval, with `unknown_periods: true` except on an event turn, which sends its triggering log's completeness."
  - Same paragraph: "Saved answers are not sent either: ForeverLearning will take activity and saved answers as they happen through that path, and until it is enabled asks integrators not to batch them into turns." becomes "Activity and saved answers reach ForeverLearning as Attention uploads (see Attention), never in `prompt`; answers no receipt covers before a tutor request go in `context.unsaved_answers`."
  - Same paragraph: "Every turn sends `interactive_context: null` and `feedback_context: []`, so ForeverLearning sends no directives until REPORT-216 sends interactive context." becomes "A turn whose doc has an `interactive` map sends `interactive_context` and `feedback_context` from it, any other turn `null` and `[]`, and a reply keeps only the directives that name targets and operations the turn advertised (see Interactive context and Directives)."
  - "Delivery and recovery": "or moves to the class's open session (`new_session` on `closed`)" becomes "or moves to the activity's open session, preparing one if needed (`new_session` on `closed`)".
  - "Receipts": "The rules do not yet let a learner write `dismissed` (the receipt status list in `chatLearnerKindOk`, `../firestore.rules`); AP-157, the Activity Player's tour work, adds it there by addition, and the relay already handles it." becomes "The rules let a learner write `dismissed` (the receipt status list in `chatLearnerKindOk`, `../firestore.rules`) for the Activity Player's tour dismissal, and the relay handles it."
  - "Left to other stories": the first sentence ("REPORT-216 adds event and interactive turns ...") is deleted, since those are now described above, and "The client does not end sessions (`POST /v1/sessions/{id}/end`), since a session closes when the next session's first turn closes it, and does not look requests up (`GET /v1/requests/{request_id}`), since a lost reply is recovered by the same-key resend." becomes "The client ends or discards an activity's session when the student moves to another activity (see Sessions per activity), and looks a request up with `GET /v1/requests/{request_id}` only for an event turn whose `/recover` answers `committed`; a typed turn's lost reply is still recovered by the same-key resend." The sentence on AP-157 acting on directives and tours stays.
- "matchAssistant" and the drain's description of unit kinds and the turn cap are updated where they are defined: the response's new `uploadInteractiveState`, `eventTurns` kept private, and the cap counting `interactive` and event turns.
- The error code table gains `TEXT_REQUIRED`; the assistant entry table gains `eventTurns`, `uploadInteractiveLogs` and `uploadInteractiveState`; the receipt statuses gain `dismissed`.
- **As built.** The "Receipts" sentence on `dismissed` and the receipt statuses were already rewritten with the rules step. The "Left to other stories" rewrite drops "still" from "a typed turn's lost reply is still recovered". "Configuration" also corrects its sentence calling dev's `FL_ASSIGNMENT_ID` empty, since `.env.report-service-dev` sets it. The interactive context rules are written out as seven numbered rules, with a Hazbot context as the worked example, and the Attention section has a table of signals by source. Sentences outside the step's list that the branch made false are corrected too: the class session in "Provider seam", the error table's `user`-only rows, `SESSION_CLOSED` and `SESSION_BUSY`, the 100-unit limit, the result fetch's timeout and the `409` in progress. "Left to other stories" names the Activity Player rather than AP-157 and says a chat-answered interactive turn's lost reply is resent too, and "Locally" adds `FL_MEMORY_KEY=stub`. The ForeverLearning paragraph's log sentence says a log may prepare its activity's session rather than "taken in without a call". The production deploy checklist deploys a changed `firestore.indexes.json` (a composite index or a TTL policy) or `firestore.rules` before the functions. The prescribed sentence on ending sessions and looking requests up sits at the end of "Delivery and recovery", leaving "Left to other stories" with only the Activity Player's part. The error section's sentence on a drain that leaves an error in place also excepts a settled quiet turn, and `INTERNAL_ERROR` no longer names the turn limit, which hands off to a wake. The same sentence names every committed unit, logs and answers included, as clearing an error. "Staging pages" says Attention signals and `unsaved_answers` carry the translated ids too, and the dev deploy checklist deploys a changed `firestore.indexes.json` or `firestore.rules` before the functions, as production's does.

### Whole-branch pass

**Summary**: the branch compared with every requirement, and gaps closed.

- **Gaps closed.** A refused `/recover`, or a refused resend after `recoverable`, ends the turn as R17's failure with no later check (R17a). A later check answered `suppressed`, by `/recover` or by its resend's receipt, unmarks the request, so `EventCheck` carries the record key and `Idempotency-Key` (R25). `reserveTurn` treats an unused session past its `expires_at` as closed (R24). `beforeTurn`'s uncoded errors are `PROVIDER_ERROR` (R9a). A close refused with a 4xx other than a 409 is dropped rather than kept for every drain. A receipt stores only the safety block's `level`, `source` and `crisis_resources` (R36). From the final review: an `interactive` doc's text is capped at 4,000 characters (R1); an event turn whose committed reply fails `ap.response.v1` records a later check (R17c); a quiet turn answered but not saved keeps its logs' Attention signals; an `answer` doc prepares a session only when its entry would take the answer, the Memory key included (R37); a lost event chat whose identical resend is refused at the door, whatever id the refusal names, leaves its check in resend form (R17c); a batch takes a signal's newest 50 sources; an event reply whose display part does not parse is released by its check like one that fails `ap.response.v1` (R17c); an event turn reads `acceptedLogs` after its pre-turn upload and builds its interval for the session it is sent on, the unit's logs included (R16); an event turn sent after a check starts its lease waits then; a new session's restored answers are queued right after `activity_opened`, by a queue order separate from the signals' dates (R30); an event turn answered with a receipt other than `suppressed` goes through `/recover` and its later check as an unknown outcome (R17a); a same-key resend refused at the door leaves its request counted, since its first send may have landed (R25); a later check's resend answered with a receipt releases it on `committed`, moves to its `/recover` form on `in_progress`, `recoverable` or `claimed`, and ends only on a final status (R17c); every call of an event turn ends by its limit, its lease waits 5 seconds before it, `/recover` skipped for a later check when less than 5 seconds are left (R17a); the restore read drops a question whose newest save is emptied (R30); a resend as `restored` has actor `system` (R34); a log joins `acceptedLogs` only once every signal made from it is accepted, and one with a signal dropped by a receipt or a `400` rebuild goes to `droppedLogs` and is never accepted (R16); a later check's resend that names its request and is then unconfirmed moves the check to its `/recover` form under that id, and a 2xx chat answer with no body keeps the id its header gave (R17c); an event turn that is the first on a new session is built from the buffer already switched to it, so its accepted logs leave the buffer (R15a); a failed hand-off fails the drain instead of settling the quiet head unit, a quiet turn of either provider whose reply commit fails is settled quietly (R9a), and an answer whose `question_id` is over 64 characters is logged and neither queued nor restored (R31); a focused pass over event turns across session changes made a failed or pending event turn keep the buffer its last body was built from (on the new session when it moved), gave a log on an activity with no session yet a buffer of no session that the activity's next session takes, kept an event turn's resent body from carrying its own logs past its `to_revision`, and runs the pre-send check only for the session the event turn will be sent on (R15a, R17).
- **As built.** Departures from the requirements, accepted:
  - With no entry's switch on, signals queued under a switched-off entry are never sent and go by their `expireAt` (at most 26 hours) rather than at once, since no batch is built (R37).
  - A batch is built from the oldest queue doc's session; when every signal of that session is expired or switched off they are deleted, and the next drain uploads the next session's.
  - A `429` with neither `Retry-After` nor `retry_after_seconds` sets no wait of its own.
  - The re-read of an activity's saved answers before a tutor request runs before the 3-second upload deadline starts.
  - `answer` docs skipped because the switch is off, the activity has no open session or the place is refused are not logged (R28b logs the page and question cases).
  - A second `409 REQUEST_IN_PROGRESS` on an event turn whose `request_id` is known records a `/recover` check rather than an identical-resend check.
  - A check's `turnAt` is the turn's start on the in-turn path and the log's `createdAt` for a turn a dead drain lost.
  - A check's release ends on any refusal except `409 REQUEST_IN_PROGRESS`, a 408 and a 429, not only the 403s and 400 R17c names.
  - A second preparation that answers `closed` fails the preparation.
  - A close's kind is decided when it is sent while the record still names its session, and is the kind recorded with the close once the record names a newer one.
  - F6's dropped count includes leaves F1 drops as duplicate paths.
  - `WindUpdated` makes `wind_direction` from `data.direction` as well as `angle`.
  - The `model_url` cap counts UTF-16 code units.
  - When the queue is trimmed to 1,000 signals after a refusal, a log whose signals fall on both sides of the cut can count as accepted once its remaining signal is.
  - The signal memory sits at the class doc's top-level `attention.memory.<recordKey>`, outside `providerState`, and is never deleted.
  - An event turn's 110 seconds count from the start of the drain that sends it, not the turn's own start, so the drain's earlier work counts against it and the function's 120-second timeout holds (R17a).
  - An upload whose lease is taken with less than a second left (`FL_UPLOAD_MIN_CALL_MS`) sends nothing and leaves its signals queued.
  - Closes are never sent before a turn: the turn's longest run (a whole lease wait, then a whole chat, 72 seconds) leaves no room in the Activity Player's 75-second wait, so closes go after the turn commits and the provider has no `beforeTurn` hook (R25).
  - An `interactive_id` of the form `__name__`, which Firestore refuses as a field name, starts no event run and is never recorded in `eventRuns`, as an empty one is.

## Open Questions

<!-- Implementation-focused questions only. Requirements questions go in requirements.md. -->

### RESOLVED: Judgment call: route before extracting, so only event-enabled conversations cut log runs at an observation
**Options considered**:
- A) Route `pending[0]` first and pass `endsAfter` only when events are on (as planned).
- B) Always end a log run after a completed observation.

**Decision**: A. AP-157 writes observations whatever the provider, and B would add one billed OpenAI log turn per completed run on every OpenAI conversation with an open panel; R18 says an observation changes nothing there.

### RESOLVED: Judgment call: the packet parts live in their own module, not inside REPORT-214's provider
**Options considered**:
- A) `interactive-packet.ts`, pure and tested alone, called by the provider (as planned).
- B) Write them into REPORT-214's packet builder.

**Decision**: A. The provider is not specced yet, so pure functions with their own tests keep this story's logic reviewable and testable whatever shape REPORT-214 lands in; the provider change is then a handful of calls.

### RESOLVED: Low confidence: what REPORT-214's provider exposes
**Context**: The last code step needs five things from REPORT-214 (its "What this step needs" paragraph). All five follow from REPORT-214's Jira, but its spec is being written in parallel, so names and seams may differ.
**Options considered**:
- A) Keep the step as written and adapt to REPORT-214's names at build time.
- B) Send the five needs to REPORT-214's spec now, so it provides them.

**Decision**: B (resolved without needing a decision): posted to the ForeverLearning stream's general channel on 2026-12-04 with the reply-doc directive shape, which REPORT-214's receipt relay reads. The step still names the parts by role, so a different name in REPORT-214's spec changes only call sites.

## Self-Review

Roles: Senior Engineer, Commit reviewer, Test writer, Operator, Security Engineer. Each finding below was checked against the current code, REPORT-213's implementation spec and, where it said so, a throwaway run.

### Senior Engineer

#### RESOLVED: the event's `occurredAt` threw on a numeric `createdAt`
The plan read `createdAt.toDate()`. REPORT-213's rules accept a timestamp, an int or a float, and a throwaway write through the admin SDK against the Firestore emulator read an int `createdAt` back as a `number` with no `toDate`, so an event turn on such a doc would throw. The Activity Player writes a server timestamp, so this would hit only other writers. Fixed: `createdAtDate` in the drain, with its own test and a drain case on an int `createdAt`.

#### RESOLVED: routing `pending[0]` before REPORT-213's owner check could route by a doc the drain then skips
REPORT-213 walks the head of `pending` past docs that fail the owner check before `extractUnit`. Routing before that walk would read a doc that never reaches a unit. Fixed: the drain routes after the walk, so `pending[0]` is the unit's first doc.

#### RESOLVED: `interactiveParts` and `turnTrigger` read fields off a snapshot
Both read `doc.interactive` and `doc.text`, which a `QueryDocumentSnapshot` does not have. Fixed: the provider passes `turn.unit.docs[0].data()`.

The same probe confirmed that the admin SDK returns nested maps, and maps inside lists, as objects whose prototype is `Object.prototype`, and a `Timestamp` and a `GeoPoint` as class instances, so `isPlainMap` walks the first and skips the second as F1 says.


### Contract consumer (AP-157)

#### RESOLVED: the fields disagreed with AP-157's proposed C12
AP-157's spec proposed a `user` doc with `origin`, a context map replaced by a `contextJson` string, `runId` beside the observation, and a `completedRun` flag that stays true until the next run change. The requirements' Technical Notes record which names this story took and why. In this plan: the rules check `contextJson`, the top-level `targetId` and `runId`, and `dismissed`; `parseContext` feeds the flattening; `declaredTargetIds` reads each entry's `id`; and the drain records `eventRuns` on the session doc so a run starts one event turn. A throwaway compile of the revised module with the functions' TypeScript (4.9.5, ES2017 target) refused `Object.fromEntries`, so the snapshot uses `Object.defineProperty`. The same run kept a `__proto__` key as an ordinary key with the prototype intact, and flattened arrays inside arrays.

### Contract consumer (ForeverLearning's API), second pass

Checked against the Dec 4 package (`contracts/ap/schemas/`, `ap-integration.md`), the probe captures and REPORT-214's spec.

#### RESOLVED: a suppressed opportunity would have been read as a lost stream
Probe p3.1's capture shows `POST /v1/chat` answering a suppressed `system_event` with 200, `Content-Type: application/json` and an `ap.opportunity_receipt.v1` body, while REPORT-214's `chat` reports any answer without `metadata` and the stream's receipts as `unconfirmed`. The plan also cited "REPORT-214's vendored schema" for the receipt, but REPORT-214 vendors only the context, response, delivery-request and delivery-receipt schemas. Fixed: this step vendors `ap.opportunity-receipt.v1.schema.json` and `chat` returns a validated receipt for a 2xx JSON answer, with client tests.

#### RESOLVED: a suppressed opportunity kept its interval and its reservation
The receipt carries `accepted_activity` (the probes' suppressed receipts each advanced it) and `ap-integration.md` says to advance from the accepted interval only, but the plan returned only `reply: null`; and a reservation left behind is met by the next unit's `reserve` as a damaged one, which REPORT-214 records as `blocked`, holding the student's next message until they continue past it. Fixed: a suppressed receipt, from `chat` or `/recover`, accepts its interval and deletes the reservation (R17, R19).

#### RESOLVED: the observation's revision was given again to the next log
The observation takes `nextCursor` but was kept out of the buffer, so after ForeverLearning accepted `to_revision` `n` the buffer had `fromRevision` `n` and the next log also got cursor `n`, which ForeverLearning's gate refuses (cursors strictly above `from_revision`). Fixed: the saved buffer's `nextCursor` moves past the observation on every outcome (R16).

#### RESOLVED: a full buffer plus the observation made 13 events
`ap.context.v1` caps `events` at 12 (`maxItems`), the buffer keeps up to 12, and its folding runs in `addLogs`, before the observation exists, so the packet failed validation as `CONTEXT_INVALID`. Fixed: the packet's oldest event is folded into `coalesced` before the observation is appended, with a schema test at 12 buffered logs.

### Senior Engineer, second pass

#### RESOLVED: a failed event turn lost the unit's logs
R17 keeps a failed event turn's logs for the next turn, but the provider adds them to the buffer only in the state it returns, and a failure returns none while `settleQuietly` moves the cursor past them. Fixed: `DeliveryFailure`, `PermanentUnitError` and `ChatTurnError` each carry an optional `turnState`, set on every event-turn failure whatever its type, which `settleQuietly` saves (Doug, 2026-12-04, after a cross-spec review found the non-delivery errors lost the logs).

#### RESOLVED: a permanent error on an event turn settled the conversation to `error`
The drain's skip branch (`drain.ts:319-334`, kept by REPORT-213) records the message and settles the conversation to `error` when the skip is the drain's last outcome, so a `CONTEXT_INVALID` or `CATALOG_MISMATCH` on an event turn showed the student an error for help they never asked for, against R17. Fixed: event turns are logged and stepped over without the skip's error fields.

#### RESOLVED: a completed log without a string `interactive_id` wedged the queue
`interactive_id` is listed for log docs with no type check (REPORT-213 B1), and `startsEvent` keyed `eventRuns` by `String(… ?? "")`. A throwaway write against the Firestore emulator (deleted after) showed `set({eventRuns: {"": …}}, {merge: true})` throwing ("Element at index 0 should not be an empty string") in a batch too, so the commit would fail on every retry. The same run confirmed that the session write and the `eventRuns` merge commit together in one batch and that an id holding `.` stays one key. Fixed: such a log starts no event turn (R15), with a drain test.

#### RESOLVED: the plan assumed REPORT-214's `buildContext` took the trigger and interactive parts
REPORT-214's `ContextInput` is `{catalog, activity, page, doc, trace, between}` and builds R15's chat trigger and R17's `null` and `[]` itself. Fixed: `fl/packet.ts` is in this step's files, with the three inputs added as optional fields whose defaults keep REPORT-214's tests unchanged.

#### RESOLVED: a permanent error on a `replyTo: "interactive"` turn shows the chat panel's error
R9a quiets only delivery failures, so a `PermanentUnitError` on a Hazbot turn (`CATALOG_MISMATCH`, `CONTEXT_INVALID`, `PAGE_NOT_FOUND`) still settles the conversation to `error`: the interactive falls back (AP-157 R12 maps a parent error to `failed`), but the panel shows an error for a press it never saw, which is what R6's judgment call avoids for OpenAI. Rare, since AP-157 sends no turn off `pageIds` and the packet is small. Options: A) leave it (rare, and the interactive already falls back); B) extend R9a to permanent errors on `replyTo: "interactive"` turns: an error reply with the code and no skip error. Decision: B (Doug, 2026-12-04). R9a now covers every error on these turns, transient ones included, since REPORT-214's `PROVIDER_ERROR` from session preparation is a `ChatTurnError` that would otherwise show the same banner and hold the queue.

### Test writer, second pass

#### RESOLVED: the `matchAssistant` assertion counted keys that depend on `pageIds`
"Exactly the six C9 keys" holds only for an entry with `pageIds` (`assistantSettings` adds it only when set, REPORT-213), so the test failed for the other entry. It now compares the settings of an entry with and without `eventTurns`, which fails only if the setting leaks.

### Commit reviewer, second pass

#### RESOLVED: a second copy of activity 14384's JSON
The packet tests vendored a trimmed page 164319 while REPORT-214 commits the whole production activity as `fl/__fixtures__/activity-14384.json` for its own packet tests. They now read REPORT-214's file.

### Scope guard, second pass

No drift survived. Every requirement traces to the Jira, the 2026-12-04 decisions, ForeverLearning's contract or the code; this pass's fixes add no behavior a source does not ask for (R17's interval and R16's revisions come from `ap-integration.md` and Terry's gate, R15's id check keeps the one-turn-per-run rule from wedging the queue).

### Third pass (2026-12-14, Attention and sessions per activity)

Roles: Senior Engineer, Commit reviewer, Operator, Test writer. Each finding was checked against REPORT-214's code (read-only) or a throwaway run before it was written.

#### RESOLVED: the event step used `openActivitySession` from a later step
The sessions step came after the buffer and event steps that call it, and its own tests used the stub's end and discard routes and `FL_ATTENTION_WAIT_MS` from later steps. The sessions step now comes before the buffer step and the ForeverLearning event step, with its stub routes; the constant's test moved to the step that defines it.

#### RESOLVED: ends and discards were never sent with the upload switches off
Closes were sent only where uploads ran. `sendCloses` now runs on every drain, whatever the switches.

#### RESOLVED: the 3-second wait could push a turn past REPORT-214's lease deadline
A throwaway run of REPORT-214's constants: fetch, prepare and catalog take 18 of the 22 seconds before the lease deadline, after which REPORT-214's chat lease refuses the turn as `SESSION_BUSY`; one 5-second upload call makes 23. Each pre-request upload call is now cut to what remains of the 3 seconds, and `constants.test.ts` asserts the chain against `FL_LEASE_WAIT_MS`.

#### RESOLVED: `new_session` would meet the closed session again
REPORT-214's `recover` drops `state.sessionId`; with `state.sessions` it dropped nothing, so the held turn hit the closed check again. It now drops the held message's activity's entry.

#### RESOLVED: R26 could not tell the preparation refusals apart
REPORT-214's `FlRequestError` keeps only the HTTP status, and a `429` is also a plain rate limit. It now carries the body's `code`.

#### RESOLVED: smaller gaps
A quiet unit's "answered but not saved" commit path still recorded a delivery; several saves of one question were not merged; the `sim_run` test asserted the resume-shortened duration R31 now corrects.

### Fourth pass (2026-12-14, the Attention upload design Doug approved)

Saved answers come from AP-157's `answer` docs and one restore read per session, and uploads ride on the drain with no timer. Checked against REPORT-214's `drain.ts`, `fl/lease.ts` and `fl/constants.ts`, the Activity Player's `createOrUpdateAnswer` and `answersQuestionIdToRefId`, `firestore.indexes.json` and the guide.

#### RESOLVED: the queue was used by the step before the one that defined it
The saved answers step queues signals and compares with waiting ones. The queue now has its own step before it; the uploads step comes after both.

#### RESOLVED: an idle upload or a close could run past the function timeout
After an event turn's 110 seconds, an upload and a close would pass 120. Both are skipped when what remains of `FL_EVENT_TURN_DEADLINE_MS` is under their call's timeout, and wait for the next drain.

#### RESOLVED: a restored answer's `saved_before_ms` had no server-side save time
AP's `created` is the browser's clock at one-second resolution. The answer doc's `updateTime` is used instead.


### Fifth pass (2026-12-14, the week's cross-review)

- The plan now builds what AP-157 needs first (rules, `uploadInteractiveState`, interactive turns and replies, directives) on REPORT-214's class session; the seam and ForeverLearning steps were split so event turns, sessions per activity and Attention follow.
- The idle upload no longer waits out the 5 seconds: a drain too soon after the last upload skips it (R33).
- The docs step lists the REPORT-214 README sentences this story makes false.
- `eventTurns` is on for the dev 767 and 768 entries too (Doug, 2026-12-14).
- `ApCatalogPage` is widened with `target_ids` and `operations`, which the interactive step reads.
- The list of Jira sentences to change was removed: the Jira matches, including the completeness wording and R17c's later check, both in its Event turns bullet since 2026-12-15.

### External review (Codex, 2026-12-15)

Codex reviewed both specs against `a1851f0f` and raised 26 findings. Each was checked against the code; the fixes are in the steps above.
1. R17c read `context.page_visit_id`; the packet has it under `activity_context`. Fixed, with the binding test fed a real built body.
2. A dead drain or a failed reply commit lost the check and the unit's logs. Fixed: the pending delivery saves the buffer, and the fence and commit paths record the check. An outcome lost before any `request_id` is resent identically under its key, as ForeverLearning's docs say; a lost event that never committed holds no automatic help, since receipts are refused for an uncommitted turn.
3. Lease and deadline budgets. Fixed: `/recover` and its resend take `oneMoreTry`, the preparation-limit discard runs under the held lease only when two calls fit, and R17c's release takes the invocation's deadline with one call per check.
4. An activity reached through two offerings of one class (on its own and in a sequence, or in two sequences) would have shared a session either offering's conversation could close. Fixed by keying records by offering and activity (R23), which for a single-activity offering names the same thing as the activity; a close's kind is decided when it is sent, and it waits on the saved batch as well as the queue.
5. `providerStateFor` resets a provider's state on an entry change, losing `current`. Fixed: `activityCurrent` is a session-doc field, the switch runs after a move to OpenAI, and openness is read against the previous `current` (R27).
6. The first upload's signals committed after the pre-request upload. Fixed: written in their own transaction with a `firstUploadQueued` marker; R27 counts from the re-read.
7. A reverted answer was skipped against an older version. Fixed: compared with the newest version held; the restore and a later save share one queue doc; `:r` resends happen once; `restoredAt` compared as Timestamps.
8. The restore query did not check `platform_id` and `context_id`. Fixed.
9. The 24,576-byte context limit was not budgeted. Fixed: `fitToBytes` folds more events; `unsaved_answers` has its own 16,384 bytes.
10. Run classification and partial acceptance. Fixed: run first; a log counts as accepted only when all its signals were; `page_opened` covers no log; the caps can only overcount `dropped`.
11. `/recover` validation, check identity and the `stale` retry rule. Fixed: `{status}` parsed apart from the suppressed receipt, checks keyed by session and claimed, `committed` saved before the receipts, and `stale` retried on 408, 429 and 5xx.
12. Queue writes could not go through `serverDocs`. Fixed: `TurnResult.classWrites`, merge writes with `arrayUnion`, no reads.
13. Unbounded folds, cleared on partial acceptance. Fixed: folds carry their revision, capped at 200 with the overflow counted in `dropped`. Not changed: `tutorRequests`, hashes and closes are bounded by a session's life and the turn cap, and restore writes by the 26-answer activity.
14. The provider lacked the catalog page, the validated packet and question translation. Fixed: `catalogPlace` lifted out of `buildContext`, `ReplyParts.packet`, resend targets from the saved body, `catalogTaskId`, and a content and catalog load for restores started by logs or answers.
15. Quiet units failing before `processTurn`, and recovery controls before the fence. Fixed.
16. Maintenance missed by drains that return early. Fixed for held drains; a handed-off drain's wake reaches `atIdle`, so nothing else changed.
17. `answer` docs trusted the client's page and type. Fixed: checked against the entry, `pageIds`, the question type and its catalog placement.
18. An old saved batch was resent past 24 hours. Fixed: rebuilt without the expired signals under a new key.
19. Switched-off entries and `screened` answers. Fixed: queue docs carry their entry, and `screened` hashes are kept per question.
20. Mark, renew and lease boundaries, a close's 409, and R9b's resend after a stream refusal. Fixed: the mark is in `reserve`'s transaction, `renewKey` swaps it, the discard is nested under the held lease, `end` and `discard` return `in_progress`, and R9b resends only after a refusal at the door.
21. The receipt `component` limit of 64 is below the directive id's 128. Fixed in R3a. Not changed: a chat-surface interactive reply binds by the packet's own `delivery.interactive_id` (R12b), which is ForeverLearning's rule whatever the surface.
22. Page 164310 belongs to activity 14383; the harness has no clock; the 20-log test needs a last drain. Fixed.
23. The cap test's unit boundary and the fold fixture's priority. Fixed, with a whole-request test for an unlisted target and R9b excluded from the "no new key" assertion.
24. Ids over 128 characters, and bare ids in queue keys. Fixed (hashed ids, session-prefixed keys). Not changed: the last-run dedupe per interactive; an out-of-order older run from a second tab is left to ForeverLearning's per-run limit.
25. The first six steps would turn uploads on before the backend handled them. Fixed: the switches are seeded on in the uploads step.
26. R14's "response is unchanged" and the docs' stale sections. Fixed. F6's operational log is kept as written; it changes no behavior.
