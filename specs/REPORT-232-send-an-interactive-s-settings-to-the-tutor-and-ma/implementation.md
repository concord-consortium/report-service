# Implementation Plan: Send an interactive's settings to the tutor and mark tutor-suggested changes as the system's

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-232
**Requirements Spec**: [requirements.md](requirements.md)
**Status**: **In Development**

The plan follows the requirements' resolved questions: declarations arrive as the `interactive` map's `actionsJson`, a kept change request is written as the reply doc's `changeRequests` list, and an outcome record is a `log` doc whose `data` holds the event's own fields. A catalog answer without `accepts` falls back to `FL_ATTENTION_RELEASES`.

Run the unit tests with `source ~/.nvm/nvm.sh && nvm exec 22 npx jest src/chat` in `functions/`; emulator tests and rules tests as `npm run test:emulator` and the `tests/` command in the repo's notes.

## Implementation Plan

### Take ForeverLearning's setting-change schemas and examples

**Summary**: The contract's two schemas replace report-service's copies, keeping report-service's `unsaved_answers` section, and the contract's examples become fixtures. On its own this changes nothing a student sees: no context declares settings yet, and a `set` or `do` directive now passes the reply check and is then dropped as not advertised, as an unknown target is today.

**Files affected**:
- `functions/src/chat/fl/schemas/ap.response.v1.schema.json`: the contract's file, byte for byte.
- `functions/src/chat/fl/schemas/ap.context.v1.schema.json`: the contract's file with today's `properties.unsaved_answers` block put back as the last entry of `properties`, unchanged.
- `functions/src/chat/fl/__fixtures__/setting-changes/`: `catalog-answer.synthetic.json`, `place-spark.synthetic.json`, `set-wind-speed.synthetic.json`, unchanged from the contract's `examples/`.
- `functions/src/chat/fl/__fixtures__/synthetic/set-reply.sse`, `do-reply.sse`: `replays/hosted-new-http-1.sse` with its display packet replaced by each example's `packet`, as `tour-reply.sse` was built.
- `functions/src/chat/fl/schemas/README.md`: the provenance line names the contract of 2026-12-24 (its context schema with today's `unsaved_answers` section kept), and the two files' sha256 rows are updated.
- `functions/src/chat/fl/__fixtures__/README.md`: a `setting-changes/` entry (the contract of 2026-12-24, its made-up ids never sent to a real session) and the two `.sse` files under `synthetic/`.
- `functions/src/chat/fl/validate.test.ts`, `functions/src/chat/fl/reply.test.ts`: tests below.

**Estimated diff size**: ~120 lines of code and tests, plus the schema and fixture files.

Checked with throwaway code: with the merged schemas in place, all 683 unit tests in `src/chat` passed unchanged, the examples' contexts and replies pass, and the contract's `discriminator` keyword is ignored by Ajv 6.12.6 while its `oneOf` still rejects an unknown `kind`.

Tests (each name says what it catches):
- `validate.test.ts`: "accepts both example contexts and their next contexts" (a schema left at today's copy refuses `settings`); "accepts each example reply" (today's reply schema refuses `set` and `do`); "still caps unsaved_answers from the schema" (`MAX_UNSAVED_ANSWERS` and `MAX_SAVED_BEFORE_MS` equal today's 20 and their maximum, so a merge that lost the section fails at import or here); "refuses a setting whose kind is not number, choice or toggle".
- `reply.test.ts`: "a reply with a set directive is not RESPONSE_INVALID" and the same for `do`, replaying the two `.sse` fixtures through `toReply`; each records the directive's `op`, `interactive_id` and `basis` for the receipt relay.

---

### Send the page's own guidance ids where the session accepts them

**Summary**: The session's `accepts` is read from its catalog, and where it lists `target_ids` the interactive's declared guidance ids go out directly instead of through the catalog filter.

**Files affected**:
- `functions/src/chat/fl/catalog.ts`: `accepts?: unknown` on `ApCatalog`; `Accepts`, `ACCEPTS_NONE`, `acceptsOf`.
- `functions/src/chat/interactive-packet.ts`: `interactiveParts` takes `accepts`; the declared-ids path; `left` on `InteractiveParts`.
- `functions/src/chat/fl/provider.ts`: `buildBody` passes `acceptsOf(catalog)` and logs `parts.left`.
- `functions/src/chat/interactive-packet.test.ts`, `functions/src/chat/fl/catalog.test.ts`: tests; existing `interactiveParts` calls pass `ACCEPTS_NONE`, and the `none` parts literal (line 134 today) gains `left: []`.
- `functions/README.md`: the Interactive context paragraph.

**Estimated diff size**: ~140 lines.

```ts
// catalog.ts
export interface ApCatalog {
  session_id?: string;
  // what the session takes from ap-learn-setting-changes-v1 on; absent from a catalog answer saved before that release
  accepts?: unknown;
  registry: { ... };
}

// Which of the release's additions a session takes, from its catalog's accepts.
export interface Accepts {
  settings: boolean;
  actions: boolean;
  targetIds: boolean;
}

export const ACCEPTS_NONE: Accepts = { settings: false, actions: false, targetIds: false };

export function acceptsOf(catalog: ApCatalog): Accepts {
  const list = Array.isArray(catalog.accepts) ? catalog.accepts : [];
  return { settings: list.includes("settings"), actions: list.includes("actions"), targetIds: list.includes("target_ids") };
}
```

```ts
// interactive-packet.ts
const MAX_TARGET_ID: number = interactiveContextProps.capabilities.properties.target_ids.items.maxLength;
// (the InteractiveContextSchema interface gains items: { maxLength: number } on target_ids)

export interface InteractiveParts {
  ...
  left: string[];                  // guidance ids and declarations left out, for the operational log
}

export function interactiveParts(map: any, page: Page, catalogPage: ApCatalogPage | null,
                                 catalogVersion: string, accepts: Accepts): InteractiveParts {
  ...
  const declared = declaredTargetIds(map.targets);
  const left: string[] = [];
  const targetIds = accepts.targetIds
    ? [...declared].filter(id => {
      const ok = id.length >= 1 && id.length <= MAX_TARGET_ID;
      if (!ok) {
        left.push(`guidance id ${JSON.stringify(id.slice(0, 80))}`);
      }
      return ok;
    }).slice(0, MAX_ADVERTISED_TARGETS)
    : stringList(catalogPage?.target_ids).filter(t => declared.has(t)).slice(0, MAX_ADVERTISED_TARGETS);
  ...
}
```

`declaredTargetIds` already returns a `Set`, so repeats go and the interactive's order is kept. In `buildBody`: `interactiveParts(doc.interactive, page, place.place.page, catalog.registry.registry_version, acceptsOf(catalog))`, and after the existing `dropped` warning, `if (parts.left.length > 0) console.warn(`[chat] left out of ${interactiveId}'s context in ${turn.conversation.parentPath}: ${parts.left.join("; ")}`)`.

Tests:
- `catalog.test.ts`: "acceptsOf reads each entry on its own" (a list with only `settings` gives `{settings: true, actions: false, targetIds: false}`, so a mutation that keys all three on one entry fails); "acceptsOf accepts nothing without a list" (missing, a string, an object).
- `interactive-packet.test.ts`: "sends every declared guidance id in the interactive's order when the session accepts target_ids" (with `not-in-catalog` declared, which today's filter drops); "keeps filtering through the catalog when it does not" (the same map with `ACCEPTS_NONE` gives today's catalog order, `["restart-button", "terrain-wind"]`, where the declared order is `terrain-wind`, `restart-button`, `not-in-catalog`); "caps declared ids at 16"; "leaves out an empty, an over-128-character and a repeated declared id, and names them in left" (the built context passes `validateContext`); "sends the catalog's operations only with a guidance id, as today".

README: in the Interactive context paragraph, `capabilities.target_ids` becomes "the ids of the map's `targets` that the catalog lists for the page, in the catalog's order, at most 16; on a session whose catalog answer lists `target_ids` under `accepts`, every declared id instead, in the map's order, at most 16, an empty, over-128-character or repeated one left out with a warning".

---

### Decide unsaved answers from the session's accepts

**Summary**: On a session whose catalog answer has an `accepts` list, its `unsaved_answers` entry alone decides whether a tutor request carries `context.unsaved_answers` and is preceded by the drain's upload. A catalog without the list falls back to `FL_ATTENTION_RELEASES`, frozen at its four releases, as the contract prescribes.

**Files affected**:
- `functions/src/chat/fl/catalog.ts`: `Accepts` gains `listed` and `unsavedAnswers`, read by `acceptsOf`.
- `functions/src/chat/fl/provider.ts`: `unsavedFor` takes the turn's `Accepts`; `buildBody` passes the `acceptsOf(catalog)` it already computes.
- `functions/src/chat/fl/constants.ts`: `FL_ATTENTION_RELEASES`'s comment, which says any other release refuses the request.
- `functions/src/chat/fl/provider.ts`: the comment above `unsavedFor` becomes "unsaved_answers for a request on a session that takes them (its catalog answer's accepts, else its release), after the drain's one upload."
- `functions/src/chat/fl/catalog.test.ts`: new tests, and the guidance-id step's `acceptsOf` expectations gain `listed` and `unsavedAnswers`, since they compare whole objects.
- `functions/src/chat/fl/attention-request.emulator.test.ts`.
- `functions/README.md`: the "Before a tutor request" paragraph.

**Estimated diff size**: ~90 lines.

```ts
// catalog.ts
export interface Accepts {
  // whether the catalog answer carries an accepts list at all (one saved before ap-learn-setting-changes-v1 does not)
  listed: boolean;
  unsavedAnswers: boolean;
  settings: boolean;
  actions: boolean;
  targetIds: boolean;
}

export const ACCEPTS_NONE: Accepts = { listed: false, unsavedAnswers: false, settings: false, actions: false, targetIds: false };

export function acceptsOf(catalog: ApCatalog): Accepts {
  // a present accepts that is not a list says no to everything rather than falling back to the release list
  const listed = catalog.accepts !== undefined;
  const list: unknown[] = Array.isArray(catalog.accepts) ? catalog.accepts : [];
  return {
    listed, unsavedAnswers: list.includes("unsaved_answers"),
    settings: list.includes("settings"), actions: list.includes("actions"), targetIds: list.includes("target_ids"),
  };
}
```

```ts
// fl/provider.ts
  // A session takes unsaved_answers when its catalog answer's accepts lists them; a catalog answer with no
  // accepts list, from a release before it, when the session's release is one that took them.
  const takesUnsaved = (accepts: Accepts, contentRelease: string | undefined) =>
    accepts.listed ? accepts.unsavedAnswers : FL_ATTENTION_RELEASES.includes(contentRelease ?? "");

  const unsavedFor = async (turn: ChatTurn, classRef: DocumentReference, sessionId: string, userId: string,
                            accepts: Accepts) => {
    ...
    if (record?.sessionId !== sessionId || !takesUnsaved(accepts, record.contentRelease) || !on) {
      return undefined;
    }
    ...as today
  };

  // in buildBody, where the catalog is already read:
    const accepts = acceptsOf(catalog);
    const parts = interactiveParts(doc.interactive, page, place.place.page, catalog.registry.registry_version, accepts);
    ...
    const unsaved = await unsavedFor(turn, classRef, sessionId, userId, accepts);
```

`FL_ATTENTION_RELEASES`' comment becomes: "The releases whose sessions take a tutor request's unsaved_answers, for a catalog answer with no accepts list (every release since lists them there)."

Tests:
- `catalog.test.ts`: "acceptsOf reports a missing accepts as not listed, and an empty list or a non-list as listed with nothing accepted" (so a catalog answering `[]` or `"settings"` accepts nothing and does not fall back); "acceptsOf reads unsaved_answers on its own" (a list with only `unsaved_answers` sets no other flag).
- `attention-request.emulator.test.ts`, with the catalog answered as `{ body: { ...probes/catalog.json, accepts } }` through `stub.setDefault("catalog", …)` before `started` (its first log reads and keeps the catalog for the restore, so a catalog scripted after it is never read) and the session prepared on the release named: "sends the list and uploads before the chat on a release not in the list when accepts lists unsaved_answers" (`ap-learn-contract-sanity-20261203`, which today's list refuses: deleting the `accepts` branch fails it); "sends no list and makes no upload before the chat on a listed release when accepts leaves unsaved_answers out" (`ap-learn-attention-v1` with `accepts: ["settings"]`: a mutation that ORs the list back in fails it); "an empty accepts list sends no list". The new tests take offerings 816 to 818 (801 to 815 are taken). The existing `it.each` over releases (four rows since REPORT-231: `ap-learn-task-reference-v1`, `ap-learn-round-two-v1` and `ap-learn-setting-changes-v1` listed, `ap-learn-contract-sanity-20261203` not) stays as the fallback's test, its catalog answering without `accepts` as `probes/catalog.json` does.

README, "Before a tutor request": the request's condition becomes "a session whose catalog answer lists `unsaved_answers` under `accepts`, or, for a catalog answer with no `accepts` list, whose `contentRelease` is in `FL_ATTENTION_RELEASES` (the releases before the list)"; "A session on any other release never gets the list" becomes "Any other session never gets the list".

---

### Send the interactive's settings and actions where the session accepts them

**Summary**: The `interactive` map gains `actionsJson`, the interactive's declarations as the interactive API gives them; report-service turns them into ForeverLearning's `settings` and `actions`, gated on `accepts`, and adds `"set"` and `"do"`. This step and the rules change ship before any Activity Player build writes `actionsJson` (requirements, Rollout).


**Files affected**:
- `functions/src/chat/fl/declarations.ts` (new): `capabilitiesOf`, the schema-derived limits.
- `functions/src/chat/interactive-packet.ts`: `interactiveParts` adds the lists and operations; `advertisedBy` reads them back.
- `functions/src/chat/directives.ts`: `Advertised` gains `settings` and `actions` (filled here, used by the next step).
- `firestore.rules`: `chatInteractiveMapOk` allows `actionsJson`.
- `functions/src/chat/directives.test.ts`: the `advertised()` helper gains `settings: []` and `actions: []`, since `Advertised` now requires them; the four `advertisedBy` expectations in `interactive-packet.test.ts` (lines 96, 127, 130 and 222 today) gain the same.
- `functions/src/chat/rules-caps.test.ts`, `tests/chat-rules.test.js`, `functions/src/chat/fl/declarations.test.ts` (new), `functions/src/chat/interactive-packet.test.ts`.
- `functions/README.md`: the `interactive` doc paragraph (the map's fields) and the Interactive context paragraph.

**Estimated diff size**: ~380 lines.

`declarations.ts`, as run against Wildfire's real declarations (dumped from WM-74's `SettingActions.declarations()`: 14 declarations, 5,004 bytes as JSON) and against the contract's `place-spark` example: all ten settings and the four actions came out, `wind-speed` equal to the example's entry but for its `unit`, and `placeSpark` equal to the example's but for `max` (the dump's model had three zones):

```ts
import contextSchema from "./schemas/ap.context.v1.schema.json";
import { SnapshotValue } from "../interactive-context";

// An interactive's declared settings and actions (the interactive API's IAiActionDeclaration, which the
// Activity Player sends as the interactive map's actionsJson) in the shapes ap.context.v1 gives them.

const capabilityProps = (contextSchema.properties.interactive_context.anyOf[0] as any).properties.capabilities.properties;
export const MAX_SETTINGS: number = capabilityProps.settings.maxItems;
export const MAX_ACTIONS: number = capabilityProps.actions.maxItems;
const entryProps = (list: any, kind: string) => list.items.oneOf.find((o: any) => o.properties.kind.const === kind).properties;
const numberProps = entryProps(capabilityProps.settings, "number");
const choiceProps = entryProps(capabilityProps.settings, "choice");
const MAX_ID: number = numberProps.target_id.maxLength;
const MAX_LABEL: number = numberProps.label.maxLength;
const MAX_DESCRIPTION: number = numberProps.description.maxLength;
const MAX_VALUES: number = choiceProps.values.maxItems;
const MAX_VALUE: number = choiceProps.values.items.maxLength;
// ForeverLearning's own check, which the schema does not carry (the contract's check.mjs): a number at most
// 1,000,000 in size with at most 6 decimal places as written.
const MAX_NUMBER = 1_000_000;
const MAX_DECIMALS = 6;
// the rules' cap on the map's actionsJson, as on its contextJson
export const MAX_ACTIONS_JSON = 16_384;

export type Range =
  | { kind: "none" }
  | { kind: "number"; min: number; max: number; step?: number }
  | { kind: "choice"; values: string[] }
  | { kind: "toggle" };
export type Entry = { target_id: string; label: string; description?: string } & Range;

export interface Capabilities {
  settings: Entry[];
  actions: Entry[];
  // each declaration left out, by name, with why
  left: string[];
}

const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length >= 1 && v.length <= max;
const contractNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
  && Math.abs(v) <= MAX_NUMBER && (/e/i.test(String(v)) ? v === 0 : (String(v).split(".")[1] ?? "").length <= MAX_DECIMALS);

// A declaration's parameters as a range: none for an object schema with no properties or none listed, else its
// one parameter's integer or number range, list of strings, or boolean. Undefined for any other shape.
function rangeOf(parameters: any): Range | undefined {
  if (parameters === null || typeof parameters !== "object" || Array.isArray(parameters)) {
    return undefined;
  }
  const props = parameters.properties;
  if (props === undefined) {
    return { kind: "none" };
  }
  if (props === null || typeof props !== "object" || Array.isArray(props)) {
    return undefined;
  }
  const names = Object.keys(props);
  if (names.length === 0) {
    return { kind: "none" };
  }
  if (names.length > 1) {
    return undefined;
  }
  const p = props[names[0]];
  if ((p?.type === "integer" || p?.type === "number") && contractNumber(p.minimum) && contractNumber(p.maximum)
      && p.minimum <= p.maximum) {
    return { kind: "number", min: p.minimum, max: p.maximum, ...(p.type === "integer" ? { step: 1 } : {}) };
  }
  if (p?.type === "string" && Array.isArray(p.enum) && p.enum.length >= 1 && p.enum.length <= MAX_VALUES
      && p.enum.every((v: unknown) => text(v, MAX_VALUE))) {
    return { kind: "choice", values: [...p.enum] };
  }
  if (p?.type === "boolean") {
    return { kind: "toggle" };
  }
  return undefined;
}

const parse = (json: unknown): unknown[] => {
  if (typeof json !== "string") {
    return [];
  }
  try {
    const list = JSON.parse(json);
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
};

// The settings and actions to send from a map's actionsJson: each declaration of a list the session takes that
// ForeverLearning would take, in the interactive's order, a setting only with its value in the snapshot, up to
// the schema's limits. A declaration of a list the session does not take is passed over without a word.
export function capabilitiesOf(actionsJson: unknown, snapshot: Record<string, SnapshotValue>,
                               take: { settings: boolean; actions: boolean }): Capabilities {
  const out: Capabilities = { settings: [], actions: [], left: [] };
  if (!take.settings && !take.actions) {
    return out;
  }
  const seen = new Set<string>();
  for (const d of parse(actionsJson) as any[]) {
    const leave = (reason: string) => out.left.push(`${JSON.stringify(String(d?.name).slice(0, 80))}: ${reason}`);
    const isSetting = d?.kind === "setting";
    if (!isSetting && d?.kind !== "command") {
      leave("no kind");
      continue;
    }
    if (!(isSetting ? take.settings : take.actions)) {
      continue;
    }
    if (!text(d.name, MAX_ID) || seen.has(d.name)) {
      leave("id");
      continue;
    }
    if (!text(d.label, MAX_LABEL) || (d.description !== undefined && !text(d.description, MAX_DESCRIPTION))) {
      leave("label or description");
      continue;
    }
    const range = rangeOf(d.parameters);
    if (!range || (isSetting ? range.kind === "none" : range.kind === "toggle")) {
      leave("parameters");
      continue;
    }
    if (isSetting && !Object.prototype.hasOwnProperty.call(snapshot, d.name)) {
      leave("no value in the snapshot");
      continue;
    }
    const list = isSetting ? out.settings : out.actions;
    if (list.length >= (isSetting ? MAX_SETTINGS : MAX_ACTIONS)) {
      leave("over the limit");
      continue;
    }
    seen.add(d.name);
    list.push({ target_id: d.name, label: d.label, ...(d.description !== undefined ? { description: d.description } : {}), ...range });
  }
  return out;
}
```

`interactiveParts`, after the snapshot is built:

```ts
  const { settings, actions, left: undeclarable } = capabilitiesOf(map.actionsJson, snapshot, accepts);
  const operations = [
    ...(targetIds.length > 0 ? stringList(catalogPage?.operations) : []),
    ...(settings.length > 0 ? ["set"] : []),
    ...(actions.length > 0 ? ["do"] : []),
  ];
  ...
      capabilities: {
        target_ids: targetIds, operations,
        ...(settings.length > 0 ? { settings } : {}),
        ...(actions.length > 0 ? { actions } : {}),
      },
  ...
    left: [...left, ...undeclarable],
```

`advertisedBy` adds `settings` and `actions`, each the `target_id`s of the body's `capabilities.settings` and `capabilities.actions` entries (`[]` when absent), so a resent body is checked against its own declarations.

`firestore.rules`, in `chatInteractiveMapOk`: `hasOnly(['interactiveId', 'targets', 'basis', 'contextJson', 'actionsJson'])` and `&& (!('actionsJson' in m) || (m.actionsJson is string && m.actionsJson.size() <= 16384))`.

Tests:
- `declarations.test.ts`, its inputs the contract example's `capabilities` written back as declarations (each entry's `target_id`, `label`, `description` as `name`, `label`, `description`, its range as a one-parameter JSON Schema) plus Wildfire's shapes: "turns an integer range into a number with step 1" (dropping `step` fails it); "turns a number range into a number with no step"; "turns a list of strings into a choice"; "turns a boolean into a toggle setting"; "turns no parameter into an action of kind none"; "sends kind setting as a setting and kind command as an action, and neither without one"; "leaves out a setting with no value in the snapshot"; "leaves out a setting with no parameter and an action with a boolean"; "leaves out two parameters, an anyOf, a number over 1,000,000, one with seven decimals, a seventeen-value choice, a 65-character label, a 301-character description, a repeated id across the two lists"; "keeps the first 12 settings and 8 actions in order"; "reads nothing from a missing, malformed or non-list actionsJson"; "MAX_SETTINGS and MAX_ACTIONS are the schema's 12 and 8". Each leaving-out test also asserts `left` names the declaration, so a mutation that drops silently fails.
- `interactive-packet.test.ts`: "sends settings and set only when the session accepts settings" and the same for actions and `do`, each against the other flag's being on alone (a mutation that gates actions on `settings` fails); "leaves the settings key out, and set with it, when nothing is sendable"; "the context built from the place-spark example's declarations passes validateContext"; "a turn on a session that accepts nothing builds a context equal to today's" (the existing `contextWith(interactiveParts(map(), ...))` fixture with `actionsJson` added and `ACCEPTS_NONE`, compared with `JSON.stringify` to the same build without `actionsJson`); "advertisedBy reads back the body's settings and actions".
- `rules-caps.test.ts`: "caps actionsJson at MAX_ACTIONS_JSON".
- `tests/chat-rules.test.js`: allowed "a 16,384-character actionsJson"; refused "a map actionsJson" and "a 16,385-character actionsJson", in the existing lists beside `contextJson`'s.

README: the `interactive` doc paragraph names the map's optional `actionsJson` (the interactive's declared settings and actions as JSON, at most 16,384 characters); the Interactive context paragraph describes `capabilities.settings`, `capabilities.actions` and the added operations, the `accepts` gate, and the rules above.

---

### Write the tutor's change requests on the reply

**Summary**: A `set` or `do` directive whose target the sent body declared becomes an entry in the reply doc's `changeRequests` list, which AP-163 reads; any other is dropped and logged, as other directives are.


**Files affected**:
- `functions/src/chat/directives.ts`: `ChangeRequest`, `MappedDirectives.changeRequests`, `dropReason` and `mapDirectives`.
- `functions/src/chat/provider.ts`: `Reply.changeRequests`.
- `functions/src/chat/fl/provider.ts`: `reply.changeRequests` beside highlights and tours.
- `functions/src/chat/drain.ts`: writes `changeRequests` on the assistant doc.
- `functions/src/chat/directives.test.ts`, `functions/src/chat/drain.test.ts`, `functions/src/chat/fl/provider.emulator.test.ts`.
- `functions/src/chat/fl/emulator-harness.ts`: exports `wildfireMap`, which the emulator test extends with `actionsJson`.
- `functions/README.md`: the Directives paragraph and the provider overview's list of reply fields.

**Estimated diff size**: ~220 lines.

```ts
// directives.ts
export interface ChangeRequest {
  directiveId: string;
  op: "set" | "do";
  interactiveId: string;
  targetId: string;
  value: string | number | boolean | null;
  label: string;                  // the tutor's question for the interactive's confirmation
  basis: StateBasis;
  order: number;                  // the directive's index in ForeverLearning's directives list
}

const CHANGE_OPS = ["set", "do"];

function dropReason(d: any, advertised: Advertised | null): DropReason | null {
  if (advertised === null) {
    return "no_context";
  }
  if (!advertised.operations.includes(d.op)) {
    return "op_not_advertised";
  }
  if (CHANGE_OPS.includes(d.op)) {
    const ids = d.op === "set" ? advertised.settings : advertised.actions;
    return d.target?.interactive_id === advertised.interactiveId && ids.includes(d.target?.target_id)
      ? null : "target_not_advertised";
  }
  ...as today
}

// in mapDirectives, before the tour branch:
    } else if (CHANGE_OPS.includes(d.op)) {
      out.changeRequests.push({
        directiveId: d.directive_id, op: d.op, interactiveId: d.target.interactive_id, targetId: d.target.target_id,
        value: d.value, label: d.label, basis: basisOf(d.basis), order,
      });
    }
```

`fl/provider.ts` adds `if (mapped.changeRequests.length > 0) reply.changeRequests = mapped.changeRequests;` and `drain.ts` writes it as it writes `tours`, left out when empty. `reply.ts` needs nothing: `recordOf` already records any targeted directive's `op`, `interactive_id` and `basis` for the receipt relay.

Tests:
- `directives.test.ts`: "keeps a set whose target is a declared setting as a change, with its value and label"; "keeps a do whose target is a declared action, value null for kind none"; "drops a set naming an action and a do naming a setting" (a mutation that checks both against one list fails); "drops a set naming a guidance id that is not a setting"; "drops a set when the body advertised no set"; "drops a set for another interactive"; "never writes a change as a highlight" (the `set` example yields `highlights: []`).
- `drain.test.ts`: "writes a reply's change requests on the assistant doc, and no key when there are none".
- `provider.emulator.test.ts`: "a set reply to a turn that declared the setting writes one change", with the catalog answered as `{ body: { ...probes/catalog.json, accepts: ["settings", "actions", "target_ids"] } }`, the interactive doc's map carrying `actionsJson` and a snapshot value, and the chat answered with `{ sseText: editedSse("synthetic/set-reply.sse", p => ...) }`, the helper the receipts and event-recovery emulator tests already use, re-aiming the directive's `target.interactive_id` and `basis` at the harness's `wildfireMap()`; it also asserts the chat request's body declares the setting and `"set"`. "the same reply on a session whose catalog has no accepts writes no change and logs op_not_advertised".

README, Directives paragraph: a kept `set` or `do` becomes a `changeRequests` entry `{directiveId, op, interactiveId, targetId, value, label, basis: {stateEpoch, stateCursor}, order}` when its target is among the body's declared settings or actions; the list is left out when empty.

---

### Count assisted logs as the system's

**Summary**: A log flagged `assisted`, and a tutor's `AssistedChange`, go to the tutor and to Attention with `actor: "system"`.

**Files affected**:
- `functions/src/chat/fl/activity-buffer.ts`: `tutorAssisted`; `eventOfLog`'s actor.
- `functions/src/chat/fl/attention-signals.ts`: the `setting_changed` and `sim_run` actors.
- `functions/src/chat/fl/activity-buffer.test.ts`, `functions/src/chat/fl/attention-signals.test.ts`.
- `functions/README.md`: the log buffer paragraph's actor rule and the Attention table's `setting_changed` and `sim_run` rows.

**Estimated diff size**: ~90 lines.

```ts
// activity-buffer.ts
// A log the interactive wrote for a change the tutor suggested: the student-control events Wildfire logs with
// assisted: true after an applied change, and its AssistedChange summary when the tutor asked.
export const tutorAssisted = (action: unknown, data: any): boolean =>
  data?.assisted === true || (action === "AssistedChange" && data?.source === "tutor");

// in eventOfLog
    actor: FEEDBACK_ACTIONS.includes(data.action) || tutorAssisted(data.action, data.data) ? "system" : "student",
```

In `actionSignals`, `setting(name)` and the `sim_run` signal take `actor: tutorAssisted(action, data) ? "system" : "user"`; `data` there is already the log's `data`.

Tests:
- `activity-buffer.test.ts`: "an assisted WindUpdated is the system's"; "an unassisted WindUpdated is still the student's" (a mutation that marks all of them fails); "an AssistedChange from the tutor is the system's and one from a test is the student's"; "an assisted event carries no initiated_by".
- `attention-signals.test.ts`: "an assisted ZoneUpdated's setting_changed signals are the system's", "an assisted SimulationEnded's sim_run is the system's", "the student's own stay user"; each built signal still validates against `ap-attention-signals.json` as the existing tests do.

---

### Keep the tutor's outcome records as setting_change and action_result events

**Summary**: The Activity Player's outcome log becomes the contract's event, and such events are folded last.


**Files affected**:
- `functions/src/chat/fl/activity-buffer.ts`: `BufferedEvent`'s optional outcome fields, `OUTCOME_EVENTS`, `outcomeFields`, `eventOfLog`, `FoldKind` `"outcome"`, `foldKindOf`, `foldOne`, `addLogs`.
- `functions/src/chat/fl/activity-buffer.test.ts`, `functions/src/chat/fl/provider.emulator.test.ts`.
- `functions/README.md`: the log buffer paragraph (the event's fields and the fold order).

**Estimated diff size**: ~200 lines.

```ts
// activity-buffer.ts
export interface BufferedEvent {
  ...
  // a tutor suggestion's outcome record only
  initiated_by?: "tutor";
  directive_id?: string;
  command_id?: string;
  authorization_ref?: string;
  outcome?: "applied" | "rejected" | "failed" | "unknown";
}

// Which events fold first when the buffer is full: setting changes, then other logs, then a run's own event,
// and a tutor suggestion's outcome only when nothing else is left.
export type FoldKind = "setting" | "other" | "run" | "outcome";
// The Activity Player's record of how a tutor suggestion ended, for a setting and for an action.
export const OUTCOME_EVENTS = ["setting_change", "action_result"];
const OUTCOMES = ["applied", "rejected", "failed", "unknown"];
const MAX_OUTCOME_ID = 128;

const detailValue = (v: unknown) => v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))
  || (typeof v === "string" && v.length >= 1 && v.length <= MAX_SNAPSHOT_STRING);
const outcomeId = (v: unknown): v is string => typeof v === "string" && v.length >= 1 && v.length <= MAX_OUTCOME_ID;

// An outcome log's event fields from its data, or undefined when they do not make the contract's event.
function outcomeFields(action: string, data: any): Partial<BufferedEvent> | undefined {
  const keys = action === "setting_change" ? ["target_id", "requested", "from", "to"] : ["target_id", "requested"];
  const d = data?.details;
  if (!outcomeId(data?.directive_id) || !outcomeId(data?.command_id) || !outcomeId(data?.authorization_ref)
      || !OUTCOMES.includes(data?.outcome) || !d || typeof d !== "object" || Array.isArray(d)
      || Object.keys(d).length !== keys.length || !keys.every(k => k in d)
      || typeof d.target_id !== "string" || !detailValue(d.target_id) || !keys.every(k => detailValue(d[k]))) {
    return undefined;
  }
  if (action === "setting_change" && (data.outcome === "rejected" || data.outcome === "failed") && d.to !== d.from) {
    return undefined;
  }
  return {
    initiated_by: "tutor", directive_id: data.directive_id, command_id: data.command_id,
    authorization_ref: data.authorization_ref, outcome: data.outcome,
    details: Object.fromEntries(keys.map(k => [k, d[k]])),
  };
}
```

`eventOfLog` returns `BufferedEvent | undefined`: for an `OUTCOME_EVENTS` action it builds the usual event with `actor: "system"` and the `outcomeFields` merged in (their `details` replacing the flattened ones), and returns `undefined` with `console.warn(`[fl] outcome log ${id} left out: not the contract's ${action}`)` when they are undefined. `addLogs` skips an undefined event without taking a revision. `foldKindOf` returns `"outcome"` first for an `OUTCOME_EVENTS` action. `foldOne` searches `["setting", "other", "run"]` before falling back to the oldest entry, so an outcome goes only when every entry is one; `eventInterval` and `fitToBytes` already fold through `foldOne`.

Tests:
- `activity-buffer.test.ts`, inputs built from the examples (`result_in_next_context`'s event and each `alternatives` entry written as a log's `data`): "turns each example outcome log into the example's event" (`event_id`, `observation_cursor` and `occurred_at` aside, the built event deep-equals the example's, for `setting_change` applied, rejected, failed and closed without an answer, and `action_result` applied and rejected); "the built context with that event passes validateContext"; "leaves out an outcome log missing any of the three ids, with an unknown outcome, with a details key too many or too few, and a rejected setting_change whose to differs from from", each asserting no entry and no revision taken; "folds the oldest other log, not an outcome, when a thirteenth event arrives"; "folds a run's event before an outcome"; "folds the oldest outcome only when all twelve are outcomes"; "fitToBytes folds other events before an outcome"; "eventInterval makes room for the observation by folding another event"; "an ordinary log keeps no outcome fields" (a mutation that attaches them to every log fails).
- `provider.emulator.test.ts`: "a setting_change log reaches the next turn's events with its ids, after eleven other logs and one more" (the chat request's `between_turn_activity.events` holds it and passes `validateContext`).

README, log buffer paragraph: a `setting_change` or `action_result` log becomes the contract's event (`actor: "system"`, `initiated_by: "tutor"`, the three ids and the outcome from its `data`, `details` exactly the contract's), is left out with a warning when its `data` does not make one, and folds only when every event in the buffer is one; an assisted log and a tutor `AssistedChange` are `system`.

## Rollout

The unsaved-answers step needs no ordering of its own: with the fallback, a session without `accepts` behaves as today, and one with it is decided by ForeverLearning's answer. It builds on REPORT-231's four-release list, so it changes nothing for a session without `accepts`, `npm run deploy` in `functions/` deploys only Functions, so the rules go out with their own deploy (the repo's notes). Both reach a Firebase project before any Activity Player build that writes `actionsJson` or outcome logs runs against it: report-service-dev before AP-163 reaches staging, production before the Activity Player release that carries it. A session on `ap-learn-setting-changes-v1` needs neither, since the context gains settings only once a turn's `interactive` map carries `actionsJson`. Staging follows the requirements' Technical Notes: ForeverLearning's second assignment, with Doug's new key, on report-service-dev, and new test students.

## Open Questions

### RESOLVED: Judgment call: convert declarations in report-service, not in the Activity Player
**Context**: Requirements' first open question; the plan needs one answer to be concrete.
**Options considered**:
- A) report-service converts the interactive API's declarations (`declarations.ts`).
- B) The Activity Player writes ForeverLearning's shapes.

**Decision**: A, as the requirements resolve it. Every limit is read from the schema the context is validated against, and the throwaway run showed Wildfire's real declarations convert exactly into the contract's example entries.

### RESOLVED: Judgment call: `interactiveParts` takes `accepts` as a required argument
**Context**: Twelve test calls pass four arguments today.
**Options considered**:
- A) A required fifth argument, with the tests passing `ACCEPTS_NONE`.
- B) An optional argument defaulting to `ACCEPTS_NONE`.

**Decision**: A. A default used only by tests would let a production caller forget the gate and silently send nothing new.

### RESOLVED: Judgment call: an invalid outcome log takes no revision
**Context**: `addLogs` gives every log doc a revision today.
**Options considered**:
- A) Skip it entirely, as if never forwarded.
- B) Give it a revision and fold it into `coalesced`.

**Decision**: A. Counting it as coalesced would tell the tutor an event was summarized away when nothing it could read existed; the warning keeps it visible in the function log.

## Self-Review

Roles: commit reviewer, test writer, operator, senior engineer, QA engineer.

### Commit reviewer

#### RESOLVED: Two steps broke existing tests they did not list
Adding `left` to `InteractiveParts` fails the `none` literal compared with `toEqual` in `interactive-packet.test.ts`, and adding `settings` and `actions` to `Advertised` fails the `advertised()` helper's type in `directives.test.ts` (ts-jest type-checks) and four `advertisedBy` expectations. Fixed in place: each step lists the edits, so it is green on its own.

### Test writer

#### RESOLVED: The emulator reply had no named way to be built
`tour-reply.sse` was written by hand, and the set reply must name the harness's interactive and basis. Fixed in place: the test uses `editedSse`, which `receipts.emulator.test.ts` and `event-recovery.emulator.test.ts` already use for the same kind of edit.

### Operator

#### RESOLVED: The rules deploy was not in the plan
The requirements' Rollout needs the rules out before the Activity Player writes `actionsJson`, and the functions deploy does not carry them. Fixed in place: a Rollout section names the order.

### Senior Engineer (second pass)

#### RESOLVED: The schema step left the schemas' README stale
`fl/schemas/README.md` records each schema's source and sha256; replacing two files invalidates its provenance line and two rows. Fixed in place: the step lists it.

#### RESOLVED: The emulator set-reply test needs a map the harness does not export
`wildfireMap` in `emulator-harness.ts` is module-private. Fixed in place: the change-request step exports it.

### QA Engineer

#### RESOLVED: The catalog-filter test expected the declared order
Today's test asserts the catalog's order, `["restart-button", "terrain-wind"]`, not the order the step named. Fixed in place, with the declared order beside it so the two paths are told apart.

#### RESOLVED: The unsaved-answers emulator tests would never read their `accepts`
`started` sends log `l0`, whose first upload restores saved answers and so reads and keeps the default catalog before the test could script one. Fixed in place: the catalog is set as the stub's default before `started`.

Also checked with throwaway code: the planned `outcomeFields` turns all six of the contract's outcome events (four `setting_change`, two `action_result`), and AP-163's planned `data` shapes, into the contract's fields exactly, and refuses a rejected change whose `to` differs from `from`.
