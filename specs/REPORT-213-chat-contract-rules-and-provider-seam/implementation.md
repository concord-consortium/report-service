# Implementation Plan: Chat contract, rules and provider seam for ForeverLearning

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-213
**Requirements Spec**: [requirements.md](requirements.md)
**Status**: **In Development**

## Implementation Plan

Nine steps, each a commit that builds, lints and passes its own tests. Run the functions unit tests with `npm test` in `functions/`, the drain's emulator tests with `npx firebase emulators:exec --only firestore --project report-service-dev "npx jest --runInBand src/chat"`, and the rules tests from `tests/` with `npx firebase -c ../firebase.json emulators:exec --only firestore "npm test"`, as the header of `tests/chat-rules.test.js` says (the emulator from firebase-tools on Node 22, jest on Node 18). New code puts braces on every `if` and `return` branch.

### Learner chat rules, per-kind field lists, and no client parent create

**Summary**: The rules half of the contract (R1 to R6, B1). The learner path gets a create rule built from an owner check, a place check and one clause per kind; the old path loses its client parent create. No function code changes, so this ships first (R25).

**Files affected**:
- `firestore.rules`: new helpers and the learner match blocks; delete `chatParentCreate` and its `allow create`.
- `tests/chat-rules.test.js`: header comment, replace the four parent-create tests, add the learner-path suites.

**Estimated diff size**: ~290 lines (rules ~80, tests ~210)

Rules, added after `chatParentRead()` (`firestore.rules:225-227`):

```
    // A learner conversation's path names its owner: {uid} is the caller's Firebase uid and
    // {offeringId} the offering in the caller's learner token (an integer claim, a string in the
    // path and in resource_link_id). learnerOwnerCreate() pins the other owner fields to the token.
    function chatLearnerOwnerCreate(uid, offeringId) {
      return request.auth != null
        && request.auth.uid == uid
        && request.auth.token.user_type == 'learner'
        && string(request.auth.token.offering_id) == offeringId
        && learnerOwnerCreate()
        && !('run_key' in request.resource.data)
        && request.resource.data.resource_link_id == offeringId;
    }

    // The drain orders by createdAt, so it must be present and orderable.
    function chatCreatedAtOk() {
      return ('createdAt' in request.resource.data)
        && (request.resource.data.createdAt is timestamp
            || request.resource.data.createdAt is int
            || request.resource.data.createdAt is float);
    }

    // One field list per client-written kind. A field added to one kind goes in that kind's list only.
    function chatLearnerOwnerKeys() {
      return ['platform_user_id', 'platform_id', 'context_id', 'resource_link_id'];
    }
    function chatUserKeys() {
      return ['kind', 'text', 'createdAt', 'activityUrl', 'activityId', 'pageId', 'pageVisitId',
              'sequenceTitle', 'activityTitle', 'activityIndex', 'activityCount'];
    }
    function chatLogKeys() {
      return ['kind', 'createdAt', 'activityUrl', 'activityId', 'pageId', 'pageVisitId',
              'interactive_id', 'interactive_url', 'action', 'value', 'data'];
    }
    function chatRecoveryKeys() {
      return ['kind', 'createdAt', 'action', 'recoveryId', 'activityId', 'pageId', 'pageVisitId'];
    }
    // mayPresent and relayedAt are backend-only, so they are not listed.
    function chatReceiptKeys() {
      return ['kind', 'createdAt', 'sourceMessageId', 'component', 'stepId', 'status',
              'activityId', 'pageId', 'pageVisitId'];
    }

    // Every client doc names its activity, page and page visit. The path names none of them and
    // nothing in Firestore lists an offering's activities, so only the type is checked; the backend
    // fetches the activity by this id and rejects a page that is not one of its visible pages.
    function chatPlaceOk() {
      let d = request.resource.data;
      return d.activityId is int && d.activityId > 0
        && d.pageId is int && d.pageId > 0
        && chatPageVisitIdOk(d.pageVisitId);
    }

    function chatPageVisitIdOk(v) {
      return v is string && v.size() > 0 && v.size() <= 64;
    }

    function chatLearnerKindOk() {
      let d = request.resource.data;
      return (d.kind == 'user'
               && d.keys().hasOnly(chatLearnerOwnerKeys().concat(chatUserKeys()))
               && d.text is string && d.text.size() > 0
               && d.activityUrl is string)
        || (d.kind == 'log'
               && d.keys().hasOnly(chatLearnerOwnerKeys().concat(chatLogKeys()))
               && d.activityUrl is string)
        || (d.kind == 'recovery'
               && d.keys().hasOnly(chatLearnerOwnerKeys().concat(chatRecoveryKeys()))
               && d.action in ['retry', 'continue', 'new_session']
               && d.recoveryId is string && d.recoveryId.size() > 0 && d.recoveryId.size() <= 80)
        || (d.kind == 'receipt'
               && d.keys().hasOnly(chatLearnerOwnerKeys().concat(chatReceiptKeys()))
               && d.sourceMessageId is string && d.sourceMessageId.size() > 0
               && d.component is string && d.component.size() > 0
               && d.stepId is string
               && d.status in ['reserved', 'rendered', 'stale', 'unavailable', 'unknown']);
    }

    function chatLearnerMessageCreate(uid, offeringId) {
      return chatLearnerOwnerCreate(uid, offeringId) && chatCreatedAtOk() && chatPlaceOk() && chatLearnerKindOk();
    }

    // A learner's conversation for an offering, across every activity in it. The parent is created
    // and written only by the backend; {parent}/server/* is backend-only and falls to the default
    // deny, since only messages are matched below the parent.
    match /sources/{source}/chats/{uid}/offerings/{offeringId} {
      allow read: if chatParentRead();

      match /messages/{messageId} {
        allow read:   if studentWorkRead();
        allow create: if chatLearnerMessageCreate(uid, offeringId);
      }
    }
```

The old block (`:229-239`) keeps `chatMessageCreate` and drops `allow create: if chatParentCreate();`; `chatParentCreate` (`:186-193`) is deleted, and the comment at `:231-232` becomes "no client create or update: the backend creates the parent". `chatMessageCreate` switches its `createdAt` lines to `chatCreatedAtOk()`, so the check exists once, and its whitelist gains `'pageVisitId'` with `&& (!('pageVisitId' in request.resource.data) || chatPageVisitIdOk(request.resource.data.pageVisitId))`: optional on the old path, where builds that predate AP-156 write none (R5).

Tests (`tests/chat-rules.test.js`):
- Header: say what the file covers now (the old/anonymous path, the learner path, the server-only and config docs) and how to run it.
- The four parent-create tests (`:72,99,104,109`) become one "DENIES a client parent create (anonymous and learner fields)" on the old path, asserting both a `{run_key}` and a learner-owner parent `set` fail.
- A learner app helper `learnerTokenApp(over)` with `uid`, `user_type: "learner"`, `platform_id`, `platform_user_id: 1234`, `class_hash`, `offering_id: 77`, and a fresh message id per test under `sources/example.com/chats/<uid>/offerings/77/messages`.
- Allows own `user`, `log`, `recovery` and `receipt` docs (a `receipt` with each of the five statuses, `component: "message"` and `stepId: ""`), and a `user` doc from a second activity and page in the same offering.
- Denies a `receipt` with `status: "dismissed"`, an empty `sourceMessageId`, an empty `component`, a numeric `stepId`, a client `mayPresent`, a client `relayedAt`, and a missing `pageVisitId`; and an anonymous `{run_key}` `receipt` on the old path.
- Denies a foreign uid, a foreign offering, `resource_link_id` "78" and missing, a researcher token (`user_type: "user"`, `offering_id: 77`, `target_user_id: 1234`), a `run_key` doc with and without learner fields, an extra field on each kind, a missing `activityId`, `pageId` and `pageVisitId` on each kind, a numeric, an empty and a 65-character `pageVisitId`, a string `activityId`, a fractional `pageId`, a zero `activityId`, a negative `pageId`, a `user` doc and a `log` doc without `activityUrl`, a bad `action`, a `recoveryId` of 81 characters, a client `processedAt`, an `assistant` doc, a parent create, a doc under `.../offerings/77/activities/<id>/messages` and `.../activities/<id>/pages/<id>/messages`, and an update of the learner's own message (`it.each` tables, each table's length asserted first).
- On the old path: an anonymous `user` and `log` doc with a 64-character `pageVisitId` and with none are allowed, and one that is empty, of 65 characters or a number is denied (`it.each` over both kinds). `wellFormedUserMsg` gains a `pageVisitId`, so the existing allow tests cover it too.
- Allows reading a missing parent and AP's owner query (`where platform_user_id`, `where platform_id`, `orderBy createdAt`) over an admin-written reply.
- An admin-written `{parent}/server/session` and `chats/<uid>/classes/<class_hash>` cannot be read or written by their owner; `config/chatAssistants` and a `chatWakes` doc cannot be read.

Each allow test is the positive twin of the denials around it (same token, path and doc apart from the one field), so a denial cannot pass for an unrelated reason. The probe that settled this shape (37 rules checks beside the 19 existing tests, all green, 2026-12-03) is in the requirements' Technical Notes.

---

### Error codes and owner fields

**Summary**: The small shared pieces the drain and providers need: coded errors (B6), owner fields including `resource_link_id` (R9) and owner comparison (R11). Behavior is unchanged except that fetch and page failures now carry codes, which nothing writes yet.

**Files affected**:
- `functions/src/chat/codes.ts` (new): the code union, `ChatTurnError`, `errorCodeOf`, `asProviderError`.
- `functions/src/chat/permanent-error.ts`: optional `code`.
- `functions/src/chat/fetch-activity.ts`: coded throws.
- `functions/src/chat/owner.ts` (new): `pickOwnerFields` (moved from `drain.ts`), `sameOwner`.
- `functions/src/chat/drain.ts`, `functions/src/chat-tutor.ts`: import `pickOwnerFields` from `owner.ts`.
- `functions/src/chat/codes.test.ts`, `owner.test.ts` (new).

**Estimated diff size**: ~200 lines

```ts
// codes.ts
// The errorCode values the backend writes on a parent with status:"error". AP shows any code
// verbatim and never branches on it, so a new code is an addition, not a contract change.
export type ChatErrorCode =
  | "ACTIVITY_FETCH_FAILED"
  | "PAGE_NOT_FOUND"
  | "PAGE_NOT_ENABLED"
  | "PROVIDER_ERROR"
  | "PROVIDER_UNAVAILABLE"
  | "INTERNAL_ERROR";

// A failed turn that a retry may fix: the drain propagates it and leaves the cursor in place.
export class ChatTurnError extends Error {
  constructor(public readonly code: ChatErrorCode, message: string) {
    super(message);
    this.name = "ChatTurnError";
    Object.setPrototypeOf(this, ChatTurnError.prototype);
  }
}

export function errorCodeOf(e: unknown): ChatErrorCode {
  if (e instanceof ChatTurnError) {
    return e.code;
  }
  if (e instanceof PermanentUnitError && e.code) {
    return e.code;
  }
  return "INTERNAL_ERROR";
}

// Runs a provider call: a coded error passes through, anything else becomes PROVIDER_ERROR (B3)
// with the same message.
export async function asProviderError<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e: any) {
    if (e instanceof ChatTurnError || e instanceof PermanentUnitError) {
      throw e;
    }
    throw new ChatTurnError("PROVIDER_ERROR", String(e?.message || e));
  }
}
```

`PermanentUnitError` gains `constructor(message: string, public readonly code?: ChatErrorCode)`; `codes.ts` imports the class and `permanent-error.ts` imports only the type, so there is no runtime cycle.

`fetch-activity.ts`: the four `resolveActivityUrl` throws pass `"ACTIVITY_FETCH_FAILED"`; `fetchWithGuards`, `readBodyWithCap` and `parseActivityResource` throw `ChatTurnError("ACTIVITY_FETCH_FAILED", <same message>)` in place of `Error`, so they stay transient (the drain does not skip them, as today) and the existing `toThrow(/.../)` message checks still pass. `fetchWithGuards` also catches a rejection of `fetch()` or of the body read (the 8-second timeout's abort, a network failure), which no `throw` in the module produces, and rethrows anything that is not already a `ChatTurnError` as `ChatTurnError("ACTIVITY_FETCH_FAILED", <same message>)`; otherwise `asProviderError` would code an authoring timeout `PROVIDER_ERROR`.

```ts
// owner.ts
const LEARNER_FIELDS = ["platform_user_id", "platform_id", "context_id", "resource_link_id"];

// The owner fields copied off a client doc onto the docs the backend writes, so the client's
// owner-filtered reads (studentWorkRead) can see them.
export function pickOwnerFields(data: any): Record<string, any> {
  if (data?.run_key) {
    return { run_key: data.run_key };
  }
  const out: Record<string, any> = {};
  for (const f of LEARNER_FIELDS) {
    if (data?.[f] !== undefined) {
      out[f] = data[f];
    }
  }
  return out;
}

// True when `doc` belongs to the owner recorded on the conversation. platform_user_id is compared
// as a string, as the rules do; a field the owner record lacks is not compared.
export function sameOwner(owner: Record<string, any>, doc: any): boolean {
  const keys = Object.keys(owner);
  if (keys.length === 0) {
    return false;
  }
  return keys.every(k => String(owner[k]) === String(doc?.[k]))
    && (owner.run_key !== undefined) === (doc?.run_key !== undefined);
}
```

Tests: `errorCodeOf` for each error class and a plain `Error`; `asProviderError` passing a `ChatTurnError` and a `PermanentUnitError` through unchanged and turning a plain `Error` into `PROVIDER_ERROR` with its message; `pickOwnerFields` keeps `resource_link_id`, drops it for a `run_key` doc, and drops unknown fields; `sameOwner` for equal fields with a numeric versus string `platform_user_id`, a different `platform_user_id`, a different `resource_link_id`, a `run_key` doc against a learner owner, and an empty owner. `fetch-activity.test.ts` cases check that a non-2xx fetch and a rejected `fetch()` (a stub throwing an `AbortError`) both throw `ChatTurnError` with `ACTIVITY_FETCH_FAILED` and the original message.

---

### Assistant config, URL normalizer and the `matchAssistant` callable

**Summary**: The read side of the assistant entries (B5, B7, R23, R24): the normalizer, the cached loader of `config/chatAssistants`, the two lookups, and the callable. Nothing routes by entries yet, and with no config doc seeded every call returns `null`.

**Files affected**:
- `functions/src/chat/normalize.ts` (new), `normalize.test.ts` (new).
- `functions/src/chat/provider-ids.ts` (new): `KNOWN_PROVIDER_IDS = ["openai", "foreverlearning"] as const`, `DEFAULT_PROVIDER_ID = "openai"`.
- `functions/src/chat/assistants.ts` (new), `assistants.test.ts` (new).
- `functions/src/match-assistant.ts` (new), `match-assistant.test.ts` (new).
- `functions/src/index.ts`: import and export `matchAssistant`.

**Estimated diff size**: ~380 lines

```ts
// normalize.ts
// The one resource-URL normalizer: the seed script, matchAssistant and turn routing all key
// entries by its output, which is what keeps the lookup and routing in agreement.
const RESOURCE_PATH = /^\/(?:api\/v1\/)?(activities|sequences)\/(\d+)(?:\.json)?\/?$/;

export function normalizeResourceUrl(url: unknown): string | null {
  if (typeof url !== "string" || url === "") {
    return null;
  }
  let u: URL;
  try {
    u = new URL(url);
  } catch (e) {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    return null;
  }
  const m = RESOURCE_PATH.exec(u.pathname);
  if (!m) {
    return null;
  }
  return `${u.hostname.toLowerCase()}/${m[1]}/${m[2]}`;
}

export function activityKey(host: string, activityId: string | number): string {
  return `${host.toLowerCase()}/activities/${activityId}`;
}
```

`normalize.test.ts` is a table: `https://authoring.concord.org/sequences/855` (AP's form), `https://authoring.concord.org/api/v1/sequences/855.json` (the API form), an `http` URL, an upper-case host, a trailing slash, a query and fragment, and the activity forms all normalize; `sample-activity-1`, `""`, `https://authoring.concord.org/activities/abc`, `https://authoring.concord.org/foo/activities/1` and a `ftp:` URL return `null`.

```ts
// assistants.ts
export interface AssistantEntry {
  id: string;
  enabled: boolean;
  provider: string;
  intro: string | null;
  view: AssistantView;
  studentCanChooseView: boolean;
  forwardLogsWhileClosed: boolean;
  pageIds?: number[];
}

// What AP's sidebar shows by default (AP-156 C9). Display only: the backend never reads it.
export const ASSISTANT_VIEWS = ["sequence", "activity", "page"] as const;
export type AssistantView = typeof ASSISTANT_VIEWS[number];

export interface AssistantConfigDoc {
  assistants: AssistantEntry[];
  resources: Array<{ key: string; assistantId: string }>;
  seededAt?: unknown;
  seededFrom?: string;
}

export interface AssistantIndex {
  byKey: Map<string, AssistantEntry>;
}

export const ASSISTANT_CONFIG_PATH = "config/chatAssistants";
export const ASSISTANT_CACHE_MS = 60 * 1000;

// Builds the lookup from the seeded doc. A disabled entry, or a resource naming an unknown entry,
// contributes nothing; a missing doc is an empty index (no assistant matches anything).
export function indexAssistants(doc: AssistantConfigDoc | undefined): AssistantIndex {
  const byId = new Map((doc?.assistants ?? []).filter(a => a?.enabled === true).map(a => [a.id, a]));
  const byKey = new Map<string, AssistantEntry>();
  for (const r of doc?.resources ?? []) {
    const entry = byId.get(r?.assistantId);
    if (entry && typeof r.key === "string") {
      byKey.set(r.key, entry);
    }
  }
  return { byKey };
}

export function matchResource(index: AssistantIndex, resourceUrl: unknown): AssistantEntry | null {
  const key = normalizeResourceUrl(resourceUrl);
  if (!key) {
    return null;
  }
  return index.byKey.get(key) ?? null;
}

export function resolveAssistant(index: AssistantIndex, host: string, activityId: string | number): AssistantEntry | null {
  return index.byKey.get(activityKey(host, activityId)) ?? null;
}

export interface MatchAssistantResponse {
  provider: string;
  intro: string | null;
  view: AssistantView;
  studentCanChooseView: boolean;
  forwardLogsWhileClosed: boolean;
  pageIds?: number[];
}

// Exactly AP-156 C9's response: no entry id.
export function assistantSettings(entry: AssistantEntry): MatchAssistantResponse {
  const out: MatchAssistantResponse = {
    provider: entry.provider,
    intro: entry.intro,
    view: entry.view,
    studentCanChooseView: entry.studentCanChooseView,
    forwardLogsWhileClosed: entry.forwardLogsWhileClosed,
  };
  if (entry.pageIds && entry.pageIds.length > 0) {
    out.pageIds = entry.pageIds;
  }
  return out;
}

// One read of the config doc per instance per ASSISTANT_CACHE_MS, shared by matchAssistant and
// the drain, so a seed reaches every instance within a minute with no deploy.
export function createAssistantLoader(
  read: () => Promise<AssistantConfigDoc | undefined>,
  opts: { ttlMs?: number; now?: () => number } = {}
): () => Promise<AssistantIndex> {
  const ttlMs = opts.ttlMs ?? ASSISTANT_CACHE_MS;
  const now = opts.now ?? Date.now;
  let cached: { index: AssistantIndex; at: number } | undefined;
  return async () => {
    if (cached && now() - cached.at < ttlMs) {
      return cached.index;
    }
    const index = indexAssistants(await read());
    cached = { index, at: now() };
    return index;
  };
}

export function firestoreAssistantReader(db: admin.firestore.Firestore) {
  return async () => (await db.doc(ASSISTANT_CONFIG_PATH).get()).data() as AssistantConfigDoc | undefined;
}
```

```ts
// match-assistant.ts
// matchAssistant callable (AP-156 C9). Authenticated with the student's Firebase token through the
// Firebase SDK; the answer depends only on the URL, so any signed-in caller may ask.
import * as functions from "firebase-functions";
import * as admin from "firebase-admin";

let loader: (() => Promise<AssistantIndex>) | undefined;
const getIndex = () => {
  if (!loader) {
    loader = createAssistantLoader(firestoreAssistantReader(admin.firestore()));
  }
  return loader();
};

export async function matchAssistantHandler(
  data: any, auth: unknown, loadIndex: () => Promise<AssistantIndex>
): Promise<MatchAssistantResponse | null> {
  if (!auth) {
    throw new functions.https.HttpsError("unauthenticated", "matchAssistant requires a signed-in user");
  }
  const entry = matchResource(await loadIndex(), data?.resourceUrl);
  return entry ? assistantSettings(entry) : null;
}

export const matchAssistant = functions.https.onCall((data, context) =>
  matchAssistantHandler(data, context.auth, getIndex));
```

Tests: `assistants.test.ts`: an index from a doc with an enabled entry over a sequence and its activities, a disabled entry, and a resource naming no entry; `matchResource` for AP's sequence form, the API form, an activity in the sequence, a disabled entry's URL, and garbage; `resolveAssistant` for a listed activity and the same id on another host; `assistantSettings` returns exactly the C9 keys (`Object.keys` compared, with and without `pageIds`); the loader reads once within the TTL and again after it (injected clock, a counting reader). An agreement test for R24: for an index built from an entry over sequence 855 on `authoring.concord.org`, `matchResource` of AP's form of the sequence URL (`https://authoring.concord.org/sequences/855`) and of each expanded activity URL returns the same entry as `resolveAssistant("authoring.concord.org", <that activity id>)`, and both return `null` for the same id on `authoring.lara.staging.concord.org`; the expanded activity list is asserted non-empty first. `match-assistant.test.ts` mocks `firebase-functions` (`https.HttpsError` and `https.onCall`) as `researcher-dashboard/activity-trigger.test.ts` does, since jest cannot load the real module (checked with a throwaway test); no auth rejects with `unauthenticated`; a match returns the settings; no match and a non-string `resourceUrl` return `null`.

---

### Provider seam, session doc, learner class doc and the OpenAI provider

**Summary**: The seam (B3), the session doc and the learner class doc (B4, R19) and OpenAI behind the seam, as pure modules with unit tests. The drain does not use them yet, so behavior is unchanged.

**Files affected**:
- `functions/src/chat/conversation.ts` (new): `Conversation`; `legacyConversation(params, doc)` (`anonymous` for a `run_key` doc, else `legacyLearner`) and `learnerConversation(params)`, each setting `parentPath` from the params; `placeOf`, `pageIdValue`.
- `functions/src/chat/conversation.test.ts` (new): each builder from params, asserting the exact `parentPath` strings; `placeOf` from the path, from doc fields, and `null` for a learner doc missing either field or holding a string.
- `functions/src/chat/session.ts` (new): `SessionDoc`, `sessionRef`, `readSession`, `addSessionWrite`.
- `functions/src/chat/learner.ts` (new): `LearnerDoc`, `learnerRef`, `ensureLearner`, `addLearnerStateWrite`.
- `functions/src/chat/learner.test.ts` (new, emulator).
- `functions/src/chat/provider.ts` (new): `ChatTurn`, `TurnResult`, `TutorProvider`, `RecoveryRequest`, `RecoveryResult`, `createProviderRegistry`.
- `functions/src/chat/find-page.ts` (new): `findPage`, moved from `drain.ts` and exported, so every provider resolves a turn's page and raises `PAGE_NOT_FOUND` the same way. It is not added to `page-walk.ts`, whose header keeps it free of imports beyond `../types` so it stays a verbatim copy of the Activity Player's.
- `functions/src/chat/openai-provider.ts` (new): `createOpenAIProvider`, plus `composePagePrompt` and `buildLogBatchEnvelope` moved from `drain.ts`.
- `functions/src/chat/openai-provider.test.ts` (new); `drain.test.ts` imports `buildLogBatchEnvelope` from `openai-provider`.

**Estimated diff size**: ~520 lines

```ts
// conversation.ts
export type ConversationType = "anonymous" | "legacyLearner" | "learner";

export interface Conversation {
  type: ConversationType;
  parentPath: string;   // the parent doc's path, built from the path params (B2)
  source: string;
  uid?: string;         // learner
  offeringId?: string;  // learner
  key?: string;         // anonymous and legacyLearner
  activityId?: string;  // path segment, anonymous and legacyLearner
  pageId?: string;      // path segment, anonymous and legacyLearner
}

export function isLearnerConversation(c: Conversation): boolean {
  return c.type === "learner";
}

export interface Place {
  activityId: string;
  pageKey: string;
}

// The activity and page a doc belongs to, as the strings fetches and state key on: the path's on
// an anonymous or old conversation, else the doc's own integer fields (required by the rules).
export function placeOf(c: Conversation, doc: any): Place | null {
  if (c.activityId !== undefined && c.pageId !== undefined) {
    return { activityId: c.activityId, pageKey: c.pageId };
  }
  if (!Number.isInteger(doc?.activityId) || !Number.isInteger(doc?.pageId)) {
    return null;
  }
  return { activityId: String(doc.activityId), pageKey: String(doc.pageId) };
}

// The pageId written on backend docs: a number for a numeric page key (every real page), else the
// key itself (old-path conversations under a non-numeric page segment).
export function pageIdValue(pageKey: string): number | string {
  return /^\d+$/.test(pageKey) ? Number(pageKey) : pageKey;
}
```

```ts
// session.ts
export interface SessionDoc {
  conversationType: ConversationType;
  uid?: string;
  offeringId?: string;
  activityId?: number | string;   // anonymous and old conversations
  pageId?: number | string;       // anonymous and old conversations
  owner: Record<string, any>;
  assistantId: string | null;
  provider: string;
  providerState?: Record<string, Record<string, unknown>>;
}

export const sessionRef = (parentRef: DocumentReference) => parentRef.collection("server").doc("session");

export async function readSession(ref: DocumentReference): Promise<Partial<SessionDoc>> {
  return ((await ref.get()).data() ?? {}) as Partial<SessionDoc>;
}

// Adds the session write to a batch: the identity and routing fields are merged, and the
// provider's state replaces providerState.<id> whole (mergeFields), so a provider can drop keys.
export function addSessionWrite(batch: WriteBatch, ref: DocumentReference, fields: Omit<SessionDoc, "providerState">,
                                providerId: string, state: Record<string, unknown>): void {
  // An undefined value is rejected by the Admin SDK, and a mergeFields path missing from the data
  // throws, so absent fields are dropped before both are built.
  const present = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  const data = { ...present, providerState: { [providerId]: state }, updatedAt: FieldValue.serverTimestamp() };
  const paths = [...Object.keys(present), "updatedAt"].map(k => new FieldPath(k));
  batch.set(ref, data, { mergeFields: [...paths, new FieldPath("providerState", providerId)] });
}
```

```ts
// learner.ts
export interface LearnerDoc {
  owner: Record<string, any>;
  learnerId: string;
  providerState?: Record<string, Record<string, unknown>>;
}

const CLASS_FIELDS = ["platform_id", "platform_user_id", "context_id"];

// The student's server-only doc for one class (B4), shared by their conversations in every
// offering of the class. Null for anything but a learner conversation with a usable class id.
export function learnerRef(db: Firestore, c: Conversation, owner: Record<string, any>): DocumentReference | null {
  if (c.type !== "learner" || owner.run_key !== undefined || !owner.platform_id) {
    return null;
  }
  const ctx = String(owner.context_id ?? "");
  if (ctx === "" || ctx.includes("/")) {
    return null;
  }
  return db.doc(`sources/${c.source}/chats/${c.uid}/classes/${ctx}`);
}

// Reads the class doc, creating it with a fresh pseudonym the first time. create() fails when
// another drain created it first, and the re-read returns that drain's id, so a class has one.
export async function ensureLearner(ref: DocumentReference, owner: Record<string, any>): Promise<LearnerDoc> {
  const snap = await ref.get();
  if (snap.exists) {
    return snap.data() as LearnerDoc;
  }
  const doc: LearnerDoc = {
    owner: Object.fromEntries(CLASS_FIELDS.filter(f => owner[f] !== undefined).map(f => [f, owner[f]])),
    learnerId: `ap-${randomUUID()}`,
  };
  try {
    await ref.create({ ...doc, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
    return doc;
  } catch (e: any) {
    if (e?.code !== 6) {   // gRPC ALREADY_EXISTS
      throw e;
    }
    return (await ref.get()).data() as LearnerDoc;
  }
}

export function addLearnerStateWrite(batch: WriteBatch, ref: DocumentReference, providerId: string,
                                     state: Record<string, unknown>): void {
  batch.set(ref, { providerState: { [providerId]: state }, updatedAt: FieldValue.serverTimestamp() },
            { mergeFields: [new FieldPath("providerState", providerId), "updatedAt"] });
}
```

Tests (`learner.test.ts`, emulator): `learnerRef` is `null` for an anonymous and a `legacyLearner` conversation, a `run_key` owner, and an empty or slash-holding `context_id`; `ensureLearner` creates `learnerId` matching `/^ap-[0-9a-f-]{36}$/` that contains neither the `platform_user_id` nor the uid, returns the same id on a second call, gives a second class another id, and two concurrent calls on a missing doc return one id; `addLearnerStateWrite` replaces one provider's state and keeps another's.

```ts
// provider.ts
export interface ChatUnit {
  kind: "user" | "log";
  docs: QueryDocumentSnapshot[];
}

export interface ChatTurn {
  conversation: Conversation;
  unit: ChatUnit;
  activityId: string;                     // the unit's activity (R8)
  pageKey: string;                        // the unit's page (R8), as a string key
  assistant: AssistantEntry | null;       // null: the default provider with no entry
  owner: Record<string, any>;             // the parent's owner fields
  parent: Record<string, any>;            // the parent doc as read at the start of the turn, read-only
  session: Partial<SessionDoc>;           // read at the start of the drain, with each earlier turn's commit applied
  state: Record<string, unknown>;         // session.providerState[provider.id] ?? {}
  learner: LearnerContext | null;         // learner conversations only (R19)
}

export interface LearnerContext {
  learnerId: string;
  state: Record<string, unknown>;         // the class doc's providerState[provider.id] ?? {}
}

export interface Highlight {
  label: string;
}

export interface TurnResult {
  reply: { userText: string | null; highlights?: Highlight[] } | null;
  state: Record<string, unknown>;
  learnerState?: Record<string, unknown>; // replaces the class doc's providerState[provider.id] when present
}

export interface RecoveryRequest {
  conversation: Conversation;
  control: QueryDocumentSnapshot;         // the recovery doc
  owner: Record<string, any>;
  parent: Record<string, any>;            // read-only, as for a turn
  session: Partial<SessionDoc>;
  state: Record<string, unknown>;         // session.providerState[provider.id] ?? {}
  learner: LearnerContext | null;
}

export type RecoveryDisposition = "accepted" | "stale_or_invalid";

export interface RecoveryResult {
  disposition: RecoveryDisposition;
  state?: Record<string, unknown>;        // replaces session.providerState[provider.id] when present
  learnerState?: Record<string, unknown>; // replaces the class doc's providerState[provider.id] when present
}

export interface TutorProvider {
  readonly id: string;
  readonly maxTurnsPerDrain?: number;     // B3: absent means no cap below MAX_DRAIN_TURNS
  processTurn(turn: ChatTurn): Promise<TurnResult>;
  recover(req: RecoveryRequest): Promise<RecoveryResult>;   // called by the drain, under the lock
}

// Builds each provider on first use only: a function holds only the secrets it declares, so a
// provider is never constructed for a turn that does not need it.
export function createProviderRegistry(factories: Record<string, () => TutorProvider>) {
  const built = new Map<string, TutorProvider>();
  return {
    get(id: string): TutorProvider | null {
      if (!Object.prototype.hasOwnProperty.call(factories, id)) {
        return null;
      }
      let p = built.get(id);
      if (!p) {
        p = factories[id]();
        built.set(id, p);
      }
      return p;
    },
  };
}
export type ProviderRegistry = ReturnType<typeof createProviderRegistry>;

// The recovery hook for a provider that never writes delivery records: no control can match one.
export const noDeliveryRecovery = async (): Promise<RecoveryResult> => ({ disposition: "stale_or_invalid" });
```

```ts
// openai-provider.ts
interface OpenAIPageState {
  conversationId: string;
  promptInstalled: boolean;
}

export function createOpenAIProvider(args: {
  openai: ReturnType<typeof createOpenAIClient>;
  model: string;
  genericText: string;
  defaultAuthoringHost?: string;
}): TutorProvider {
  const { openai, model, genericText, defaultAuthoringHost } = args;

  // Conversations from before the seam kept their state on the parent (one page each). Read it
  // when this page has none in the session doc, so they keep their model memory; the next
  // successful turn saves it into the session doc.
  const legacyState = (turn: ChatTurn): Partial<OpenAIPageState> => {
    if (isLearnerConversation(turn.conversation)) {
      return {};
    }
    return { conversationId: turn.parent.conversationId, promptInstalled: turn.parent.promptInstalled === true };
  };

  return {
    id: "openai",
    recover: noDeliveryRecovery,
    async processTurn(turn: ChatTurn): Promise<TurnResult> {
      // Keyed by activity and page: page ids can repeat across a sequence's activities.
      const key = `${turn.activityId}/${turn.pageKey}`;
      const pages = (turn.state.pages ?? {}) as Record<string, OpenAIPageState>;
      const saved: Partial<OpenAIPageState> = pages[key] ?? legacyState(turn);
      const userData = turn.unit.kind === "user" ? turn.unit.docs[0].data() : undefined;

      let conversationId = saved.conversationId;
      if (!conversationId) {
        conversationId = await createConversation(openai);
      }
      if (!saved.promptInstalled) {
        const prompt = await composePageSystemPrompt(turn, userData, genericText, defaultAuthoringHost);
        await installDeveloperPrompt(openai, conversationId, prompt);
      }
      const input: TutorInputMessage[] = turn.unit.kind === "user"
        ? [{ role: "user", content: String(userData?.text ?? "") }]
        : [{ role: "developer", content: buildLogBatchEnvelope(turn.unit.docs) }];
      const { userText } = await createTutorResponse(openai, { model, conversationId, input });

      return {
        reply: turn.unit.kind === "user" ? { userText } : null,
        state: { ...turn.state, pages: { ...pages, [key]: { conversationId, promptInstalled: true } } },
      };
    },
  };
}
```

`composePageSystemPrompt(turn, userData, genericText, defaultAuthoringHost)` is today's function (`drain.ts:150-168`) with `params.activityId` replaced by `turn.activityId` and `params.pageId` by `turn.pageKey`; on a learner conversation `resolveActivityUrl`'s mismatch check compares the doc's `activityId` with itself, so the fetch id is the doc's (R2), still on an allowlisted host; `findPage` (`drain.ts:84-93`, now in `find-page.ts`) throws `PermanentUnitError(..., "PAGE_NOT_FOUND")`. `composePagePrompt` and `buildLogBatchEnvelope` move unchanged with their comments.

Tests (`openai-provider.test.ts`, no emulator): a fake OpenAI client as in `drain.test.ts` and a stubbed activity fetch (the drain tests' `stubActivityFetch`, moved to a shared `functions/src/chat/test-helpers.ts`). A first user turn on a learner conversation creates a conversation, installs the prompt, replies, and returns `state.pages["<activityId>/<pageKey>"]`; a second turn on another page key creates a second conversation (two `conversations.create` calls, two page entries); a turn on a page of another activity in the same offering fetches that activity (the stub records the URL) and adds a third page entry; two activities that share page id 1000 get two conversations and two entries (`"1/1000"` and `"2/1000"`), the second turn making its own `create` call; a turn on a page with saved state makes no `create` or install call; an anonymous turn with no page state uses the parent's `conversationId` and `promptInstalled` (no `create`, no install) and returns them in `state`; a learner turn ignores a parent `conversationId`; a log unit returns `reply: null` with state; an OpenAI rejection propagates with its message (the drain codes it `PROVIDER_ERROR`); an unknown page throws `PermanentUnitError` `PAGE_NOT_FOUND`; `recover` resolves `{disposition: "stale_or_invalid"}` with no `state`.

---

### Drain on the seam: pages, routing, session state and error codes

**Summary**: `processAndDrain` takes the conversation, the registry and the assistant index; it splits units by activity and page, checks owners, routes by entry, applies `pageIds`, writes replies with `activityId`, `pageId` and `sourceMessageId`, keeps provider state in the session doc and the learner class doc and writes `errorCode` (R8 to R19). The trigger builds the new context for today's path only, so this step is a refactor plus the contract fields for anonymous and old conversations.

**Files affected**:
- `functions/src/chat/drain.ts`: the refactor below.
- `functions/src/chat-tutor.ts`: builds the registry, the loader and the conversation for today's path; writes `errorCode` in its catch.
- `functions/src/chat/drain.test.ts`: `ctxFor` builds the new context; new emulator tests.
- `functions/src/chat/openai.ts`: comments only. The header and `createConversation`'s comment say the conversation id is stored on the per-page parent doc; they now say the caller keeps it in the provider's state.

**Estimated diff size**: ~480 lines (drain ~230, trigger ~40, tests ~210)

`DrainContext` becomes:

```ts
export interface DrainContext {
  conversation: Conversation;
  parentRef: ParentRef;
  messagesCol: MsgCol;
  providers: ProviderRegistry;
  loadAssistants: () => Promise<AssistantIndex>;
}
```

Changes in `drain.ts`, in the order the loop meets them:
- At the start, read the parent (`p0`, as today) and the session doc. `owner` is `pickOwnerFields(p0)`; the lock has just created the parent with the triggering doc's owner fields, so it is never empty for a conversation with client docs.
- **Owner check (R11).** Before `extractUnit`, walk the head of `pending`: a doc for which `!sameOwner(owner, doc)` (or, on a learner conversation, `String(doc.resource_link_id) !== conversation.offeringId`) is stepped over: log `[chat] skipping doc ${id} not owned by the conversation`, set `lastSnap` to it and persist the cursor in one parent `set` (`lastProcessedCreatedAt`, `lastProcessedMessageId`), as the poison-pill branch does, and `continue` without touching `skippedError`.
- **Activity and page split (R8).** `extractUnit(pending, sameUnit = () => true)` gains an optional `sameUnit(first, next)` predicate, so the existing pure tests (whose fake snapshots have no `data()`) call it unchanged; the drain passes one comparing `placeOf(conversation, d.data())` (activity and page) and the owner check: a log run also ends at the first doc whose activity or page differs from the first log's, or that fails the owner check. The unit's `place` is `placeOf(conversation, unit.docs[0].data())`; a `null` place (a learner doc without integer `activityId` and `pageId`, which the rules prevent) is a `PermanentUnitError(..., "PAGE_NOT_FOUND")`.
- **Routing (R16, R24).** For a learner conversation, `index = await ctx.loadAssistants()` once per drain; the host is `activityHost(unit.docs[0].get("activityUrl"))` (`new URL(url).hostname` when it parses and is in `AUTHORING_HOSTS`, else `undefined`), which the rules make present on every learner `user` and `log` doc; `assistant = host ? resolveAssistant(index, host, place.activityId) : null`, so each unit routes by its own activity. There is no fallback to the project's `AUTHORING_HOST` for routing. Other conversations use `assistant = null`. After the `pageIds` check below (so a log on a page the entry does not enable is stepped over even when the entry's provider is not registered, R17), `providerId = assistant?.provider ?? DEFAULT_PROVIDER_ID`; `provider = ctx.providers.get(providerId)`, and `null` throws `PermanentUnitError("no provider implementation for ${providerId}", "PROVIDER_UNAVAILABLE")` inside the unit's `try`.
- **pageIds (R17).** With `assistant?.pageIds`, a page key not in it (compared as strings): a `log` unit moves `lastSnap` and the persisted cursor to its last doc (one parent `set`, as the owner skip does) and continues without touching `skippedError`; a `user` unit throws `PermanentUnitError("page ${key} is not enabled for assistant ${assistant.id}", "PAGE_NOT_ENABLED")`.
- **Learner class doc (R19).** On a learner conversation, inside the first unit's `try`: `ref = learnerRef(db, conversation, owner)`; a `null` ref, or a class doc whose `owner` fails `sameOwner` against `owner` (compared on its own three fields), throws `PermanentUnitError(..., "INTERNAL_ERROR")`, so no provider is called; otherwise `learner = await ensureLearner(ref, owner)`, read once per drain and updated in memory after each commit. Other conversations have `learner = null`.
- **The turn.** `processUnit` is replaced by `provider.processTurn({conversation, unit, activityId: place.activityId, pageKey: place.pageKey, assistant, owner, parent: <the parent re-read just before the call>, session, state: session.providerState?.[providerId] ?? {}, learner: learner && {learnerId: learner.learnerId, state: learner.providerState?.[providerId] ?? {}}})`, inside today's `try` (`drain.ts:314-338`). The skip branch also records `skippedCode = e.code ?? "INTERNAL_ERROR"`. A throw from `processTurn` that is neither a `PermanentUnitError` nor a `ChatTurnError` is rethrown as `ChatTurnError("PROVIDER_ERROR", <same message>)` by `asProviderError(fn)` (in `codes.ts`, beside `errorCodeOf`), so B3's mapping holds for every provider without each one wrapping its own calls; the drain's own failures (the turn limit, a failed read or commit) stay plain errors and reach the trigger as `INTERNAL_ERROR`.
- **The commit (`drain.ts:341-353`).** One batch: the assistant doc when `unit.kind === "user"` and `reply` is not null (`{kind: "assistant", userText, createdAt, activityId: pageIdValue(place.activityId), pageId: pageIdValue(place.pageKey), sourceMessageId: last.id, ...owner}`, plus `highlights` when non-empty); `addSessionWrite` with `conversationType`, `uid` and `offeringId` (learner) or `activityId` and `pageId` from the path (anonymous and old) as `pageIdValue`s, `owner`, `assistantId: assistant?.id ?? null`, and `provider: providerId`; `addLearnerStateWrite` when the result has `learnerState`; and the parent cursor. The parent no longer receives `conversationId` or `promptInstalled`. After the commit the in-memory `session` takes the written fields and state, so the next unit in the same drain sees them.
- **Settling.** The idle commit (`drain.ts:299-303`) writes `errorCode: skippedCode` beside `error` when settling to `error`, and deletes `errorCode` with `error` when settling to `idle`; the poison-pill parent write (`:332-336`) leaves `errorCode` for the idle commit, like `status`.
- `pickOwnerFields`, `buildLogBatchEnvelope` and `processUnit` leave `drain.ts`; the window guard, `DRAIN_BATCH`, `MAX_DRAIN_TURNS`, `MAX_COALESCED_LOGS` and the turn-limit throw are unchanged.

`acquireLock(parentRef, ownerFields, accept = () => true)` gains an optional `accept: (parent) => boolean` (the existing lock test calls it with two arguments): when the parent exists and `accept(parent.data())` is false, it returns `false` without writing, and the trigger logs the refusal. The trigger passes `(p) => sameOwner(pickOwnerFields(p), doc)` (R11's check before the lock).

`chat-tutor.ts` (today's export only, in this step): builds `providers = createProviderRegistry({ openai: () => createOpenAIProvider({openai: createOpenAIClient(openaiKey.value()), model: openaiModel.value(), genericText: CHAT_GENERIC_PROMPT, defaultAuthoringHost}) })` and a module-level `loadAssistants = createAssistantLoader(firestoreAssistantReader(admin.firestore()))` (built on first use); the conversation is `legacyConversation(context.params, doc)`. The catch writes `{status: "error", error, errorCode: errorCodeOf(e)}`.

Tests (`drain.test.ts`): `ctxFor` takes a fake registry whose `openai` factory wraps the existing fake client with `createOpenAIProvider`, and `freshPaths` keeps building old-path conversations; the existing eight emulator tests then run unchanged in what they assert (they seed `conversationId` and `promptInstalled` on the parent, which the legacy read covers). New emulator tests:
- A learner offering conversation with user docs on activity 1 page 11 and activity 2 page 21, and logs on page 11 then page 21: two OpenAI conversations, the logs split into two units, the stub fetch called for both activities, replies carrying `activityId` 1 and 2, `pageId` 11 and 21 and `sourceMessageId` of their user docs, `resource_link_id` on the replies and parent, the session doc holding `providerState.openai.pages` for both pages, and the parent carrying no `conversationId`, `promptInstalled` or other key outside `status`, `lockedAt`, the cursor and the owner fields (its key set compared exactly).
- An anonymous conversation with legacy parent state: no `conversations.create`, the session doc afterwards holds the legacy id, and no `classes` doc exists under any `chats/{uid}`.
- Two offerings in one class (77 and 78, same `class_hash`) routed to a fake provider that returns `learnerState: {session: "s-<offeringId>"}` only when `learner.state` is empty and records what it saw: offering 77's turn creates the class doc; offering 78's turn sees the same `learnerId` and `{session: "s-77"}` and returns no `learnerState`, so the class doc still holds `{session: "s-77"}`; each offering has its own parent, session doc and reply. A third offering in another class gets another `learnerId` and empty state.
- A class doc seeded with another student's `owner`: the user doc settles `status:"error"`, `errorCode: "INTERNAL_ERROR"`, and the fake is never called.
- An entry with `pageIds: [1]`: a page-2 log advances the cursor with no provider call and `status` stays `idle`; a page-2 user doc settles `status:"error"`, `errorCode: "PAGE_NOT_ENABLED"`; a later page-1 user doc is answered and the conversation settles `idle` with `errorCode` deleted.
- An entry whose provider is `foreverlearning` (not registered): the user doc settles with `PROVIDER_UNAVAILABLE`, and the fake OpenAI is never called.
- Routing a log-only conversation by the log's own host: with an entry on `authoring.concord.org` activity 14384 whose provider is a counting fake registered as `fake`, a learner log doc with `activityId: 14384` and `activityUrl: "https://authoring.concord.org/sequences/855"` reaches the fake (one call, the OpenAI fake untouched), and the same log with a staging `activityUrl` reaches OpenAI.
- A doc with another learner's owner fields on an old-path conversation: never answered, cursor moves past it, `status` ends `idle` with no `errorCode`.
- A transient fetch failure (the stub returns 404) leaves `status` to the trigger and throws `ChatTurnError` with `ACTIVITY_FETCH_FAILED` (asserted through `errorCodeOf` on the rejection), and an OpenAI rejection (`503 upstream unavailable`) throws `ChatTurnError` with `PROVIDER_ERROR` and the same message, so the existing `toThrow(/503/)` checks still hold.
- `extractUnit` (pure): a log run stops at a page change, at an activity change with the same page id, and at a non-owned doc.

The entry used by the routing tests comes from a fake `loadAssistants` returning `indexAssistants({...})`, so these tests do not depend on the seed.

---

### Learner triggers, create-only handling and the recovery hook

**Summary**: The new learner export and one handler shared with today's (R7, R18, B2). Every trigger now acts only on a doc's creation; a `recovery` doc takes the lock and runs the drain, which hands the control to the provider's `recover` before the queue.

**Files affected**:
- `functions/src/chat-tutor.ts`: the two exports, the secret and params, and the handler's `deps`; header comment.
- `functions/src/chat/handle-create.ts` (new): `handleMessageCreate`, moved out of `chat-tutor.ts` so jest can load it.
- `functions/src/chat/recovery.ts` (new), `recovery.test.ts` (new, emulator; imports `handle-create.ts`, never `chat-tutor.ts`).
- `functions/src/chat/drain.ts`: `DrainContext` gains an optional `recovery` control, run by `runRecovery` after the parent and session are read and before the loop; the header's "registers the onWrite trigger" names the triggers and `handle-create.ts`.
- `functions/src/index.ts`: export the new trigger; the "per-page AI chat tutor trigger" comments on the import and export describe both.

**Estimated diff size**: ~280 lines

```ts
const LEGACY_MESSAGES = "sources/{source}/chats/{key}/activities/{activityId}/pages/{pageId}/messages/{messageId}";
const LEARNER_MESSAGES = "sources/{source}/chats/{uid}/offerings/{offeringId}/messages/{messageId}";

const tutorFunction = () => functions.runWith({ secrets: [openaiKey] }).firestore;

// The existing export keeps its onWrite registration (a deployed function's trigger type cannot be
// changed in place); it ignores everything but a creation, as the new export's onCreate does.
export const chatTutorOnWrite = tutorFunction().document(LEGACY_MESSAGES).onWrite((change, context) => {
  if (change.before.exists || !change.after.exists) {
    return null;
  }
  return handleMessageCreate(change.after, legacyConversation(context.params, change.after.data()));
});

export const chatTutorLearner = tutorFunction().document(LEARNER_MESSAGES)
  .onCreate((snap, context) => handleMessageCreate(snap, learnerConversation(context.params)));
```

`handleMessageCreate(snap, conversation, deps)` lives in `functions/src/chat/handle-create.ts`, which imports `firebase-admin` and the chat modules but not `firebase-functions`: jest cannot load `firebase-functions` unmocked (its identity module requires `firebase-admin/auth`, which the resolver does not find; checked with a throwaway test), and `recovery.test.ts` has to run the handler's owner check. `deps` is `{providers: () => ProviderRegistry, loadAssistants}`, built in `chat-tutor.ts` from the secret and params. On a learner conversation a doc whose `resource_link_id` is not the path's `{offeringId}` is logged and ignored before the lock (R11; the rules already deny it, so this guards Admin-written docs). `kind` `user` or `log` runs today's body (owner fields, `acquireLock` with the owner check, `processAndDrain`, the catch with `errorCode`); `kind` `recovery` first reads the parent, and a missing parent or one whose owner fields differ from the control's gets `consumeControl(doc, "stale_or_invalid")` with no lock and no provider call; otherwise it runs the same body with `recovery: snap` in the drain context. When `acquireLock` returns `false` (another invocation holds the lock) the control is left unconsumed and logged (B3 says when AP can send one then). Anything else, a `receipt` included (REPORT-214 adds its relay here), returns `null`. `parentRef` is `db.doc(conversation.parentPath)`, never built from a doc field.

```ts
// recovery.ts
// A recovery control is consumed once: processedAt and disposition are set in a transaction that
// first checks processedAt is absent, so a redelivered event changes nothing. Runs under the
// conversation lock, before the drain's loop, so it is ordered with every turn.
export async function runRecovery(ctx: DrainContext, control: QueryDocumentSnapshot, parent: Record<string, any>,
                                  session: Partial<SessionDoc>,
                                  learner: { ref: DocumentReference; doc: LearnerDoc } | null): Promise<void> {
  const providerId = session.provider ?? DEFAULT_PROVIDER_ID;
  const provider = ctx.providers.get(providerId);
  const result: RecoveryResult = provider
    ? await asProviderError(() => provider.recover({ conversation: ctx.conversation, control, owner: pickOwnerFields(parent), parent,
                               session, state: session.providerState?.[providerId] ?? {},
                               learner: learner && { learnerId: learner.doc.learnerId, state: learner.doc.providerState?.[providerId] ?? {} } }))
    : { disposition: "stale_or_invalid" };
  await consumeControl(control, result.disposition, providerId,
    result.state && sessionRef(ctx.parentRef), result.state,
    result.learnerState && learner?.ref, result.learnerState);
}

export async function consumeControl(control: QueryDocumentSnapshot, disposition: RecoveryDisposition,
                                     providerId?: string,
                                     sessionRef?: DocumentReference, state?: Record<string, unknown>,
                                     learnerRef?: DocumentReference, learnerState?: Record<string, unknown>): Promise<boolean> {
  return admin.firestore().runTransaction(async tx => {
    const fresh = await tx.get(control.ref);
    if (fresh.get("processedAt") !== undefined) {
      return false;
    }
    tx.update(control.ref, { processedAt: FieldValue.serverTimestamp(), disposition });
    for (const [ref, value] of [[sessionRef, state], [learnerRef, learnerState]] as const) {
      if (ref && value && providerId) {
        tx.set(ref, { providerState: { [providerId]: value }, updatedAt: FieldValue.serverTimestamp() },
               { mergeFields: [new FieldPath("providerState", providerId), "updatedAt"] });
      }
    }
    return true;
  });
}
```

`asProviderError` is the same wrapper the drain puts around `processTurn`, imported from `codes.ts` (not from `drain.ts`, which imports this module), so a throw from `recover` is coded as a turn's is.

In `processAndDrain`, after `p0` and the session are read: `if (ctx.recovery) { await runRecovery(ctx, ctx.recovery, p0, session, learnerOrNull); session = await readSession(sessionRef(parentRef)); }`, where `learnerOrNull` is the drain's learner class doc and its ref (read as for a turn, `null` off the learner path or when it cannot be built), re-read after the recovery as the session is, then the loop runs as for a `user` doc, so queued work drains and the conversation settles as usual. A throw from `recover` reaches the trigger's catch like a turn's, leaving the control unconsumed.

Tests (`recovery.test.ts`, emulator): a recovery doc (with `activityId` and `pageId`) on a learner conversation whose session names `openai` ends with `disposition: "stale_or_invalid"` and `processedAt`, the parent's fields other than `status` and `lockedAt` are unchanged (compared before and after) and `status` ends `idle`; a `user` doc queued before the control (written with the admin SDK so no trigger answered it) is answered by the recovery's drain, which shows the queue drains after a control; a second `consumeControl` on the same doc returns `false` and leaves `processedAt` as the first set it; a control with another owner's fields, run through `handleMessageCreate`, is `stale_or_invalid`, never calls the provider (a fake counting `recover` calls stays at 0) and leaves the parent's `status` and `lockedAt` untouched; a fake provider registered under the session's `provider` that returns `{disposition: "accepted", state: {n: 1}}` leaves the control `accepted` and the session doc's `providerState.<id>` equal to `{n: 1}`, with another provider's state kept; one that also returns `learnerState: {s: 2}` leaves the class doc's `providerState.<id>` equal to `{s: 2}`. A `receipt` doc run through `handleMessageCreate` returns `null`, creates no parent and calls no provider.

---

### Per-provider turn cap and the wake trigger

**Summary**: `TutorProvider.maxTurnsPerDrain` and the hand-off to a fresh invocation (B2, B3, R12), so REPORT-214 sets one ForeverLearning turn per invocation by addition. No provider in this story sets it, so OpenAI's drains are unchanged.

**Files affected**:
- `functions/src/chat/drain.ts`: the turn count and the hand-off; `acquireLock` names the "no `lockedAt`" case.
- `functions/src/chat/handle-create.ts`: the lock-and-drain body shared by `handleMessageCreate` and the new `handleWake`.
- `functions/src/chat/conversation.ts`: `wakeConversation(data)`.
- `functions/src/chat-tutor.ts`, `functions/src/index.ts`: the `chatTutorWake` export.
- `functions/src/chat/turn-cap.test.ts` (new, emulator); `drain.test.ts`: one lock case.

**Estimated diff size**: ~180 lines

In `processAndDrain`, beside `skippedError`: `turns`, a map from provider to the `user` units it has run in this invocation, and `capReached()`, true when any provider with `maxTurnsPerDrain` has run that many. After each `user` unit that reached a provider (answered, or stepped over by the provider's `PermanentUnitError`), that provider's count goes up by one; `log` units never count (B3), and an uncapped provider's turns never count toward another's cap. At the top of the loop, once the next unit is built: `if (unit.kind === "user" && capReached()) { await handOff(ctx); return; }`, so logs queued behind the last allowed turn still run in this invocation. `MAX_DRAIN_TURNS` and its throw stay as they are for providers with no cap.

```ts
// drain.ts
export const WAKE_COLLECTION = "chatWakes";

// Ends this invocation with work still queued: frees the lock (status stays "generating", so AP keeps
// showing the tutor at work) and asks chatTutorWake to drain the rest in a fresh invocation.
async function handOff(ctx: DrainContext): Promise<void> {
  const db = admin.firestore();
  const batch = db.batch();
  batch.set(ctx.parentRef, { lockedAt: admin.firestore.FieldValue.delete() }, { merge: true });
  batch.set(db.collection(WAKE_COLLECTION).doc(), {
    conversation: wakeFields(ctx.conversation),
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  await batch.commit();
}
```

`wakeFields` copies the `Conversation`'s defined string fields (the Admin SDK rejects `undefined` values). `acquireLock` computes `stale` as `!lockedAt || Date.now() - lockedAtMs > STALE_LOCK_MS`; today's arithmetic already treats a missing `lockedAt` as stale (`lockedAtMs` is 0, `drain.ts:373-374`), and the hand-off relies on it, so it is spelled out and tested.

`conversation.ts` gains `wakeConversation(data): Conversation | null`: it accepts only the three types with string params, and rebuilds the conversation through the same builders as the triggers (`learnerConversation`, and the legacy builder with the stored type), so `parentPath` always comes from the params, never from a stored path.

`handle-create.ts`: today's body after the owner check (`acquireLock`, `processAndDrain`, the catch with `errorCode`) becomes `lockAndDrain(conversation, ownerFields, deps, trigger, recovery?)` (`trigger` names the message or wake doc in the logs), which `handleMessageCreate` calls. `handleWake(snap, deps)` deletes the wake doc, returns when `wakeConversation` gives `null` or the parent does not exist, and otherwise calls `lockAndDrain(conversation, pickOwnerFields(parent), deps, trigger)`; a `false` from `acquireLock` means another invocation holds the lock and will drain the queue.

```ts
// chat-tutor.ts
export const chatTutorWake = tutorFunction().document(`${WAKE_COLLECTION}/{wakeId}`)
  .onCreate((snap) => handleWake(snap, deps));
```

It shares the other exports' secrets and stays no-retry. No rules change: `chatWakes` falls under the default deny (`firestore.rules:9-11`).

Tests (`turn-cap.test.ts`, emulator, a fake registry as in `recovery.test.ts`):
- A stub provider registered as `openai` with `maxTurnsPerDrain: 1` and two queued `user` docs, written with the admin SDK on an anonymous conversation. `handleMessageCreate` on the first doc gives exactly one assistant doc, with `sourceMessageId` of the first user doc, plus a parent with `status: "generating"` and no `lockedAt`, and exactly one `chatWakes` doc. `handleWake` on that doc gives a second assistant doc for the second user doc, created after the first, with `status: "idle"`, no `chatWakes` docs left, and the stub called twice in order.
- The same docs with a stub without the setting give both replies in one invocation and no `chatWakes` doc.
- With `maxTurnsPerDrain: 1`, a queue of one `user` doc, then a `log` doc, then a second `user` doc: the first invocation calls the stub for the user doc and the log doc, gives one assistant doc and one `chatWakes` doc, and leaves the cursor at the log doc; the wake answers the second user doc.
- With `maxTurnsPerDrain: 2` and the same queue, one invocation answers both user docs and writes no `chatWakes` doc; if log units counted, the second user doc would wait for a wake.
- With `maxTurnsPerDrain: 1` and a stub that throws `PermanentUnitError` on the first user doc, the second user doc waits for the wake: a stepped-over user unit counts.
- A wake for a conversation whose lock is held (fresh `lockedAt`) calls no provider and leaves the parent unchanged.

The lock case added to `drain.test.ts`: a parent with `status: "generating"` and no `lockedAt` is acquired. The per-provider count in `drain.test.ts`: a learner conversation with one turn for an uncapped provider then three for a provider capped at 2 answers two of the three and hands the third to a wake.

The README section (Docs step) lists `chatTutorWake` with the triggers.

---

### Assistant entries file and seed script

**Summary**: The write side of the entries (R20 to R22): the JSON file with the dev entries for 855 and 856, a pure builder that validates and expands it, and a thin CLI that writes `config/chatAssistants`.

**Files affected**:
- `functions/chat-assistants.json` (new).
- `functions/src/chat/seed-assistants.ts` (new), `seed-assistants.test.ts` (new).
- `functions/scripts/seed-chat-assistants.js` (new).
- `functions/package.json`: `"seed:chat-assistants": "npm run build && node scripts/seed-chat-assistants.js"`.

**Estimated diff size**: ~420 lines (file ~40, builder ~170, CLI ~50, tests ~160)

`functions/chat-assistants.json`:

```json
{
  "report-service-dev": [
    {
      "id": "wildfire-855",
      "enabled": true,
      "provider": "foreverlearning",
      "activityUrls": [],
      "sequenceUrls": ["https://authoring.concord.org/api/v1/sequences/855.json"],
      "intro": null,
      "view": "page",
      "studentCanChooseView": false,
      "forwardLogsWhileClosed": true,
      "pageIds": [164319, 164320, 164321, 164327, 164328, 164329, 164330, 164335, 164338, 164340, 164347]
    },
    {
      "id": "wildfire-856",
      "enabled": true,
      "provider": "foreverlearning",
      "activityUrls": [],
      "sequenceUrls": ["https://authoring.concord.org/api/v1/sequences/856.json"],
      "intro": null,
      "view": "page",
      "studentCanChooseView": false,
      "forwardLogsWhileClosed": true,
      "pageIds": [164362, 164363, 164364, 164369, 164370, 164371, 164372, 164378, 164380, 164382, 164387]
    }
  ],
  "report-service-pro": []
}
```

`intro` is `null` until someone writes one (see Open Questions).

```ts
// seed-assistants.ts
export type FetchJson = (url: string) => Promise<any>;

export interface SeedInput {
  id: string; enabled: boolean; provider: string; activityUrls: string[]; sequenceUrls: string[];
  intro: string | null; view: AssistantView; studentCanChooseView: boolean; forwardLogsWhileClosed: boolean;
  pageIds?: number[];
}

// Validates the project's entries, expands sequences on their own authoring host, and returns the
// doc to write. Throws one Error listing every problem, so nothing is written from a bad file.
export async function buildAssistantConfig(entries: unknown, fetchJson: FetchJson): Promise<AssistantConfigDoc>
```

What `buildAssistantConfig` checks and does, per entry:
- `id` a non-empty string, unique in the list; `enabled`, `forwardLogsWhileClosed` and `studentCanChooseView` booleans; `provider` in `KNOWN_PROVIDER_IDS`; `view` one of `ASSISTANT_VIEWS`; `intro` a string or `null`; `pageIds` absent or a non-empty array of integers; no other keys (a misspelled key is an error, not ignored).
- Every URL normalizes (`normalizeResourceUrl`) to the right type (`activityUrls` to activities, `sequenceUrls` to sequences) on a host in `AUTHORING_HOSTS`, since turns can fetch only those.
- Each sequence is fetched from `https://<host>/api/v1/sequences/<id>.json`; its `activities[].id` become activity keys on the same host, and its `activities[].pages` give the visible page ids (`getVisiblePages`). Each listed activity is fetched through `getActivityResource` for its pages.
- `pageIds`, when present, must all be visible pages of the entry's activities.
- Across enabled entries, no key (sequence or activity) belongs to two entries.
- Output: `assistants` (each entry without `activityUrls` and `sequenceUrls`), `resources` (`{key, assistantId}` for every key of every enabled entry), `seededFrom` left for the CLI to fill.

`scripts/seed-chat-assistants.js` (CommonJS, run after the build): `--project report-service-dev|report-service-pro` (required) and `--emulator` (sets `FIRESTORE_EMULATOR_HOST=localhost:9090` when not set, and is refused with any project but `report-service-dev`, the emulator's project, so the dev list is the one it writes); reads `../chat-assistants.json`, picks the project's list, calls `buildAssistantConfig` from `../lib/chat/seed-assistants` with a `fetch`-based `fetchJson` (8 s timeout, `application/json` required), adds `seededAt` and `seededFrom` (`git rev-parse HEAD`), prints a summary (entries, keys, pages), and writes the doc with `admin.initializeApp({projectId})` and application default credentials. `--dry-run` prints the doc without writing.

Tests (`seed-assistants.test.ts`, a stub `fetchJson` serving a two-activity sequence): a valid entry expands to its sequence key and both activity keys; each validation failure above is reported (a table of bad entries, each asserting its own message); an overlap between two enabled entries is refused and between an enabled and a disabled one is not; a `pageIds` id on a hidden page is refused; a disabled entry is in `assistants` but contributes no `resources`. One test loads the real `functions/chat-assistants.json`, asserts both project keys exist and the dev list has two entries with `view: "page"` and `studentCanChooseView: false`, and builds the dev list against a stub serving recorded 855 and 856 sequence JSON trimmed to ids and pages (fixtures `functions/src/chat/fixtures/sequence-855.json` and `sequence-856.json`, about 2 KB each), so the checked-in `pageIds` are proven to be visible pages.

---

### Docs, deploy notes and the dev seed

**Summary**: `functions/README.md` (R26); seed the dev project once deployed (R22).

**Files affected**:
- `functions/README.md`: a "Chat tutor" section.

**Estimated diff size**: ~120 lines

The section covers: the conversation paths (one learner conversation per student per offering; anonymous and old) and who may write each kind (B1, linking AP-156's contract for the docs' fields); the two message triggers and create-only handling, and `chatTutorWake` with the per-provider turn cap; the provider seam, the registry, the session doc at `{parent}/server/session` and the learner class doc at `chats/{uid}/classes/{context_id}` with its pseudonym (R19); the error codes (B6); the assistant entries file, each field (with `view` and `studentCanChooseView` as AP display settings the backend ignores), and the per-project lists; the seed script (`npm run seed:chat-assistants -- --project report-service-dev`, `--dry-run`, `--emulator`, ADC login), the one-minute cache, and re-running the seed when a listed sequence gains or loses an activity (until then `matchAssistant` matches the sequence while turns on the new activity route to the default provider); `matchAssistant`'s request and response; the deploy order (`firebase deploy --only firestore:rules,firestore:indexes` without `--force`, then functions); the OpenAI smoke test after each `report-service-dev` deploy (an anonymous run of a published authoring activity, `?activity=<authoring activity URL>&chat=true`, one typed question answered, and the session doc and assistant doc checked in the console; not a sample activity, which has no `id` and whose `activityUrl` is its bare name, so the backend rejects it as an invalid URL); and the cleanup PR that removes the old learner path once AP-156 is released everywhere.

After merge and deploy to `report-service-dev`: run the seed for `report-service-dev`, then the smoke test. Production gets the rules and functions in the normal release, and no seed.

## Open Questions

<!-- Implementation-focused questions only. Requirements questions go in requirements.md. -->

### RESOLVED: Judgment call: the seed script's validation lives in TypeScript under `src/`, the CLI in `scripts/`
**Context**: The seed script must use the same normalizer as `matchAssistant` and the drain (B7).
**Options considered**:
- A) A pure, tested `seed-assistants.ts` in `src/chat/`, compiled with the functions, and a thin CommonJS CLI that requires it from `lib/`.
- B) A standalone script with its own copy of the normalizer.

**Decision**: A. One normalizer, and the validation runs under jest like the rest of the chat code; B would be a second copy of the value that has to agree.

### RESOLVED: Judgment call: keep `chatTutorOnWrite` as `onWrite`
**Context**: R7 asks every trigger to act only on a creation. The new exports use `onCreate`.
**Options considered**:
- A) Keep the existing export's `onWrite` registration and ignore anything that is not a creation.
- B) Switch it to `onCreate`.

**Decision**: A. The guard gives the same behavior with no change to the deployed trigger every current AP build uses. firebase-tools does not refuse the switch (its planner, `checkForIllegalUpdate`, refuses only a change between trigger families, and `onWrite` and `onCreate` are both background triggers), but whether Cloud Functions applies an in-place event-type change cleanly was not tested, and a failed update would need a delete and recreate, a window with no trigger on that path.

### RESOLVED: Judgment call: the parent doc is passed to providers read-only
**Context**: R15's legacy fallback needs the parent's old `conversationId`; B3 listed no parent field.
**Options considered**:
- A) `ChatTurn.parent`, the parent as read at the start of the turn, read-only (CLUE's seam passes it too).
- B) The drain converts legacy parent fields into OpenAI state before calling the provider.

**Decision**: A. B puts OpenAI's state shape in the drain. B3 in the requirements now lists `parent`.

### RESOLVED: Low confidence: an `intro` for the Wildfire entries
**Context**: The dev entries ship with `intro: null`, so AP shows no introduction (AP-156 R3). The researchers or ForeverLearning may want one; it is a one-line file edit and a seed, with no deploy.
**Options considered**:
- A) Ship `null` and add an intro when someone writes one.
- B) Write a placeholder intro now (for example "Hi, I'm Hazbot. Ask me about the simulation on this page.").

**Decision**: A (resolved without needing a decision). An intro is student-facing text in the researchers' voice (Hazbot's persona is Wildfire's), and nothing in the Jira, the plan or the researchers' answers supplies one; inventing it would put unreviewed text in front of students. AP shows no intro for `null`, and adding one later needs no deploy.

## Self-Review

Roles: Commit reviewer (does each step build and pass on its own), Test writer (can each named test be written against the harness), Senior Engineer, Operator. Each finding was checked against the code, or a throwaway emulator test, before being recorded.

### Commit reviewer

#### RESOLVED: the drain step used conversation builders defined in a later step
The drain step's trigger change needed `anonymous` versus `legacyLearner` from the path, while `legacyConversation` was introduced in the triggers step, a forward dependency (or a second copy of the rule). The builders and `conversationParentPath` now land with `Conversation` in the seam step, with their tests, and both later steps call them.

### Test writer

#### RESOLVED: the page split broke the existing pure `extractUnit` tests
`drain.test.ts:11-12` builds fake snapshots with only `id` and `get`; a page key read through `d.data()` would throw in all three coalescing tests. `extractUnit` now takes an optional `sameUnit` predicate defaulting to "same unit", so those tests run unchanged and the drain supplies the page and owner comparison.

#### RESOLVED: the lock test calls `acquireLock` with two arguments
`drain.test.ts` (the single-in-flight test) calls `acquireLock(parentRef, owner)`. The owner check's `accept` parameter is now optional, defaulting to accept.

#### RESOLVED: the drain step miscounted the existing emulator tests
The step said eleven; `drain.test.ts` has eight emulator tests beside five pure ones (13 in the emulator run of 2026-12-02).

### Senior Engineer

#### RESOLVED: the session write would throw on an absent optional field
A throwaway emulator test (deleted) confirmed that `set(..., {mergeFields: [..., new FieldPath("providerState", id)]})` replaces that provider's map whole, merges the listed top-level fields and keeps other providers' state, and that a `mergeFields` path missing from the data throws. `addSessionWrite` listed `Object.keys(fields)`, which includes keys set to `undefined` (`uid`, `offeringId`, `pageId` on anonymous conversations), and the Admin SDK also rejects `undefined` values. It now drops absent fields before building the data and the paths.

### Senior Engineer (second pass)

#### RESOLVED: B3's `PROVIDER_ERROR` for uncoded provider throws was not implemented
B3 says a throw from the provider call that is neither `PermanentUnitError` nor `ChatTurnError` is `PROVIDER_ERROR`. The plan rethrew it unchanged from the drain (`drain.ts:319` today), and the trigger's `errorCodeOf` turns a plain `Error` into `INTERNAL_ERROR`; only OpenAI's own calls were wrapped, so a REPORT-214 provider bug would have been coded `INTERNAL_ERROR`. `codes.ts` now has `asProviderError`, which the drain puts around `processTurn` and `runRecovery` around `recover`; OpenAI's private `callOpenAI` wrapper is dropped as a second copy of the same mapping.

#### RESOLVED: the owner and `pageIds` skips did not move the in-memory cursor
Both skips said to persist the cursor and `continue`, but the loop's next query starts after `lastSnap` (`drain.ts:238-245,267`), so without moving `lastSnap` the same doc comes back on every iteration until `MAX_DRAIN_TURNS` throws. Both now set `lastSnap` as the poison-pill branch does (`drain.ts:327`).

#### RESOLVED: R11's offering check before the lock was missing
R11 checks the triggering doc against the path's offering before the lock on the learner path; the handler only passed `acquireLock` the parent comparison, which does nothing when the parent is missing, so the lock would create a parent with whatever `resource_link_id` the doc had. The handler now ignores such a doc (logged) before the lock. The rules already deny it from clients, so this guards Admin-written docs only.

### Contract consumer (second pass)

#### RESOLVED: `Conversation` had no `parentPath`, which B2 lists
B2 defines `Conversation` with `parentPath`, the field REPORT-214 keys its server-only docs by; the plan's interface omitted it and offered a separate `conversationParentPath(c)`. The builders now set `parentPath`, the handler builds `parentRef` from it, and the separate function is gone.

### Test writer (second pass)

#### RESOLVED: two planned test files could not load `firebase-functions`
A throwaway jest test (deleted) importing `firebase-functions` and calling `https.onCall` failed to run: "Cannot find module 'firebase-admin/auth' from 'identity.js'", which is why `drain.ts`'s header keeps `firebase-functions` out of the drain. `match-assistant.test.ts` imported `match-assistant.ts`, and `recovery.test.ts` had to exercise the owner check in `handleMessageCreate`, which lived in `chat-tutor.ts`. A second throwaway test with `jest.mock("firebase-functions", ...)` supplying `https.HttpsError` and `https.onCall`, the pattern in `researcher-dashboard/activity-trigger.test.ts:4-17`, passed. `match-assistant.test.ts` now mocks the module, and `handleMessageCreate` moves to `functions/src/chat/handle-create.ts`, which imports only `firebase-admin` and the chat modules.


### Operator (third pass)

#### RESOLVED: an activity fetch timeout would be coded `PROVIDER_ERROR`
`fetchWithGuards` awaits `fetch()` with no catch (`fetch-activity.ts:112`), so the 8-second abort or a network failure is not one of the module's `throw`s the plan coded; a throwaway jest test (deleted) showed the `AbortError` surfacing unchanged, which `asProviderError` would turn into `PROVIDER_ERROR` against B6. `fetchWithGuards` now codes any such rejection `ACTIVITY_FETCH_FAILED`, with a test.

#### RESOLVED: the README's OpenAI smoke test used a sample activity
AP's sample activities have no `id` (AP-156 C1 gives them the dry run) and `getResourceUrl()` returns their bare name, which `resolveActivityUrl` rejects as "invalid activityUrl" (`fetch-activity.ts:46-50`). The smoke test now uses an anonymous run of a published authoring activity.

#### RESOLVED: the onWrite judgment call's rationale overstated the deploy refusal
firebase-tools 15.24's `checkForIllegalUpdate` (`lib/deploy/functions/release/planner.js`) refuses only a change of trigger family, and `onWrite` to `onCreate` is not one. The rationale now rests on not touching the deployed trigger; the decision is unchanged.

### Commit reviewer (third pass)

#### RESOLVED: comments in files no step touched describe the old contract
`openai.ts:3-4,42-43` say the conversation id is stored on the per-page parent doc (R14 moves it to the session doc), `drain.ts:5` says `chat-tutor.ts` registers "the onWrite trigger", and `index.ts:32,96` call the export the per-page trigger. The drain and trigger steps now list those comment updates.

#### RESOLVED: the run instructions cited a private note
The plan's opening pointed at a local note for the rules-test command; it now gives the command from `tests/chat-rules.test.js`'s header.

### Scope change (2026-12-03)

#### RESOLVED: one learner conversation per offering
Doug's decision (requirements Background and Self-Review): the two learner match blocks, triggers and conversation types become one (`learner`, `{uid}/offerings/{offeringId}`); `placeOf` takes the activity and page from each doc, so units split by both and route by the unit's activity; `scope` becomes `view` and `studentCanChooseView`, validated by the seed and returned by `matchAssistant` only. OpenAI's per-page state is keyed `<activityId>/<pageId>`, since page ids can repeat across a sequence's activities (AP's sample sequence reuses 1000); a provider test covers two activities sharing a page id. `delivery` docs, which REPORT-214 writes, carry both ids like replies (AP-156 C4). The rules were re-probed in the emulator (requirements' Technical Notes).

### Scope change (2026-12-04)

#### RESOLVED: the ForeverLearning session and user id are per student per class
Doug's decision on ForeverLearning's Dec 4 package (requirements Background and R19): `tutorUserId` and its `ap:class/<context_id>/users/<platform_user_id>` form are gone, since the user id must be a random pseudonym, never the portal user id. A learner class doc at `chats/{uid}/classes/{context_id}` holds the pseudonym (`learnerId`) and each provider's per-class state; the seam passes both as `learner` and saves `learnerState`, so the class's offerings share one ForeverLearning session while each keeps its own conversation. `providerOptions` is gone from the entry, the seed's checks and B9.
