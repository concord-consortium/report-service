// Tests for the drain.
//   - extractUnit (log coalescing + cap) and createdAtDate: PURE, always run.
//   - processAndDrain, acquireLock, routing and the learner path: need the Firestore emulator, with fake
//     providers and a fake OpenAI client (no network, no spend). They self-SKIP when FIRESTORE_EMULATOR_HOST
//     is unset, and run under:
//       firebase emulators:exec --only firestore --project report-service-dev "npx jest --runInBand src/chat"
import * as admin from "firebase-admin";
import { WAKE_COLLECTION, createdAtDate, extractUnit, processAndDrain, acquireLock, DrainContext } from "./drain";
import { AssistantConfigDoc, indexAssistants } from "./assistants";
import { ChatTurnError, errorCodeOf } from "./codes";
import { Conversation, learnerConversation, legacyConversation, placeOf } from "./conversation";
import { ChangeRequest, Tour } from "./directives";
import { clearActivityCache } from "./fetch-activity";
import { DeliveryFailure } from "./fl/errors";
import { handleMessageCreate, handleWake } from "./handle-create";
import { buildLogBatchEnvelope, createOpenAIProvider } from "./openai-provider";
import { PermanentUnitError } from "./permanent-error";
import { ChatTurn, TurnResult, TutorProvider, createProviderRegistry, noDeliveryRecovery } from "./provider";
import { stubActivityFetch } from "./test-helpers";

// A minimal QueryDocumentSnapshot stand-in for extractUnit (it only calls .get("kind") + reads .id/.docs).
const fakeSnap = (id: string, kind: string) =>
  ({ id, get: (k: string) => (k === "kind" ? kind : undefined) } as any);

describe("extractUnit (coalescing)", () => {
  it("returns a lone user message as its own unit", () => {
    const u = extractUnit([fakeSnap("m1", "user"), fakeSnap("m2", "log")]);
    expect(u.kind).toBe("user");
    expect(u.docs.map(d => d.id)).toEqual(["m1"]);
  });

  it("coalesces a leading run of logs into one unit, stopping at the first non-log", () => {
    const u = extractUnit([fakeSnap("l1", "log"), fakeSnap("l2", "log"), fakeSnap("u1", "user")]);
    expect(u.kind).toBe("log");
    expect(u.docs.map(d => d.id)).toEqual(["l1", "l2"]);
  });

  describe("with a unit predicate", () => {
    const learner = learnerConversation({ source: "s", uid: "u", offeringId: "77" });
    const doc = (id: string, kind: string, activityId: number, pageId: number, owner = "1") => {
      const data = { kind, activityId, pageId, platform_user_id: owner };
      return { id, data: () => data, get: (k: string) => (data as any)[k] } as any;
    };
    const samePlaceAndOwner = (first: any, next: any) => {
      const a = placeOf(learner, first.data());
      const b = placeOf(learner, next.data());
      return next.get("platform_user_id") === "1" && a?.activityId === b?.activityId && a?.pageKey === b?.pageKey;
    };
    const idsOf = (pending: any[]) => extractUnit(pending, samePlaceAndOwner).docs.map(d => d.id);

    it("stops a log run at a page change", () => {
      expect(idsOf([doc("l1", "log", 1, 11), doc("l2", "log", 1, 11), doc("l3", "log", 1, 12)])).toEqual(["l1", "l2"]);
    });

    it("stops a log run at an activity change with the same page id", () => {
      expect(idsOf([doc("l1", "log", 1, 1000), doc("l2", "log", 2, 1000)])).toEqual(["l1"]);
    });

    it("stops a log run at a doc that is not the owner's", () => {
      expect(idsOf([doc("l1", "log", 1, 11), doc("l2", "log", 1, 11, "2")])).toEqual(["l1"]);
    });
  });

  it("returns a lone interactive doc as its own unit", () => {
    const u = extractUnit([fakeSnap("i1", "interactive"), fakeSnap("i2", "interactive")]);
    expect(u.kind).toBe("interactive");
    expect(u.docs.map(d => d.id)).toEqual(["i1"]);
  });

  it("makes a run of answers a unit of its own kind, cut at a log on either side", () => {
    const pending = [fakeSnap("l1", "log"), fakeSnap("a1", "answer"), fakeSnap("a2", "answer"), fakeSnap("l2", "log")];
    const units = [];
    for (let rest = pending; rest.length > 0;) {
      const u = extractUnit(rest);
      units.push({ kind: u.kind, ids: u.docs.map(d => d.id) });
      rest = rest.slice(u.docs.length || rest.length);
    }
    expect(units).toEqual([
      { kind: "log", ids: ["l1"] }, { kind: "answer", ids: ["a1", "a2"] }, { kind: "log", ids: ["l2"] },
    ]);
  });

  it("ends a log run after a doc endsAfter marks", () => {
    const logs = ["l1", "l2", "l3"].map(id => fakeSnap(id, "log"));
    expect(extractUnit(logs, undefined, d => d.id === "l2").docs.map(d => d.id)).toEqual(["l1", "l2"]);
  });

  it("caps a coalesced log run at MAX_COALESCED_LOGS (20) — overflow drains next turn", () => {
    const logs = Array.from({ length: 25 }, (_, i) => fakeSnap(`l${i}`, "log"));
    const u = extractUnit(logs);
    expect(u.kind).toBe("log");
    expect(u.docs).toHaveLength(20);
  });
});

// A fake snapshot whose .data() returns a log doc (buildLogBatchEnvelope reads .data()).
const fakeLogSnap = (data: any) => ({ data: () => data } as any);

describe("createdAtDate", () => {
  const now = new Date(5);
  it.each<[string, unknown, Date]>([
    ["a Timestamp", admin.firestore.Timestamp.fromMillis(1796408533668), new Date(1796408533668)],
    ["an int", 1796408533668, new Date(1796408533668)],
    ["a float", 1796408533668.5, new Date(1796408533668.5)],
    ["a string", "1796408533668", now],
    ["an infinite number", Infinity, now],
  ])("reads %s", (_label, value, expected) => {
    expect(createdAtDate(value, () => now)).toEqual(expected);
  });
});

describe("buildLogBatchEnvelope", () => {
  it("emits valid JSON for a normal log run", () => {
    const env = buildLogBatchEnvelope([fakeLogSnap({ action: "change", value: 3, data: { a: 1 } })]);
    expect(() => JSON.parse(env)).not.toThrow();
    expect(JSON.parse(env).type).toBe("activity_log");
  });

  it("stays valid JSON AND bounded when a huge `data` payload blows past the cap", () => {
    const env = buildLogBatchEnvelope([fakeLogSnap({ action: "change", data: { blob: "x".repeat(50_000) } })]);
    // must not cut mid-token: still parseable, and clearly marked as truncated + bounded.
    const parsed = JSON.parse(env);
    expect(parsed.type).toBe("activity_log_truncated");
    expect(env.length).toBeLessThan(50_000);
  });
});

// ---- emulator-backed drain/lock tests (fake OpenAI) ----
const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

// The first emulator round trip of a run can take several seconds.
jest.setTimeout(20000);

const makeFakeOpenAI = () => {
  const calls = { responses: 0, conversations: 0, items: 0 };
  return {
    calls,
    conversations: {
      create: async () => { calls.conversations++; return { id: "conv_test" }; },
      items: { create: async () => { calls.items++; } },
    },
    responses: {
      create: async () => { calls.responses++; return { output_text: JSON.stringify({ userText: "a hint" }) }; },
    },
  };
};

describeEmu("processAndDrain + acquireLock [emulator, fake OpenAI]", () => {
  let db: admin.firestore.Firestore;
  let n = 0;

  beforeAll(() => {
    if (!admin.apps.length) admin.initializeApp({ projectId: "report-service-dev" });
    db = admin.firestore();
  });

  // A fresh isolated per-page path per test. The activityId is unique per test too, NOT a shared "9":
  // getActivityResource caches the fetched activity at module level keyed by the resolved URL, which is
  // built from the activityId. A shared id let one test be served the previous test's stubbed activity,
  // whose page ids do not match, turning a would-be transient failure into a findPage skip.
  const freshPaths = () => {
    const i = n++;
    const pageId = `p-${i}`;
    const activityId = `a-${i}`;
    const parentRef = db.doc(`sources/s/chats/k/activities/${activityId}/pages/${pageId}`);
    return { parentRef, messagesCol: parentRef.collection("messages"), pageId, activityId };
  };

  const openaiRegistry = (openai: any) => createProviderRegistry({
    openai: () => createOpenAIProvider({ openai, model: "test-model", genericText: "generic" }),
  });
  const noAssistants = async () => indexAssistants(undefined);

  // activityId is read back off the parent path, mirroring production where it is a path param.
  const ctxFor = (parentRef: any, messagesCol: any, openai: any, pageId: string, ownerDoc: any = { run_key: "r" }):
    DrainContext => ({
    conversation: legacyConversation({
      source: "s", key: "k", activityId: parentRef.path.split("/activities/")[1].split("/")[0], pageId,
    }, ownerDoc),
    parentRef, messagesCol,
    providers: openaiRegistry(openai),
    loadAssistants: noAssistants,
  });

  const ts = (ms: number) => admin.firestore.Timestamp.fromMillis(ms);
  const BASE = 1_700_000_000_000;

  it("drains queued turns in order, coalesces logs into one OpenAI call, and settles to idle", async () => {
    const { parentRef, messagesCol, pageId } = freshPaths();
    // The parent holds legacy conversation state, so the OpenAI provider makes no create, install or
    // activity fetch, which isolates the drain/coalescing logic from the network.
    await parentRef.set({ run_key: "anon-run-0123456789", status: "generating",
      lockedAt: admin.firestore.FieldValue.serverTimestamp(), conversationId: "conv_test", promptInstalled: true });
    await messagesCol.doc("u1").set({ kind: "user", text: "q", createdAt: ts(BASE + 1), run_key: "anon-run-0123456789" });
    await messagesCol.doc("l1").set({ kind: "log", action: "change", createdAt: ts(BASE + 2), run_key: "anon-run-0123456789" });
    await messagesCol.doc("l2").set({ kind: "log", action: "change", createdAt: ts(BASE + 3), run_key: "anon-run-0123456789" });

    const openai = makeFakeOpenAI();
    await processAndDrain(ctxFor(parentRef, messagesCol, openai, pageId));

    // user turn (1 call) + the two logs coalesced into one turn (1 call) = 2 OpenAI calls, not 3.
    expect(openai.calls.responses).toBe(2);

    const after = (await parentRef.get()).data() as any;
    expect(after.status).toBe("idle");
    expect(after.lockedAt).toBeUndefined();            // lockedAt cleared on idle
    expect(after.lastProcessedMessageId).toBe("l2");   // cursor advanced to the last coalesced log

    // Only the USER turn produces a visible reply; the coalesced log turn is absorbed silently (no
    // unprompted feedback), so exactly ONE assistant doc is persisted, carrying the owner field.
    const assistants = (await messagesCol.where("kind", "==", "assistant").get()).docs.map(d => d.data());
    expect(assistants).toHaveLength(1);
    expect(assistants[0].run_key).toBe("anon-run-0123456789");
  });

  it("resumes from the persisted cursor (does not reprocess already-drained turns)", async () => {
    const { parentRef, messagesCol, pageId } = freshPaths();
    // u1 already processed (cursor points at it); only u2 is pending.
    await messagesCol.doc("u1").set({ kind: "user", text: "old", createdAt: ts(BASE + 1), run_key: "anon-run-0123456789" });
    await messagesCol.doc("u2").set({ kind: "user", text: "new", createdAt: ts(BASE + 2), run_key: "anon-run-0123456789" });
    await parentRef.set({ run_key: "anon-run-0123456789", status: "generating",
      conversationId: "conv_test", promptInstalled: true,
      lastProcessedCreatedAt: ts(BASE + 1), lastProcessedMessageId: "u1" });

    const openai = makeFakeOpenAI();
    await processAndDrain(ctxFor(parentRef, messagesCol, openai, pageId));

    expect(openai.calls.responses).toBe(1); // only u2, not u1
    expect((await parentRef.get()).data()!.lastProcessedMessageId).toBe("u2");
  });

  // Regression for the production wedge on 2026-08-04: a client sent an activityUrl whose host is not
  // on AUTHORING_HOSTS, resolveActivityUrl threw, and because the cursor only advances on success the
  // poisoned doc stayed at the queue HEAD. Every later trigger re-failed on it, so a well-formed
  // message sent afterwards (by a FIXED client) was never reached. The conversation was bricked for
  // that page permanently.
  it("steps over a permanently-failing head message and still answers the ones queued behind it", async () => {
    const { parentRef, messagesCol, pageId, activityId } = freshPaths();
    // promptInstalled is deliberately NOT set: that is what forces composePageSystemPrompt (and so
    // resolveActivityUrl) to run, which is the only path that can throw a PermanentUnitError.
    await parentRef.set({ run_key: "anon-run-0123456789", status: "generating",
      lockedAt: admin.firestore.FieldValue.serverTimestamp(), conversationId: "conv_test" });
    // head: a disallowed host → PermanentUnitError, forever.
    await messagesCol.doc("bad").set({ kind: "user", text: "q1", createdAt: ts(BASE + 1),
      run_key: "anon-run-0123456789", activityId,
      activityUrl: "https://activity-player.concord.org/?activity=https%3A%2F%2Fauthoring.concord.org" });
    // behind it: a well-formed message that must NOT be blocked.
    await messagesCol.doc("good").set({ kind: "user", text: "q2", createdAt: ts(BASE + 2),
      run_key: "anon-run-0123456789", activityId,
      activityUrl: `https://authoring.concord.org/api/v1/activities/${activityId}.json` });

    const openai = makeFakeOpenAI();
    const restoreFetch = stubActivityFetch(pageId);
    try {
      // Must not throw: the whole point is that the poison pill no longer aborts the drain.
      await processAndDrain(ctxFor(parentRef, messagesCol, openai, pageId));
    } finally {
      restoreFetch();
    }

    const after = (await parentRef.get()).data() as any;
    expect(after.lastProcessedMessageId).toBe("good");   // cursor moved PAST the poison pill
    expect(after.lockedAt).toBeUndefined();              // lock released, conversation not wedged
    // A later success supersedes the skip: the tutor demonstrably works, so the conversation must NOT
    // be left in `error` or the client shows "tutor unavailable" directly above a good reply.
    expect(after.status).toBe("idle");
    expect(after.error).toBeUndefined(); // and the stale reason is cleared, not left to mislead

    // the queued-behind message really was answered
    const assistants = (await messagesCol.where("kind", "==", "assistant").get()).docs.map(d => d.data());
    expect(assistants).toHaveLength(1);
  });

  it("surfaces the failure when the skipped unit is the LAST thing that happened", async () => {
    const { parentRef, messagesCol, pageId, activityId } = freshPaths();
    await parentRef.set({ run_key: "anon-run-0123456789", status: "generating",
      lockedAt: admin.firestore.FieldValue.serverTimestamp(), conversationId: "conv_test" });
    // Only the poison pill: nothing queued behind it to prove the tutor still works.
    await messagesCol.doc("bad").set({ kind: "user", text: "q", createdAt: ts(BASE + 1),
      run_key: "anon-run-0123456789", activityId,
      activityUrl: "https://activity-player.concord.org/?activity=https%3A%2F%2Fauthoring.concord.org" });

    await processAndDrain(ctxFor(parentRef, messagesCol, makeFakeOpenAI(), pageId));

    const after = (await parentRef.get()).data() as any;
    expect(after.lastProcessedMessageId).toBe("bad");    // still unblocked for the next message
    expect(after.lockedAt).toBeUndefined();
    // the dropped turn is reported rather than silently swallowed as a healthy idle
    expect(after.status).toBe("error");
    expect(after.error).toMatch(/disallowed activity host/);
    expect((await messagesCol.where("kind", "==", "assistant").get()).empty).toBe(true);
  });

  // Regression for the single-in-flight invariant. acquireLock backs off ONLY while
  // status === "generating", so a skip that flipped status to "error" mid-drain (while still holding
  // the lock and still draining) would let a concurrent trigger win the lock and run a SECOND drain on
  // the same conversation. The skip must persist the reason + cursor and leave status alone.
  it("keeps status generating while skipping, so the lock is not released mid-drain", async () => {
    const { parentRef, messagesCol, pageId, activityId } = freshPaths();
    await parentRef.set({ run_key: "anon-run-0123456789", status: "generating",
      lockedAt: admin.firestore.FieldValue.serverTimestamp(), conversationId: "conv_test" });
    await messagesCol.doc("bad").set({ kind: "user", text: "q1", createdAt: ts(BASE + 1),
      run_key: "anon-run-0123456789", activityId,
      activityUrl: "https://activity-player.concord.org/?activity=https%3A%2F%2Fauthoring.concord.org" });
    await messagesCol.doc("next").set({ kind: "user", text: "q2", createdAt: ts(BASE + 2),
      run_key: "anon-run-0123456789", activityId,
      activityUrl: `https://authoring.concord.org/api/v1/activities/${activityId}.json` });

    // The unit AFTER the skip fails transiently, so the drain throws before reaching the idle commit.
    // That leaves the mid-drain state observable, which is exactly what this asserts.
    const openai = makeFakeOpenAI();
    openai.responses.create = async () => { throw new Error("503 upstream unavailable"); };

    const restoreFetch = stubActivityFetch(pageId);
    try {
      await expect(processAndDrain(ctxFor(parentRef, messagesCol, openai, pageId)))
        .rejects.toThrow(/503/);
    } finally {
      restoreFetch();
    }

    const after = (await parentRef.get()).data() as any;
    expect(after.status).toBe("generating");             // lock still held → no concurrent drain
    expect(after.lastProcessedMessageId).toBe("bad");    // the skip's cursor advance did persist
    expect(after.error).toMatch(/disallowed activity host/); // and so did the reason
  });

  it("does NOT skip a transient failure — it propagates and leaves the cursor put for a retry", async () => {
    const { parentRef, messagesCol, pageId } = freshPaths();
    await parentRef.set({ run_key: "anon-run-0123456789", status: "generating",
      conversationId: "conv_test", promptInstalled: true });
    await messagesCol.doc("u1").set({ kind: "user", text: "q", createdAt: ts(BASE + 1),
      run_key: "anon-run-0123456789" });

    // A transient OpenAI outage. Skipping this would silently swallow the student's message with no
    // reply and no error, so it must keep the old behaviour: throw, and leave the cursor alone.
    const openai = makeFakeOpenAI();
    openai.responses.create = async () => { throw new Error("503 upstream unavailable"); };

    await expect(processAndDrain(ctxFor(parentRef, messagesCol, openai, pageId)))
      .rejects.toThrow(/503/);

    const after = (await parentRef.get()).data() as any;
    expect(after.lastProcessedMessageId).toBeUndefined(); // cursor did NOT advance → u1 is retried
  });

  it("acquireLock is single-in-flight and reclaims a stale lock", async () => {
    const { parentRef } = freshPaths();
    const owner = { run_key: "anon-run-0123456789" };
    // first acquire wins (parent absent → also stamps owner fields)
    expect(await acquireLock(parentRef, owner)).toBe(true);
    expect((await parentRef.get()).data()!.run_key).toBe("anon-run-0123456789");
    // second acquire backs off while genuinely generating
    expect(await acquireLock(parentRef, owner)).toBe(false);
    // a stale lock (lockedAt far in the past) is reclaimed
    await parentRef.set({ lockedAt: ts(BASE) }, { merge: true });
    expect(await acquireLock(parentRef, owner)).toBe(true);
  });

  it("does NOT wrongly idle when the query window is saturated with accumulated assistant docs", async () => {
    // Regression: assistant docs (later serverTimestamp) accumulate ahead of the
    // cursor and can FILL the limit(DRAIN_BATCH=200) window; a pending message sitting behind them (position
    // 201+) must still be found + processed, not orphaned by a false "queue empty".
    const { parentRef, messagesCol, pageId } = freshPaths();
    const run = "anon-run-0123456789";
    // cursor already at u0 (processed); then 201 assistant docs; then ONE pending user beyond the window.
    await messagesCol.doc("u0").set({ kind: "user", text: "old", createdAt: ts(BASE), run_key: run });
    const seed = admin.firestore().batch();
    for (let i = 0; i < 201; i++) {
      seed.set(messagesCol.doc(`a${i}`), { kind: "assistant", userText: "x", createdAt: ts(BASE + 1 + i), run_key: run });
    }
    seed.set(messagesCol.doc("pending1"), { kind: "user", text: "reach me", createdAt: ts(BASE + 100000), run_key: run });
    await seed.commit();
    await parentRef.set({ run_key: run, status: "generating", conversationId: "conv_test",
      promptInstalled: true, lastProcessedCreatedAt: ts(BASE), lastProcessedMessageId: "u0" });

    const openai = makeFakeOpenAI();
    await processAndDrain(ctxFor(parentRef, messagesCol, openai, pageId));

    expect(openai.calls.responses).toBe(1); // the pending user behind the assistant block WAS reached
    const after = (await parentRef.get()).data() as any;
    expect(after.lastProcessedMessageId).toBe("pending1");
    expect(after.status).toBe("idle");
  });
  const PLATFORM = "https://portal.concord.org";
  const learnerOwner = (offering: string, over: Record<string, any> = {}) => ({
    platform_id: PLATFORM, platform_user_id: "1234", context_id: "class-a", resource_link_id: offering, ...over,
  });
  const AUTHORING = "https://authoring.concord.org";

  // A learner conversation whose parent the lock has just created, with its owner fields.
  const learnerSetup = async (offering: string, owner = learnerOwner(offering), uid = `drain-uid-${n++}`) => {
    const conversation = learnerConversation({ source: "s", uid, offeringId: offering });
    const parentRef = db.doc(conversation.parentPath);
    await parentRef.set({ ...owner, status: "generating", lockedAt: admin.firestore.FieldValue.serverTimestamp() });
    return { conversation, parentRef, messagesCol: parentRef.collection("messages"), owner, uid };
  };
  const learnerCtx = (setup: { conversation: Conversation; parentRef: any; messagesCol: any },
                      providers: any, assistants?: AssistantConfigDoc): DrainContext => ({
    conversation: setup.conversation, parentRef: setup.parentRef, messagesCol: setup.messagesCol, providers,
    loadAssistants: async () => indexAssistants(assistants),
  });
  const learnerUser = (owner: any, activityId: number, pageId: number, at: number, host = AUTHORING) => ({
    ...owner, kind: "user", text: "why?", createdAt: ts(at), activityId, pageId, pageVisitId: "pv",
    activityUrl: `${host}/api/v1/activities/${activityId}.json`,
  });
  const learnerLog = (owner: any, activityId: number, pageId: number, at: number, activityUrl?: string) => ({
    ...owner, kind: "log", action: "SimulationStarted", createdAt: ts(at), activityId, pageId, pageVisitId: "pv",
    activityUrl: activityUrl ?? `${AUTHORING}/api/v1/activities/${activityId}.json`,
  });
  // A provider that records each turn; `respond` decides the result.
  const fakeProvider = (respond: (turn: ChatTurn) => TurnResult = () => ({
    reply: { userText: "fake" }, state: {},
  })) => {
    const turns: ChatTurn[] = [];
    const provider: TutorProvider = {
      recover: noDeliveryRecovery,
      processTurn: async (turn) => {
        turns.push(turn);
        return respond(turn);
      },
    };
    return { provider, turns };
  };
  const entryDoc = (provider: string, activityId: number, pageIds?: number[]): AssistantConfigDoc => ({
    assistants: [{
      id: "entry-1", enabled: true, provider, intro: null, view: "page", studentCanChooseView: false,
      forwardLogsWhileClosed: true, ...(pageIds ? { pageIds } : {}),
    }],
    resources: [{ key: `authoring.concord.org/activities/${activityId}`, assistantId: "entry-1" }],
  });
  const wakesFor = async (uid: string) => (await db.collection(WAKE_COLLECTION).get()).docs
    .filter(d => d.get("conversation.uid") === uid);
  const assistantDocs = async (messagesCol: any) =>
    (await messagesCol.where("kind", "==", "assistant").get()).docs.map((d: any) => d.data());

  afterEach(() => clearActivityCache());

  it("splits a learner offering's units by activity and page and keeps state in the session doc", async () => {
    const setup = await learnerSetup("77");
    const { messagesCol, parentRef, owner } = setup;
    await messagesCol.doc("u1").set(learnerUser(owner, 1, 11, BASE + 1));
    await messagesCol.doc("u2").set(learnerUser(owner, 2, 21, BASE + 2));
    await messagesCol.doc("l1").set(learnerLog(owner, 1, 11, BASE + 3));
    await messagesCol.doc("l2").set(learnerLog(owner, 2, 21, BASE + 4));

    let convs = 0;
    const openai = makeFakeOpenAI();
    openai.conversations.create = async () => ({ id: `conv_${++convs}` });
    const restore = stubActivityFetch({ 1: [11], 2: [21] });
    try {
      await processAndDrain(learnerCtx(setup, openaiRegistry(openai)));
    } finally {
      restore();
    }

    expect(convs).toBe(2);
    expect(openai.calls.responses).toBe(4);
    expect(restore.urls).toEqual([`${AUTHORING}/api/v1/activities/1.json`, `${AUTHORING}/api/v1/activities/2.json`]);
    const replies = (await assistantDocs(messagesCol))
      .sort((a: any, b: any) => a.activityId - b.activityId);
    expect(replies.map((r: any) => [r.activityId, r.pageId, r.sourceMessageId])).toEqual([[1, 11, "u1"], [2, 21, "u2"]]);
    expect(replies.every((r: any) => r.resource_link_id === "77")).toBe(true);
    const session = (await parentRef.collection("server").doc("session").get()).data() as any;
    expect(Object.keys(session.providerState.openai.pages).sort()).toEqual(["1/11", "2/21"]);
    expect(session).toMatchObject({ conversationType: "learner", offeringId: "77", provider: "openai", assistantId: null });
    const parent = (await parentRef.get()).data() as any;
    expect(Object.keys(parent).sort()).toEqual([
      "context_id", "lastProcessedCreatedAt", "lastProcessedMessageId", "platform_id", "platform_user_id",
      "resource_link_id", "status",
    ]);
    expect(parent.status).toBe("idle");
  });

  it("saves an anonymous conversation's legacy parent state into the session doc", async () => {
    const { parentRef, messagesCol, pageId, activityId } = freshPaths();
    await parentRef.set({ run_key: "anon-run-0123456789", status: "generating",
      conversationId: "conv_legacy", promptInstalled: true });
    await messagesCol.doc("u1").set({ kind: "user", text: "q", createdAt: ts(BASE + 1), run_key: "anon-run-0123456789" });

    const openai = makeFakeOpenAI();
    await processAndDrain(ctxFor(parentRef, messagesCol, openai, pageId));

    expect(openai.calls.conversations).toBe(0);
    const session = (await parentRef.collection("server").doc("session").get()).data() as any;
    expect(session.providerState.openai.pages[`${activityId}/${pageId}`].conversationId).toBe("conv_legacy");
    expect(session).toMatchObject({ conversationType: "anonymous", activityId, pageId, provider: "openai" });
    const parent = (await parentRef.get()).data() as any;
    expect(parent).toHaveProperty("lastProcessedMessageId", "u1");
    expect(parent).not.toHaveProperty("conversationId");
    expect(parent).not.toHaveProperty("promptInstalled");
    expect((await db.collection("sources/s/chats/k/classes").get()).empty).toBe(true);
    const [reply] = await assistantDocs(messagesCol);
    expect(reply).toMatchObject({ activityId, pageId, sourceMessageId: "u1", run_key: "anon-run-0123456789" });
  });

  it("shares a learner class doc across offerings of one class, and not across classes", async () => {
    const fake = fakeProvider(turn => {
      const offering = turn.conversation.offeringId;
      return turn.learner && Object.keys(turn.learner.state).length === 0
        ? { reply: { userText: "hi" }, state: {}, learnerState: { session: `s-${offering}` } }
        : { reply: { userText: "hi" }, state: {} };
    });
    const providers = createProviderRegistry({ openai: () => fake.provider });
    const uid = `drain-uid-${n++}`;
    for (const offering of ["77", "78"]) {
      const setup = await learnerSetup(offering, learnerOwner(offering), uid);
      await setup.messagesCol.doc(`u-${offering}`).set(learnerUser(setup.owner, 1, 11, BASE + 1));
      await processAndDrain(learnerCtx(setup, providers));
      expect(await assistantDocs(setup.messagesCol)).toHaveLength(1);
      expect((await setup.parentRef.collection("server").doc("session").get()).get("offeringId")).toBe(offering);
    }
    const other = await learnerSetup("79", learnerOwner("79", { context_id: "class-b" }), uid);
    await other.messagesCol.doc("u-79").set(learnerUser(other.owner, 1, 11, BASE + 1));
    await processAndDrain(learnerCtx(other, providers));

    expect(fake.turns).toHaveLength(3);
    const [t77, t78, t79] = fake.turns;
    expect(t77.learner?.state).toEqual({});
    expect(t78.learner?.learnerId).toBe(t77.learner?.learnerId);
    expect(t78.learner?.state).toEqual({ session: "s-77" });
    expect(t79.learner?.learnerId).not.toBe(t77.learner?.learnerId);
    expect(t79.learner?.state).toEqual({});
    const classDoc = (await db.doc(`sources/s/chats/${uid}/classes/class-a`).get()).data() as any;
    expect(classDoc.providerState.openai).toEqual({ session: "s-77" });
  });

  it("ends a learner log run at another student's log and at a doc from another offering", async () => {
    // The second case's parent has no resource_link_id, so only the path's offering tells the docs apart.
    const { resource_link_id, ...parentWithoutOffering } = learnerOwner("77");
    const cases = [
      { parent: learnerOwner("77"), intruder: learnerOwner("77", { platform_user_id: "9999" }) },
      { parent: parentWithoutOffering, intruder: learnerOwner("78") },
    ];
    for (const { parent, intruder } of cases) {
      const setup = await learnerSetup("77", parent as any);
      await setup.messagesCol.doc("l1").set(learnerLog(learnerOwner("77"), 1, 11, BASE + 1));
      await setup.messagesCol.doc("l2").set(learnerLog(intruder, 1, 11, BASE + 2));
      const fake = fakeProvider();
      await processAndDrain(learnerCtx(setup, createProviderRegistry({ openai: () => fake.provider })));

      expect(fake.turns.map(turn => turn.unit.docs.map(d => d.id))).toEqual([["l1"]]);
      const after = (await setup.parentRef.get()).data() as any;
      expect(after.lastProcessedMessageId).toBe("l2");
      expect(after.status).toBe("idle");
      expect(after.errorCode).toBeUndefined();
    }
  });

  it("refuses a learner class doc that belongs to another student", async () => {
    const setup = await learnerSetup("77");
    await db.doc(`sources/s/chats/${setup.uid}/classes/class-a`).set({
      owner: { platform_id: PLATFORM, platform_user_id: "9999", context_id: "class-a" }, learnerId: "ap-other",
    });
    await setup.messagesCol.doc("u1").set(learnerUser(setup.owner, 1, 11, BASE + 1));
    const fake = fakeProvider();
    await processAndDrain(learnerCtx(setup, createProviderRegistry({ openai: () => fake.provider })));

    expect(fake.turns).toHaveLength(0);
    expect((await setup.parentRef.get()).data()).toMatchObject({ status: "error", errorCode: "INTERNAL_ERROR" });
  });

  it("applies an entry's pageIds: skips other pages' logs, refuses their user docs", async () => {
    const setup = await learnerSetup("77");
    const { messagesCol, parentRef, owner } = setup;
    const fake = fakeProvider();
    const ctx = learnerCtx(setup, createProviderRegistry({ fake: () => fake.provider }), entryDoc("fake", 5, [1]));
    const regenerate = () => parentRef.set({ status: "generating" }, { merge: true });

    await messagesCol.doc("l2").set(learnerLog(owner, 5, 2, BASE + 1));
    await processAndDrain(ctx);
    expect(fake.turns).toHaveLength(0);
    expect((await parentRef.get()).data()).toMatchObject({ status: "idle", lastProcessedMessageId: "l2" });

    await regenerate();
    await messagesCol.doc("u2").set(learnerUser(owner, 5, 2, BASE + 2));
    await processAndDrain(ctx);
    expect(fake.turns).toHaveLength(0);
    expect((await parentRef.get()).data()).toMatchObject({ status: "error", errorCode: "PAGE_NOT_ENABLED" });

    await regenerate();
    await messagesCol.doc("u1").set(learnerUser(owner, 5, 1, BASE + 3));
    await processAndDrain(ctx);
    expect(fake.turns).toHaveLength(1);
    const after = (await parentRef.get()).data() as any;
    expect(after.status).toBe("idle");
    expect(after.errorCode).toBeUndefined();
    expect(after.error).toBeUndefined();
  });

  it("settles PROVIDER_UNAVAILABLE for an entry naming a provider this deploy lacks", async () => {
    const setup = await learnerSetup("77");
    await setup.messagesCol.doc("u1").set(learnerUser(setup.owner, 5, 1, BASE + 1));
    const openai = makeFakeOpenAI();
    await processAndDrain(learnerCtx(setup, openaiRegistry(openai), entryDoc("foreverlearning", 5)));

    expect(openai.calls.responses).toBe(0);
    expect(openai.calls.conversations).toBe(0);
    expect((await setup.parentRef.get()).data()).toMatchObject({ status: "error", errorCode: "PROVIDER_UNAVAILABLE" });
  });

  it("applies pageIds before looking up the provider", async () => {
    const setup = await learnerSetup("77");
    const { messagesCol, parentRef, owner } = setup;
    const ctx = learnerCtx(setup, createProviderRegistry({}), entryDoc("foreverlearning", 5, [1]));

    await messagesCol.doc("l2").set(learnerLog(owner, 5, 2, BASE + 1));
    await processAndDrain(ctx);
    expect((await parentRef.get()).data()).toMatchObject({ status: "idle", lastProcessedMessageId: "l2" });

    await parentRef.set({ status: "generating" }, { merge: true });
    await messagesCol.doc("u2").set(learnerUser(owner, 5, 2, BASE + 2));
    await processAndDrain(ctx);
    expect((await parentRef.get()).data()).toMatchObject({ status: "error", errorCode: "PAGE_NOT_ENABLED" });
  });

  it("refuses a learner user doc with no allowed activityUrl host, and steps over such a log", async () => {
    const setup = await learnerSetup("77");
    const { messagesCol, parentRef, owner } = setup;
    const fake = fakeProvider();
    const ctx = learnerCtx(setup, createProviderRegistry({ openai: () => fake.provider }));

    await messagesCol.doc("l1").set(learnerLog(owner, 5, 1, BASE + 1, ""));
    await processAndDrain(ctx);
    expect(fake.turns).toHaveLength(0);
    expect((await parentRef.get()).data()).toMatchObject({ status: "idle", lastProcessedMessageId: "l1" });

    await parentRef.set({ status: "generating" }, { merge: true });
    await messagesCol.doc("u1").set({ ...learnerUser(owner, 5, 1, BASE + 2), activityUrl: "" });
    await processAndDrain(ctx);
    expect(fake.turns).toHaveLength(0);
    expect((await parentRef.get()).data()).toMatchObject({ status: "error", errorCode: "ACTIVITY_FETCH_FAILED" });
  });

  it("does not merge a log with no allowed activityUrl host into the valid log before it", async () => {
    const setup = await learnerSetup("77");
    const { messagesCol, parentRef, owner } = setup;
    const fake = fakeProvider();
    const ctx = learnerCtx(setup, createProviderRegistry({ openai: () => fake.provider }));

    await messagesCol.doc("l1").set(learnerLog(owner, 5, 1, BASE + 1));
    await messagesCol.doc("l2").set(learnerLog(owner, 5, 1, BASE + 2, ""));
    await processAndDrain(ctx);
    expect(fake.turns).toHaveLength(1);
    expect(fake.turns[0].unit.docs.map(d => d.id)).toEqual(["l1"]);
    expect((await parentRef.get()).data()).toMatchObject({ status: "idle", lastProcessedMessageId: "l2" });
  });

  it("splits same-page logs naming two allowed hosts into two units", async () => {
    const setup = await learnerSetup("77");
    const { messagesCol, owner } = setup;
    const fake = fakeProvider();
    const ctx = learnerCtx(setup, createProviderRegistry({ openai: () => fake.provider }));

    await messagesCol.doc("l1").set(learnerLog(owner, 5, 1, BASE + 1));
    await messagesCol.doc("l2").set(learnerLog(owner, 5, 1, BASE + 2,
      "https://authoring.lara.staging.concord.org/api/v1/activities/5.json"));
    await processAndDrain(ctx);
    expect(fake.turns.map(t => t.unit.docs.map(d => d.id))).toEqual([["l1"], ["l2"]]);
  });

  it("keeps an earlier error when a later trigger's drain finds no work", async () => {
    const setup = await learnerSetup("77");
    const { messagesCol, parentRef, owner } = setup;
    const ctx = learnerCtx(setup, createProviderRegistry({}), entryDoc("foreverlearning", 5));

    await messagesCol.doc("u1").set(learnerUser(owner, 5, 1, BASE + 1));
    await messagesCol.doc("u2").set(learnerUser(owner, 5, 1, BASE + 2));
    await processAndDrain(ctx);
    expect((await parentRef.get()).data()).toMatchObject({ status: "error", errorCode: "PROVIDER_UNAVAILABLE" });

    await parentRef.set({ status: "generating" }, { merge: true });
    await processAndDrain(ctx);
    const after = (await parentRef.get()).data() as any;
    expect(after).toMatchObject({ status: "error", errorCode: "PROVIDER_UNAVAILABLE", lastProcessedMessageId: "u2" });
    expect(after.lockedAt).toBeUndefined();
  });

  it("steps over a log whose entry names a provider this deploy lacks, without an error", async () => {
    const setup = await learnerSetup("77");
    const { messagesCol, parentRef, owner } = setup;
    await messagesCol.doc("l1").set(learnerLog(owner, 5, 1, BASE + 1));
    await processAndDrain(learnerCtx(setup, createProviderRegistry({}), entryDoc("foreverlearning", 5, [1])));

    const after = (await parentRef.get()).data() as any;
    expect(after).toMatchObject({ status: "idle", lastProcessedMessageId: "l1" });
    expect(after.errorCode).toBeUndefined();
  });

  it("writes a skipped unit's errorCode with its error before the drain goes on", async () => {
    const setup = await learnerSetup("77");
    const { messagesCol, parentRef, owner } = setup;
    await parentRef.set({ error: "an earlier failure", errorCode: "PROVIDER_ERROR" }, { merge: true });
    await messagesCol.doc("u1").set(learnerUser(owner, 5, 2, BASE + 1));
    await messagesCol.doc("u2").set(learnerUser(owner, 5, 1, BASE + 2));
    const fake = fakeProvider();
    await processAndDrain(learnerCtx(setup, createProviderRegistry({ fake: () => fake.provider }),
      entryDoc("fake", 5, [1])));

    expect(fake.turns).toHaveLength(1);
    expect(fake.turns[0].parent).toMatchObject({ errorCode: "PAGE_NOT_ENABLED", lastProcessedMessageId: "u1" });
  });

  it("records the routing entry and its provider on the session doc", async () => {
    const setup = await learnerSetup("77");
    await setup.messagesCol.doc("u1").set(learnerUser(setup.owner, 5, 1, BASE + 1));
    const fake = fakeProvider();
    await processAndDrain(learnerCtx(setup, createProviderRegistry({ fake: () => fake.provider }), entryDoc("fake", 5)));

    expect(fake.turns).toHaveLength(1);
    const session = (await setup.parentRef.collection("server").doc("session").get()).data();
    expect(session).toMatchObject({ assistantId: "entry-1", provider: "fake" });
  });

  it("leaves an existing parent untouched for a triggering doc with another owner's fields", async () => {
    const setup = await learnerSetup("77");
    await setup.parentRef.set({ ...setup.owner, status: "idle" });
    const before = (await setup.parentRef.get()).data();
    const foreign = learnerOwner("77", { platform_user_id: "9999" });
    await setup.messagesCol.doc("u1").set(learnerUser(foreign, 5, 1, BASE + 1));
    const fake = fakeProvider();

    await handleMessageCreate(await setup.messagesCol.doc("u1").get(), setup.conversation, {
      providers: () => createProviderRegistry({ fake: () => fake.provider }),
      loadAssistants: async () => indexAssistants(entryDoc("fake", 5)),
    });

    expect(fake.turns).toHaveLength(0);
    expect((await setup.parentRef.get()).data()).toEqual(before);
  });

  it("hands each turn the parent as it stands at the start of that turn", async () => {
    const setup = await learnerSetup("77");
    await setup.messagesCol.doc("u1").set(learnerUser(setup.owner, 5, 1, BASE + 1));
    await setup.messagesCol.doc("u2").set(learnerUser(setup.owner, 5, 1, BASE + 2));
    const fake = fakeProvider();

    await processAndDrain(learnerCtx(setup, createProviderRegistry({ openai: () => fake.provider })));

    expect(fake.turns.map(t => t.parent.lastProcessedMessageId)).toEqual([undefined, "u1"]);
  });

  it("counts the turn cap per provider", async () => {
    const setup = await learnerSetup("77");
    const { messagesCol, owner, conversation } = setup;
    await messagesCol.doc("u1").set(learnerUser(owner, 6, 1, BASE + 1));
    for (const [id, at] of [["u2", 2], ["u3", 3], ["u4", 4]] as const) {
      await messagesCol.doc(id).set(learnerUser(owner, 5, 1, BASE + at));
    }
    const uncapped = fakeProvider();
    const capped = fakeProvider();
    const providers = createProviderRegistry({
      openai: () => uncapped.provider,
      capped: () => ({ ...capped.provider, maxTurnsPerDrain: 2 }),
    });

    await processAndDrain(learnerCtx(setup, providers, entryDoc("capped", 5)));

    expect(uncapped.turns.map(t => t.unit.docs[0].id)).toEqual(["u1"]);
    expect(capped.turns.map(t => t.unit.docs[0].id)).toEqual(["u2", "u3"]);
    const wakes = (await db.collection(WAKE_COLLECTION).get()).docs
      .filter(d => d.get("conversation.uid") === conversation.uid);
    expect(wakes).toHaveLength(1);
  });

  it("hands off only before a turn for the provider whose cap is reached", async () => {
    const setup = await learnerSetup("77");
    const { messagesCol, owner, conversation } = setup;
    await messagesCol.doc("u1").set(learnerUser(owner, 5, 1, BASE + 1));
    await messagesCol.doc("u2").set(learnerUser(owner, 6, 1, BASE + 2));
    await messagesCol.doc("u3").set(learnerUser(owner, 5, 1, BASE + 3));
    const uncapped = fakeProvider();
    const capped = fakeProvider();
    const providers = createProviderRegistry({
      openai: () => uncapped.provider,
      capped: () => ({ ...capped.provider, maxTurnsPerDrain: 1 }),
    });

    await processAndDrain(learnerCtx(setup, providers, entryDoc("capped", 5)));

    expect(capped.turns.map(t => t.unit.docs[0].id)).toEqual(["u1"]);
    expect(uncapped.turns.map(t => t.unit.docs[0].id)).toEqual(["u2"]);
    const wakes = (await db.collection(WAKE_COLLECTION).get()).docs
      .filter(d => d.get("conversation.uid") === conversation.uid);
    expect(wakes).toHaveLength(1);
  });

  it("hands a long run of stepped-over docs to a wake instead of failing", async () => {
    const setup = await learnerSetup("77");
    const { messagesCol, parentRef, owner, conversation } = setup;
    const foreign = learnerOwner("77", { platform_user_id: "9999" });
    for (let start = 0; start < 520; start += 260) {
      const batch = db.batch();
      for (let k = start; k < start + 260; k++) {
        batch.set(messagesCol.doc(`f${String(k).padStart(3, "0")}`), learnerUser(foreign, 5, 1, BASE + k));
      }
      await batch.commit();
    }
    await messagesCol.doc("u1").set(learnerUser(owner, 5, 1, BASE + 600));
    const fake = fakeProvider();
    const ctx = learnerCtx(setup, createProviderRegistry({ openai: () => fake.provider }));

    await processAndDrain(ctx);
    const handedOff = (await parentRef.get()).data() as any;
    expect(handedOff.status).toBe("generating");
    expect(handedOff.error).toBeUndefined();
    expect(fake.turns).toHaveLength(0);
    const wakes = (await db.collection(WAKE_COLLECTION).get()).docs
      .filter(d => d.get("conversation.uid") === conversation.uid);
    expect(wakes).toHaveLength(1);

    await processAndDrain(ctx);
    expect(fake.turns.map(t => t.unit.docs[0].id)).toEqual(["u1"]);
    expect((await parentRef.get()).get("status")).toBe("idle");
  }, 60000);

  it("routes a log-only unit by the log's own activityUrl host", async () => {
    const run = async (activityUrl: string) => {
      const setup = await learnerSetup("77");
      await setup.messagesCol.doc("l1").set(learnerLog(setup.owner, 14384, 164319, BASE + 1, activityUrl));
      const fake = fakeProvider();
      const openai = fakeProvider();
      const providers = createProviderRegistry({ fake: () => fake.provider, openai: () => openai.provider });
      await processAndDrain(learnerCtx(setup, providers, entryDoc("fake", 14384)));
      return { fake: fake.turns.length, openai: openai.turns.length };
    };
    expect(await run(`${AUTHORING}/sequences/855`)).toEqual({ fake: 1, openai: 0 });
    expect(await run("https://authoring.lara.staging.concord.org/sequences/855")).toEqual({ fake: 0, openai: 1 });
  });

  it("steps over a doc with another learner's owner fields on an old-path conversation", async () => {
    const { parentRef, messagesCol, pageId } = freshPaths();
    const ownerA = { platform_id: PLATFORM, platform_user_id: "1", context_id: "c" };
    await parentRef.set({ ...ownerA, status: "generating", conversationId: "conv_test", promptInstalled: true });
    await messagesCol.doc("u1").set({ ...ownerA, platform_user_id: "2", kind: "user", text: "q", createdAt: ts(BASE + 1) });

    const openai = makeFakeOpenAI();
    await processAndDrain(ctxFor(parentRef, messagesCol, openai, pageId, ownerA));

    expect(openai.calls.responses).toBe(0);
    const after = (await parentRef.get()).data() as any;
    expect(after.lastProcessedMessageId).toBe("u1");
    expect(after.status).toBe("idle");
    expect(after.errorCode).toBeUndefined();
  });

  it("codes a transient fetch failure ACTIVITY_FETCH_FAILED and an OpenAI failure PROVIDER_ERROR", async () => {
    const { parentRef, messagesCol, pageId, activityId } = freshPaths();
    await parentRef.set({ run_key: "anon-run-0123456789", status: "generating" });
    await messagesCol.doc("u1").set({ kind: "user", text: "q", createdAt: ts(BASE + 1),
      run_key: "anon-run-0123456789", activityId,
      activityUrl: `${AUTHORING}/api/v1/activities/${activityId}.json` });
    const restore = stubActivityFetch(pageId, { status: 404 });
    let fetchErr: any;
    try {
      fetchErr = await processAndDrain(ctxFor(parentRef, messagesCol, makeFakeOpenAI(), pageId)).catch(e => e);
    } finally {
      restore();
    }
    expect(fetchErr).toBeInstanceOf(ChatTurnError);
    expect(errorCodeOf(fetchErr)).toBe("ACTIVITY_FETCH_FAILED");

    const openai = makeFakeOpenAI();
    openai.responses.create = async () => { throw new Error("503 upstream unavailable"); };
    await parentRef.set({ conversationId: "conv_test", promptInstalled: true }, { merge: true });
    const providerErr = await processAndDrain(ctxFor(parentRef, messagesCol, openai, pageId)).catch(e => e);
    expect(providerErr).toBeInstanceOf(ChatTurnError);
    expect(errorCodeOf(providerErr)).toBe("PROVIDER_ERROR");
    expect(providerErr.message).toBe("503 upstream unavailable");
  });

  it("acquireLock takes a generating parent with no lockedAt (a conversation handed to a wake)", async () => {
    const { parentRef } = freshPaths();
    await parentRef.set({ run_key: "anon-run-0123456789", status: "generating" });
    expect(await acquireLock(parentRef, { run_key: "anon-run-0123456789" })).toBe(true);
    expect((await parentRef.get()).get("lockedAt")).toBeDefined();
  });

  it("acquireLock refuses an existing parent the accept check rejects, without writing", async () => {
    const { parentRef } = freshPaths();
    await parentRef.set({ run_key: "anon-run-0123456789", status: "idle" });
    expect(await acquireLock(parentRef, { run_key: "x" }, () => false)).toBe(false);
    expect((await parentRef.get()).data()).toEqual({ run_key: "anon-run-0123456789", status: "idle" });
  });
  describe("activity hooks", () => {
    const tracking = (over: Record<string, any> = {}) => {
      const fake = fakeProvider();
      const switched: Array<{ id: string; routed: boolean }> = [];
      const idle: boolean[] = [];
      // each call's failing flag, and whether the drain still held its lock when it ran
      const idleSeen: Array<{ failing: boolean; locked: boolean }> = [];
      const provider = {
        ...fake.provider,
        switchActivity: async (input: any) => {
          switched.push({ id: input.doc.id, routed: input.routed });
        },
        atIdle: async (input: any) => {
          idle.push(input.turnPending);
          const parent = (await db.doc(input.conversation.parentPath).get()).data() ?? {};
          idleSeen.push({ failing: input.failing, locked: parent.status === "generating" && parent.lockedAt !== undefined });
        },
        ...over,
      };
      return { ...fake, provider, switched, idle, idleSeen, registry: createProviderRegistry({ fake: () => provider }) };
    };

    it("tracks each doc a unit runs, and the docs it steps over for their page, as not routed", async () => {
      const setup = await learnerSetup("78");
      await setup.messagesCol.doc("l1").set(learnerLog(setup.owner, 5, 1, BASE + 1));
      await setup.messagesCol.doc("l2").set(learnerLog(setup.owner, 5, 2, BASE + 2));
      const hooks = tracking();

      await processAndDrain(learnerCtx(setup, hooks.registry, entryDoc("fake", 5, [1])));

      expect(hooks.switched).toEqual([{ id: "l1", routed: true }, { id: "l2", routed: false }]);
      expect(hooks.idle).toEqual([false]);
    });

    it("tells atIdle whether a doc a student waits on is queued, a log not counting", async () => {
      const setup = await learnerSetup("78");
      await setup.messagesCol.doc("u0").set(learnerUser(setup.owner, 5, 1, BASE));
      await setup.messagesCol.doc("l1").set(learnerLog(setup.owner, 5, 1, BASE + 1));
      const waiting: boolean[] = [];
      const hooks = tracking({
        atIdle: async (input: any) => {
          if (waiting.length > 0) {
            return;
          }
          waiting.push(await input.studentWaiting());
          await setup.messagesCol.doc("l2").set(learnerLog(setup.owner, 5, 1, BASE + 2));
          waiting.push(await input.studentWaiting());
          await setup.messagesCol.doc("u1").set(learnerUser(setup.owner, 5, 1, BASE + 3));
          waiting.push(await input.studentWaiting());
          await setup.messagesCol.doc("u1").delete();
          await setup.messagesCol.doc("i1").set({
            ...learnerUser(setup.owner, 5, 1, BASE + 4), kind: "interactive", replyTo: "interactive",
          });
          waiting.push(await input.studentWaiting());
        },
      });

      await processAndDrain(learnerCtx(setup, hooks.registry, entryDoc("fake", 5)));

      expect(waiting).toEqual([false, false, true, true]);
    });

    it("tells atIdle a turn is pending when the drain hands a capped turn to a wake", async () => {
      const setup = await learnerSetup("78");
      await setup.messagesCol.doc("u1").set(learnerUser(setup.owner, 5, 1, BASE + 1));
      await setup.messagesCol.doc("u2").set(learnerUser(setup.owner, 5, 1, BASE + 2));
      const hooks = tracking({ maxTurnsPerDrain: 1 });

      await processAndDrain(learnerCtx(setup, hooks.registry, entryDoc("fake", 5)));

      expect(hooks.turns).toHaveLength(1);
      expect(hooks.idle).toEqual([true]);
    });

    it("runs atIdle when the delivery fence holds the queue", async () => {
      const setup = await learnerSetup("78");
      await setup.messagesCol.doc("u1").set(learnerUser(setup.owner, 5, 1, BASE + 1));
      await setup.parentRef.set({
        delivery: { id: "d-1", messageId: "u1", state: "failed", code: "DEVELOPER_INVALID_REQUEST" },
      }, { merge: true });
      await setup.parentRef.collection("server").doc("session").set({ activityCurrent: "5" });
      const hooks = tracking();
      const fl = createProviderRegistry({ fake: () => hooks.provider, foreverlearning: () => hooks.provider });

      await processAndDrain(learnerCtx(setup, fl, entryDoc("fake", 5)));

      expect(hooks.turns).toHaveLength(0);
      expect(hooks.idle).toEqual([false]);
      expect(hooks.idleSeen).toEqual([{ failing: true, locked: true }]);
      expect((await setup.parentRef.get()).data()).toMatchObject({ status: "error" });
      expect((await setup.parentRef.get()).get("lockedAt")).toBeUndefined();
    });

    it("tells atIdle a turn is pending when held recovery controls hand off to a wake", async () => {
      const setup = await learnerSetup("78");
      await setup.messagesCol.doc("u1").set(learnerUser(setup.owner, 5, 1, BASE + 1));
      await setup.parentRef.set({
        delivery: { id: "d-1", messageId: "u1", state: "failed", code: "DEVELOPER_INVALID_REQUEST" },
      }, { merge: true });
      await setup.parentRef.collection("server").doc("session").set({ activityCurrent: "5" });
      const stranger = learnerOwner("78", { platform_user_id: "9999" });
      for (let start = 0; start < 501; start += 250) {
        const batch = db.batch();
        for (let i = start; i < Math.min(start + 250, 501); i++) {
          batch.set(setup.messagesCol.doc(`r${String(i).padStart(3, "0")}`), {
            ...stranger, kind: "recovery", action: "retry", recoveryId: "d-1", createdAt: ts(BASE + 2 + i),
            activityId: 5, pageId: 1, pageVisitId: "pv",
          });
        }
        await batch.commit();
      }
      const hooks = tracking();
      const fl = createProviderRegistry({ fake: () => hooks.provider, foreverlearning: () => hooks.provider });

      await processAndDrain(learnerCtx(setup, fl, entryDoc("fake", 5)));

      expect(hooks.turns).toHaveLength(0);
      expect(await setup.messagesCol.doc("r500").get().then((d: any) => d.get("processedAt"))).toBeUndefined();
      expect(hooks.idle).toEqual([true]);
    });

    it("runs atIdle when the drain ends on a recorded delivery", async () => {
      const setup = await learnerSetup("78");
      await setup.messagesCol.doc("u1").set(learnerUser(setup.owner, 5, 1, BASE + 1));
      const hooks = tracking({
        processTurn: async () => {
          throw new DeliveryFailure("failed", "DEVELOPER_INVALID_REQUEST");
        },
      });

      await processAndDrain(learnerCtx(setup, hooks.registry, entryDoc("fake", 5))).catch(() => undefined);

      expect((await setup.parentRef.get()).get("delivery")).toMatchObject({ state: "failed" });
      expect(hooks.idle).toEqual([false]);
      expect(hooks.idleSeen).toEqual([{ failing: true, locked: true }]);
    });

    it("runs atIdle under the lock before a dead drain's pending delivery is recorded at the fence", async () => {
      const setup = await learnerSetup("78");
      await setup.messagesCol.doc("u1").set(learnerUser(setup.owner, 5, 1, BASE + 1));
      await setup.parentRef.set({
        delivery: { id: "d-1", messageId: "u1", state: "unknown", code: "REQUEST_PENDING", requestId: "req_1" },
      }, { merge: true });
      await setup.parentRef.collection("server").doc("session").set({ activityCurrent: "5" });
      const hooks = tracking();
      const fl = createProviderRegistry({ fake: () => hooks.provider, foreverlearning: () => hooks.provider });

      await processAndDrain(learnerCtx(setup, fl, entryDoc("fake", 5)));

      expect(hooks.idleSeen).toEqual([{ failing: true, locked: true }]);
      expect((await setup.parentRef.get()).get("delivery")).toMatchObject({ code: "DELIVERY_UNCONFIRMED" });
    });

    it("finishes a failure's idle work before a Retry the student sends on seeing the failure runs", async () => {
      const setup = await learnerSetup("78");
      await setup.parentRef.set({ status: "idle", lockedAt: admin.firestore.FieldValue.delete() }, { merge: true });
      await setup.messagesCol.doc("u1").set(learnerUser(setup.owner, 5, 1, BASE + 1));
      const recovered: Array<{ id: string; idleDone: boolean }> = [];
      let idleDone = false;
      let retried: Promise<unknown> | undefined;
      const hooks = tracking({
        processTurn: async () => {
          throw new DeliveryFailure("failed", "DEVELOPER_INVALID_REQUEST");
        },
        recover: async (req: any) => {
          recovered.push({ id: req.control.id, idleDone });
          return { disposition: "stale_or_invalid" };
        },
        atIdle: async () => {
          await new Promise(r => setTimeout(r, 300));
          idleDone = true;
        },
      });
      const deps = { providers: () => hooks.registry, loadAssistants: async () => indexAssistants(entryDoc("fake", 5)) };
      // the student's client, which sends a Retry as soon as the failure shows
      const unsubscribe = setup.parentRef.onSnapshot(snap => {
        const delivery = snap.get("delivery");
        if (delivery && !retried) {
          retried = (async () => {
            await setup.messagesCol.doc("r1").set({
              ...setup.owner, kind: "recovery", action: "retry", recoveryId: delivery.id,
              createdAt: ts(Date.now()), activityId: 5, pageId: 1, pageVisitId: "pv",
            });
            await handleMessageCreate(await setup.messagesCol.doc("r1").get(), setup.conversation, deps);
          })();
        }
      });

      await handleMessageCreate(await setup.messagesCol.doc("u1").get(), setup.conversation, deps);
      while (!retried) {
        await new Promise(r => setTimeout(r, 10));
      }
      await retried;
      unsubscribe();
      for (const wake of await wakesFor(setup.uid)) {
        await handleWake(wake, deps);
      }

      expect(recovered).toEqual([{ id: "r1", idleDone: true }]);
    });
  });

  describe("event turns", () => {
    const completed = { current: true, completedRun: true, runActive: false, learnerRequestActive: false,
      typing: false, guidanceActive: false };
    const eventLog = (owner: any, at: number, runId: string | undefined, interactiveId: unknown = "i1",
                      over: Record<string, any> = {}) => ({
      ...learnerLog(owner, 5, 1, at), observation: completed, interactive_id: interactiveId,
      ...(runId === undefined ? {} : { runId }), ...over,
    });
    const plainLog = (owner: any, at: number, pageId = 1) => learnerLog(owner, 5, pageId, at);
    const eventEntry = (over: Record<string, any> = {}): AssistantConfigDoc => {
      const doc = entryDoc("fake", 5, over.pageIds);
      doc.assistants[0] = { ...doc.assistants[0], eventTurns: true, ...over };
      return doc;
    };
    const eventProvider = (respond?: (turn: ChatTurn) => TurnResult, over: Record<string, any> = {}) => {
      const fake = fakeProvider(respond);
      return { ...fake, registry: createProviderRegistry({ fake: () => ({ ...fake.provider, eventTurns: true, ...over }) }) };
    };
    const unitsOf = (turns: ChatTurn[]) => turns.map(t => ({ ids: t.unit.docs.map(d => d.id), event: t.event ? t.unit.docs[t.unit.docs.length - 1].id : null }));
    const sessionOf = async (parentRef: any) => (await parentRef.collection("server").doc("session").get()).data();

    const seedABC = async (setup: any) => {
      await setup.messagesCol.doc("A").set(plainLog(setup.owner, BASE + 1));
      await setup.messagesCol.doc("B").set(eventLog(setup.owner, BASE + 2, "r1"));
      await setup.messagesCol.doc("C").set(plainLog(setup.owner, BASE + 3));
    };

    it("cuts a log run after the first completed log of a run and writes the event turn's reply", async () => {
      const setup = await learnerSetup("77");
      await seedABC(setup);
      const fake = eventProvider(turn => ({ reply: turn.event ? { userText: "noticed" } : null, state: {} }));

      await processAndDrain(learnerCtx(setup, fake.registry, eventEntry()));

      expect(unitsOf(fake.turns)).toEqual([{ ids: ["A", "B"], event: "B" }, { ids: ["C"], event: null }]);
      expect(fake.turns[0].event).toMatchObject({
        opportunityId: "opportunity-B", runId: "r1", observation: completed, occurredAt: new Date(BASE + 2),
      });
      expect(await assistantDocs(setup.messagesCol)).toEqual([expect.objectContaining({
        userText: "noticed", sourceMessageId: "B", activityId: 5, pageId: 1,
      })]);
      expect((await sessionOf(setup.parentRef)).eventRuns).toEqual({ i1: "r1" });
    });

    it("writes nothing for an event turn's null reply and settles idle", async () => {
      const setup = await learnerSetup("77");
      await seedABC(setup);
      const fake = eventProvider(() => ({ reply: null, state: {} }));

      await processAndDrain(learnerCtx(setup, fake.registry, eventEntry()));

      expect(await assistantDocs(setup.messagesCol)).toHaveLength(0);
      expect((await setup.parentRef.get()).data()).toMatchObject({ status: "idle", lastProcessedMessageId: "C" });
    });

    it.each<[string, Record<string, any> | null, boolean]>([
      ["the entry's eventTurns absent", {}, true],
      ["the entry's eventTurns false", { eventTurns: false }, true],
      ["a provider without eventTurns", null, false],
    ])("takes the run whole with no event, %s", async (_label, entryOver, providerEvents) => {
      const setup = await learnerSetup("77");
      await seedABC(setup);
      const fake = providerEvents
        ? eventProvider(() => ({ reply: { userText: "dropped" }, state: {} }))
        : eventProvider(() => ({ reply: { userText: "dropped" }, state: {} }), { eventTurns: undefined });
      const config = entryOver === null ? eventEntry() : entryDoc("fake", 5);
      if (entryOver && "eventTurns" in entryOver) {
        config.assistants[0] = { ...config.assistants[0], ...entryOver };
      }

      await processAndDrain(learnerCtx(setup, fake.registry, config));

      expect(unitsOf(fake.turns)).toEqual([{ ids: ["A", "B", "C"], event: null }]);
      expect(await assistantDocs(setup.messagesCol)).toHaveLength(0);
    });

    it.each<[string, Record<string, any>]>([
      ["an uncompleted run", { observation: { ...completed, completedRun: false } }],
      ["a completed run with no runId", { runId: undefined }],
      ["a completed run with an empty runId", { runId: "" }],
      ["a completed run with no interactive_id", { interactive_id: undefined }],
      ["a completed run with a numeric interactive_id", { interactive_id: 7 }],
      ["a completed run with a reserved interactive_id", { interactive_id: "__i1__" }],
    ])("does not cut at %s, and settles idle", async (_label, over) => {
      const setup = await learnerSetup("77");
      await setup.messagesCol.doc("A").set(plainLog(setup.owner, BASE + 1));
      const b: Record<string, any> = eventLog(setup.owner, BASE + 2, "r1", "i1");
      for (const [k, v] of Object.entries(over)) {
        if (v === undefined) {
          delete b[k];
        } else {
          b[k] = v;
        }
      }
      await setup.messagesCol.doc("B").set(b);
      await setup.messagesCol.doc("C").set(plainLog(setup.owner, BASE + 3));
      const fake = eventProvider();

      await processAndDrain(learnerCtx(setup, fake.registry, eventEntry()));

      expect(unitsOf(fake.turns)).toEqual([{ ids: ["A", "B", "C"], event: null }]);
      expect((await setup.parentRef.get()).get("status")).toBe("idle");
    });

    it("starts one event turn per run of an interactive", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, owner, parentRef } = setup;
      await messagesCol.doc("B1").set(eventLog(owner, BASE + 1, "r1"));
      await messagesCol.doc("B2").set(eventLog(owner, BASE + 2, "r1"));
      await messagesCol.doc("B3").set(eventLog(owner, BASE + 3, "r1"));
      await messagesCol.doc("B4").set(eventLog(owner, BASE + 4, "r2"));
      const fake = eventProvider(() => ({ reply: null, state: {} }), { maxTurnsPerDrain: undefined });
      const ctx = learnerCtx(setup, fake.registry, eventEntry());

      await processAndDrain(ctx);

      expect(unitsOf(fake.turns).filter(u => u.event)).toEqual([
        { ids: ["B1"], event: "B1" }, { ids: ["B2", "B3", "B4"], event: "B4" },
      ]);
      expect((await sessionOf(parentRef)).eventRuns).toEqual({ i1: "r2" });

      await parentRef.set({ status: "generating" }, { merge: true });
      await messagesCol.doc("B5").set(eventLog(owner, BASE + 5, "r2"));
      await messagesCol.doc("B6").set(eventLog(owner, BASE + 6, "r1", "i2"));
      await processAndDrain(ctx);
      expect(unitsOf(fake.turns.slice(2))).toEqual([{ ids: ["B5", "B6"], event: "B6" }]);
      expect((await sessionOf(parentRef)).eventRuns).toEqual({ i1: "r2", i2: "r1" });
    });

    it("counts an event turn toward the turn cap, with the logs before it in its unit", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, owner, conversation } = setup;
      await messagesCol.doc("u1").set(learnerUser(owner, 5, 1, BASE + 1));
      await messagesCol.doc("p1").set(plainLog(owner, BASE + 2, 2));
      await messagesCol.doc("p2").set(plainLog(owner, BASE + 3, 2));
      await messagesCol.doc("l1").set(plainLog(owner, BASE + 4));
      await messagesCol.doc("l2").set(plainLog(owner, BASE + 5));
      await messagesCol.doc("e1").set(eventLog(owner, BASE + 6, "r1"));
      const fake = eventProvider(undefined, { maxTurnsPerDrain: 1 });
      const ctx = learnerCtx(setup, fake.registry, eventEntry());

      await processAndDrain(ctx);
      expect(unitsOf(fake.turns)).toEqual([{ ids: ["u1"], event: null }, { ids: ["p1", "p2"], event: null }]);
      expect(await wakesFor(conversation.uid as string)).toHaveLength(1);

      await processAndDrain(ctx);
      expect(unitsOf(fake.turns.slice(2))).toEqual([{ ids: ["l1", "l2", "e1"], event: "e1" }]);
    });

    it("steps over a completed log on a page outside the entry's pageIds, with no event", async () => {
      const setup = await learnerSetup("77");
      await setup.messagesCol.doc("B").set({ ...eventLog(setup.owner, BASE + 1, "r1"), pageId: 2 });
      const fake = eventProvider();

      await processAndDrain(learnerCtx(setup, fake.registry, eventEntry({ pageIds: [1] })));

      expect(fake.turns).toHaveLength(0);
      expect((await setup.parentRef.get()).data()).toMatchObject({ status: "idle", lastProcessedMessageId: "B" });
      expect((await sessionOf(setup.parentRef))?.eventRuns).toBeUndefined();
    });

    it.each<[string, () => Error & { turnState?: Record<string, unknown> }]>([
      ["a delivery failure", () => new DeliveryFailure("failed", "DEVELOPER_INVALID_REQUEST")],
      ["a permanent error", () => new PermanentUnitError("bad context", "CONTEXT_INVALID")],
      ["a coded transient error", () => new ChatTurnError("PROVIDER_ERROR", "upstream")],
    ])("settles %s on an event turn quietly, saving its run and the state it carries", async (_label, error) => {
      const setup = await learnerSetup("77");
      const { messagesCol, owner, parentRef } = setup;
      await parentRef.set({ error: "an earlier skip", errorCode: "PAGE_NOT_FOUND" }, { merge: true });
      await messagesCol.doc("A").set(plainLog(owner, BASE + 1));
      await messagesCol.doc("B").set(eventLog(owner, BASE + 2, "r1"));
      const fake = eventProvider(() => {
        const e = error();
        e.turnState = { buffered: ["A", "B"] };
        throw e;
      });

      await processAndDrain(learnerCtx(setup, fake.registry, eventEntry()));

      expect(await messagesCol.where("kind", "in", ["assistant", "delivery"]).get().then((q: any) => q.size)).toBe(0);
      const parent = (await parentRef.get()).data() as any;
      expect(parent).toMatchObject({ status: "idle", lastProcessedMessageId: "B" });
      expect(parent.error).toBeUndefined();
      expect(parent.errorCode).toBeUndefined();
      expect(parent.delivery).toBeUndefined();
      const session = await sessionOf(parentRef);
      expect(session.eventRuns).toEqual({ i1: "r1" });
      expect(session.providerState.fake).toEqual({ buffered: ["A", "B"] });
    });

    it("gives a log whose opportunity id would pass 128 characters a hashed one", async () => {
      const setup = await learnerSetup("77");
      const id = "L".repeat(120);
      await setup.messagesCol.doc(id).set(eventLog(setup.owner, BASE + 1, "r1"));
      const fake = eventProvider(() => ({ reply: null, state: {} }));

      await processAndDrain(learnerCtx(setup, fake.registry, eventEntry()));

      expect(fake.turns[0].event?.opportunityId).toMatch(/^h-[0-9a-f]{40}$/);
    });

    it("carries a quiet event settle's run and state into the rest of the drain", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, owner } = setup;
      await messagesCol.doc("B1").set(eventLog(owner, BASE + 1, "r1"));
      await messagesCol.doc("B2").set(eventLog(owner, BASE + 2, "r1"));
      await messagesCol.doc("C").set(plainLog(owner, BASE + 3));
      let calls = 0;
      const fake = eventProvider(() => {
        if (calls++ === 0) {
          const e = new ChatTurnError("PROVIDER_ERROR", "upstream");
          e.turnState = { buffered: ["B1"] };
          throw e;
        }
        return { reply: null, state: {} };
      }, { maxTurnsPerDrain: undefined });

      await processAndDrain(learnerCtx(setup, fake.registry, eventEntry()));

      expect(unitsOf(fake.turns)).toEqual([{ ids: ["B1"], event: "B1" }, { ids: ["B2", "C"], event: null }]);
      expect(fake.turns[1].state).toEqual({ buffered: ["B1"] });
    });

    it("settles a failed event turn with no state on its error without touching the provider's state", async () => {
      const setup = await learnerSetup("77");
      // An earlier entry's state, which the turn starts without: writing its starting state would replace it.
      await setup.parentRef.collection("server").doc("session").set({
        provider: "fake", assistantId: "entry-0", providerState: { fake: { kept: true } }, providerEntries: { fake: "entry-0" },
      });
      await setup.messagesCol.doc("B").set(eventLog(setup.owner, BASE + 1, "r1"));
      const fake = eventProvider(() => {
        throw new DeliveryFailure("failed", "DEVELOPER_INVALID_REQUEST");
      });

      await processAndDrain(learnerCtx(setup, fake.registry, eventEntry()));

      const session = await sessionOf(setup.parentRef);
      expect(fake.turns[0].state).toEqual({});
      expect(session.providerState.fake).toEqual({ kept: true });
      expect(session.providerEntries).toEqual({ fake: "entry-0" });
      expect(session.eventRuns).toEqual({ i1: "r1" });
    });

    it("settles a dead drain's pending event turn quietly, with no reply", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, parentRef, owner } = setup;
      await messagesCol.doc("B").set(eventLog(owner, BASE + 1, "r1"));
      await parentRef.set({
        delivery: { id: "d-old", messageId: "B", state: "unknown", code: "REQUEST_PENDING", requestId: "req_7" },
      }, { merge: true });
      const fake = eventProvider();

      await processAndDrain(learnerCtx(setup, fake.registry, eventEntry()));

      expect(fake.turns).toHaveLength(0);
      expect(await messagesCol.where("kind", "in", ["assistant", "delivery"]).get().then((q: any) => q.size)).toBe(0);
      expect((await parentRef.get()).data()).toMatchObject({ status: "idle", lastProcessedMessageId: "B" });
      expect((await sessionOf(parentRef)).eventRuns).toEqual({ i1: "r1" });
    });

    it("lets the provider that sent a dead drain's pending event turn record its check before the settle", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, parentRef, owner } = setup;
      await messagesCol.doc("B").set(eventLog(owner, BASE + 1, "r1"));
      await parentRef.set({
        delivery: { id: "d-old", messageId: "B", state: "unknown", code: "REQUEST_PENDING", requestId: "req_7" },
      }, { merge: true });
      await parentRef.collection("server").doc("session").set({ deliveryProvider: { deliveryId: "d-old", provider: "fake" } });
      const lost: any[] = [];
      const fake = eventProvider(undefined, {
        lostEvent: async (input: any) => {
          lost.push({ ...input, settled: (await parentRef.get()).get("lastProcessedMessageId") === "B" });
        },
      });

      await processAndDrain(learnerCtx(setup, fake.registry, eventEntry()));

      expect(lost).toEqual([expect.objectContaining({ requestId: "req_7", turnAt: BASE + 1, settled: false })]);
      expect((await parentRef.get()).data()).toMatchObject({ status: "idle", lastProcessedMessageId: "B" });
    });

    it("settles a dead drain's pending log with a reserved interactive_id without recording its run", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, parentRef, owner } = setup;
      await messagesCol.doc("B").set(eventLog(owner, BASE + 1, "r1", "__i1__"));
      await messagesCol.doc("C").set(plainLog(owner, BASE + 2));
      await parentRef.set({
        delivery: { id: "d-old", messageId: "B", state: "unknown", code: "REQUEST_PENDING", requestId: "req_7" },
      }, { merge: true });
      const fake = eventProvider(() => ({ reply: null, state: {} }));

      await processAndDrain(learnerCtx(setup, fake.registry, eventEntry()));

      expect(unitsOf(fake.turns)).toEqual([{ ids: ["C"], event: null }]);
      expect((await parentRef.get()).data()).toMatchObject({ status: "idle", lastProcessedMessageId: "C" });
      expect((await sessionOf(parentRef))?.eventRuns).toBeUndefined();
    });

    it("saves the signals of an event turn's unit when its reply cannot be saved", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, parentRef, owner, conversation } = setup;
      await messagesCol.doc("A").set(plainLog(owner, BASE + 1));
      await messagesCol.doc("B").set(eventLog(owner, BASE + 2, "r1"));
      const lostUnits: string[][] = [];
      const fake = eventProvider(() => ({ reply: { userText: "lost" }, state: {}, replyRecord: { unsaveable: undefined } }), {
        lostWrites: async (input: any) => {
          lostUnits.push(input.docs.map((d: any) => d.id));
          return [{ path: "signals/lost", data: { sources: input.docs.map((d: any) => d.id) } }];
        },
      });
      const process = fake.provider.processTurn;
      fake.provider.processTurn = async turn => {
        await turn.markPending("req_9");
        return process(turn);
      };

      await processAndDrain(learnerCtx(setup, fake.registry, eventEntry()));

      expect(lostUnits).toEqual([["A", "B"]]);
      const classPath = `sources/${conversation.source}/chats/${conversation.uid}/classes/${owner.context_id}`;
      expect((await db.doc(`${classPath}/signals/lost`).get()).data()).toEqual({ sources: ["A", "B"] });
      expect((await parentRef.get()).data()).toMatchObject({ status: "idle", lastProcessedMessageId: "B" });
    });

    it("lets the provider record the check of an event turn whose reply cannot be saved", async () => {
      const setup = await learnerSetup("77");
      await setup.messagesCol.doc("B").set(eventLog(setup.owner, BASE + 1, "r1"));
      const lost: any[] = [];
      const fake = eventProvider(() => ({ reply: { userText: "lost" }, state: {}, replyRecord: { unsaveable: undefined } }), {
        lostEvent: async (input: any) => {
          lost.push(input);
        },
      });
      const process = fake.provider.processTurn;
      fake.provider.processTurn = async turn => {
        await turn.markPending("req_9");
        return process(turn);
      };

      await processAndDrain(learnerCtx(setup, fake.registry, eventEntry()));

      expect(lost).toEqual([expect.objectContaining({ requestId: "req_9", turnAt: BASE + 1 })]);
      expect(await assistantDocs(setup.messagesCol)).toHaveLength(0);
      expect((await setup.parentRef.get()).get("status")).toBe("idle");
    });

    it("commits the state a pending event turn hands markPending", async () => {
      const setup = await learnerSetup("77");
      await setup.messagesCol.doc("B").set(eventLog(setup.owner, BASE + 1, "r1"));
      let during: any;
      const fake = eventProvider(() => ({ reply: null, state: { after: true } }));
      const process = fake.provider.processTurn;
      fake.provider.processTurn = async turn => {
        await turn.markPending("req_9", { pending: true });
        during = (await sessionOf(setup.parentRef)).providerState.fake;
        return process(turn);
      };

      await processAndDrain(learnerCtx(setup, fake.registry, eventEntry()));

      expect(during).toEqual({ pending: true });
      expect((await sessionOf(setup.parentRef)).providerState.fake).toEqual({ after: true });
    });

    it("hands the event turn an int createdAt as a Date", async () => {
      const setup = await learnerSetup("77");
      await setup.messagesCol.doc("B").set({ ...eventLog(setup.owner, BASE + 1, "r1"), createdAt: 1796408533668 });
      const fake = eventProvider();

      await processAndDrain(learnerCtx(setup, fake.registry, eventEntry()));

      expect(fake.turns[0].event?.occurredAt).toEqual(new Date(1796408533668));
    });

    it("keeps a completed run's log a silent log turn on OpenAI, though its entry takes event turns", async () => {
      const setup = await learnerSetup("77");
      await seedABC(setup);
      const openai = makeFakeOpenAI();
      const providers = createProviderRegistry({
        openai: () => createOpenAIProvider({ openai: openai as any, model: "m", genericText: "generic" }),
      });
      const restore = stubActivityFetch({ 5: [1] });
      try {
        await processAndDrain(learnerCtx(setup, providers, eventEntry({ provider: "openai" })));
      } finally {
        restore();
      }

      expect(openai.calls.responses).toBe(1);
      expect(await assistantDocs(setup.messagesCol)).toHaveLength(0);
    });
  });

  describe("interactive turns, answer units and quiet failures", () => {
    const interactive = (owner: any, at: number, over: Record<string, any> = {}) => ({
      ...learnerUser(owner, 5, 1, at), kind: "interactive", text: "why?", replyTo: "interactive",
      targetId: "help-button", interactive: { interactiveId: "hazbot", targets: [], basis: { stateEpoch: "e", stateCursor: "1" } },
      ...over,
    });
    const answer = (owner: any, at: number, refId: string) => ({
      ...learnerLog(owner, 5, 1, at), kind: "answer", refId, cleared: false, answerText: "my answer",
    });
    const docsOfKind = async (messagesCol: any, kind: string) =>
      (await messagesCol.where("kind", "==", kind).get()).docs;
    const capped = (p: TutorProvider) => createProviderRegistry({ fake: () => ({ ...p, maxTurnsPerDrain: 1 }) });

    it("saves the state a failed interactive-surface turn carries, and writes its error reply", async () => {
      const setup = await learnerSetup("77");
      await setup.messagesCol.doc("i1").set(interactive(setup.owner, BASE + 1));
      const fake = fakeProvider(() => {
        const e = new ChatTurnError("PROVIDER_ERROR", "upstream");
        e.turnState = { moved: true };
        throw e;
      });

      await processAndDrain(learnerCtx(setup, createProviderRegistry({ fake: () => fake.provider }), entryDoc("fake", 5)));

      expect((await docsOfKind(setup.messagesCol, "assistant")).map((d: any) => d.get("errorCode"))).toEqual(["PROVIDER_ERROR"]);
      expect((await setup.parentRef.collection("server").doc("session").get()).get("providerState.fake")).toEqual({ moved: true });
    });

    it("answers an interactive doc in order between user docs and logs, with its text and replyTo", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, owner } = setup;
      await messagesCol.doc("u1").set(learnerUser(owner, 5, 1, BASE + 1));
      await messagesCol.doc("l1").set(learnerLog(owner, 5, 1, BASE + 2));
      await messagesCol.doc("i1").set(interactive(owner, BASE + 3, { replyTo: "chat" }));
      await messagesCol.doc("u2").set(learnerUser(owner, 5, 1, BASE + 4));
      const fake = fakeProvider(turn => ({
        reply: turn.unit.kind === "log" ? null : { userText: `re ${turn.unit.docs[0].id}` }, state: {},
      }));

      await processAndDrain(learnerCtx(setup, createProviderRegistry({ fake: () => fake.provider }), entryDoc("fake", 5)));

      expect(fake.turns.map(t => [t.unit.kind, t.unit.docs[0].id])).toEqual([
        ["user", "u1"], ["log", "l1"], ["interactive", "i1"], ["user", "u2"],
      ]);
      expect(fake.turns[2].unit.docs[0].get("text")).toBe("why?");
      expect(fake.turns[2].unit.docs[0].get("replyTo")).toBe("chat");
      const replies = (await messagesCol.where("kind", "==", "assistant").orderBy("createdAt").get()).docs
        .map((d: any) => [d.get("sourceMessageId"), d.get("userText")]);
      expect(replies).toEqual([["u1", "re u1"], ["i1", "re i1"], ["u2", "re u2"]]);
    });

    it("writes a reply's tours and errorCode on its assistant doc", async () => {
      const setup = await learnerSetup("77");
      await setup.messagesCol.doc("i1").set(interactive(setup.owner, BASE + 1));
      const tour: Tour = {
        tourId: "d1", basis: { stateEpoch: "e", stateCursor: "1" }, order: 0,
        steps: [{ interactiveId: "sim", targetId: "wind", text: "Look here", advance: "button", receiptStepId: "s1" }],
      };
      const fake = fakeProvider(() => ({ reply: { userText: null, errorCode: "TEXT_REQUIRED", tours: [tour] }, state: {} }));

      await processAndDrain(learnerCtx(setup, createProviderRegistry({ fake: () => fake.provider }), entryDoc("fake", 5)));

      const [reply] = await assistantDocs(setup.messagesCol);
      expect(reply).toMatchObject({ userText: null, errorCode: "TEXT_REQUIRED", tours: [tour], sourceMessageId: "i1" });
    });

    it("writes a reply's change requests on its assistant doc, and no key when there are none", async () => {
      const setup = await learnerSetup("78");
      await setup.messagesCol.doc("i1").set(interactive(setup.owner, BASE + 1));
      await setup.messagesCol.doc("i2").set(interactive(setup.owner, BASE + 2));
      const change: ChangeRequest = {
        directiveId: "d1", op: "set", interactiveId: "sim", targetId: "wind-speed", value: 10, label: "Set it?",
        basis: { stateEpoch: "e", stateCursor: "1" }, order: 0,
      };
      const fake = fakeProvider(turn => ({
        reply: { userText: "ok", changeRequests: turn.unit.docs[0].id === "i1" ? [change] : [] }, state: {},
      }));

      await processAndDrain(learnerCtx(setup, createProviderRegistry({ fake: () => fake.provider }), entryDoc("fake", 5)));

      const replies = await assistantDocs(setup.messagesCol);
      const replyTo = (id: string) => replies.find((r: any) => r.sourceMessageId === id);
      expect(replies).toHaveLength(2);
      expect(replyTo("i1").changeRequests).toEqual([change]);
      expect("changeRequests" in replyTo("i2")).toBe(false);
    });

    it("answers a textless interactive doc TEXT_REQUIRED on OpenAI with no call, and a padded one with a reply", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, parentRef, owner } = setup;
      const { text: _text, ...textless } = interactive(owner, BASE + 1);
      await messagesCol.doc("i1").set(textless);
      const openai = makeFakeOpenAI();
      const providers = createProviderRegistry({
        openai: () => createOpenAIProvider({ openai: openai as any, model: "m", genericText: "generic" }),
      });

      await processAndDrain(learnerCtx(setup, providers));

      expect(openai.calls).toEqual({ responses: 0, conversations: 0, items: 0 });
      expect(await assistantDocs(messagesCol)).toEqual([expect.objectContaining({
        kind: "assistant", userText: null, errorCode: "TEXT_REQUIRED", sourceMessageId: "i1",
      })]);
      const parent = (await parentRef.get()).data() as any;
      expect(parent.status).toBe("idle");
      expect(parent.errorCode).toBeUndefined();

      await parentRef.set({ status: "generating" }, { merge: true });
      await messagesCol.doc("i2").set(interactive(owner, BASE + 2, { text: "  why?  " }));
      const restore = stubActivityFetch({ 5: [1] });
      try {
        await processAndDrain(learnerCtx(setup, providers));
      } finally {
        restore();
      }
      expect(openai.calls.responses).toBe(1);
      expect((await assistantDocs(messagesCol)).find((r: any) => r.sourceMessageId === "i2"))
        .toMatchObject({ userText: "a hint" });
    });

    it.each(["interactive", "answer"])("drains a created %s doc from the create trigger", async kind => {
      const setup = await learnerSetup("77");
      await setup.parentRef.set({ status: "idle", lockedAt: admin.firestore.FieldValue.delete() }, { merge: true });
      const doc = kind === "interactive" ? interactive(setup.owner, BASE + 1) : answer(setup.owner, BASE + 1, "q1");
      await setup.messagesCol.doc("d1").set(doc);
      const fake = fakeProvider();
      fake.provider.onAnswers = async () => ({ state: {} });

      await handleMessageCreate(await setup.messagesCol.doc("d1").get(), setup.conversation, {
        providers: () => createProviderRegistry({ fake: () => fake.provider }),
        loadAssistants: async () => indexAssistants(entryDoc("fake", 5)),
      });

      expect((await setup.parentRef.get()).data()).toMatchObject({ status: "idle", lastProcessedMessageId: "d1" });
      expect(await assistantDocs(setup.messagesCol)).toHaveLength(kind === "interactive" ? 1 : 0);
    });

    it("counts an interactive unit toward the turn cap", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, owner, conversation } = setup;
      await messagesCol.doc("u1").set(learnerUser(owner, 5, 1, BASE + 1));
      await messagesCol.doc("i1").set(interactive(owner, BASE + 2, { replyTo: "chat" }));
      const fake = fakeProvider();
      const ctx = learnerCtx(setup, capped(fake.provider), entryDoc("fake", 5));

      await processAndDrain(ctx);
      expect(fake.turns.map(t => t.unit.docs[0].id)).toEqual(["u1"]);
      expect(await wakesFor(conversation.uid as string)).toHaveLength(1);

      await processAndDrain(ctx);
      expect(fake.turns.map(t => t.unit.docs[0].id)).toEqual(["u1", "i1"]);
    });

    it("settles a failed delivery on an interactive-surface turn with an error reply, not a held queue", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, parentRef, owner, conversation } = setup;
      await messagesCol.doc("i1").set(interactive(owner, BASE + 1));
      await messagesCol.doc("u2").set(learnerUser(owner, 5, 1, BASE + 2));
      await parentRef.collection("server").doc("request").set({ requestId: "req_1", sourceIds: ["i1"] });
      const fake = fakeProvider(() => ({ reply: { userText: "ok" }, state: {} }));
      const process = fake.provider.processTurn;
      fake.provider.processTurn = async turn => {
        if (turn.unit.kind === "interactive") {
          await turn.markPending("req_1");
          throw new DeliveryFailure("failed", "DEVELOPER_INVALID_REQUEST", "req_1");
        }
        return process(turn);
      };
      const ctx = learnerCtx(setup, capped(fake.provider), entryDoc("fake", 5));

      await processAndDrain(ctx);

      const [reply] = await assistantDocs(messagesCol);
      expect(reply).toMatchObject({
        kind: "assistant", userText: null, errorCode: "DEVELOPER_INVALID_REQUEST", sourceMessageId: "i1",
        activityId: 5, pageId: 1, platform_user_id: "1234",
      });
      expect(reply.createdAt).toBeInstanceOf(admin.firestore.Timestamp);
      const parent = (await parentRef.get()).data() as any;
      expect(parent.delivery).toBeUndefined();
      expect(parent.error).toBeUndefined();
      expect(parent.lastProcessedMessageId).toBe("i1");
      expect((await parentRef.collection("server").doc("request").get()).exists).toBe(false);
      expect(await docsOfKind(messagesCol, "delivery")).toHaveLength(0);
      expect(await wakesFor(conversation.uid as string)).toHaveLength(1);

      await processAndDrain(ctx);
      expect(fake.turns.map(t => t.unit.docs[0].id)).toEqual(["u2"]);
      expect((await assistantDocs(messagesCol)).map((r: any) => r.sourceMessageId).sort()).toEqual(["i1", "u2"]);
      expect((await parentRef.get()).get("status")).toBe("idle");
    });

    it("records a failed delivery on a chat-surface interactive turn as a student's turn", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, parentRef, owner } = setup;
      await messagesCol.doc("i1").set(interactive(owner, BASE + 1, { replyTo: "chat" }));
      const fake = fakeProvider(() => {
        throw new DeliveryFailure("failed", "DEVELOPER_INVALID_REQUEST", "req_1");
      });

      await expect(processAndDrain(learnerCtx(setup, createProviderRegistry({ fake: () => fake.provider }),
        entryDoc("fake", 5)))).rejects.toThrow();

      const parent = (await parentRef.get()).data() as any;
      expect(parent.delivery).toMatchObject({ messageId: "i1", state: "failed", code: "DEVELOPER_INVALID_REQUEST" });
      expect(parent.status).toBe("error");
      expect(await docsOfKind(messagesCol, "delivery")).toHaveLength(1);
      expect(await assistantDocs(messagesCol)).toHaveLength(0);
    });

    it.each<[string, () => Error, string]>([
      ["a permanent error", () => new PermanentUnitError("bad context", "CONTEXT_INVALID"), "CONTEXT_INVALID"],
      ["a transient error", () => new ChatTurnError("PROVIDER_ERROR", "upstream"), "PROVIDER_ERROR"],
      ["an uncoded throw", () => new Error("boom"), "PROVIDER_ERROR"],
    ])("settles %s on an interactive-surface turn quietly and answers the next doc", async (_l, error, code) => {
      const setup = await learnerSetup("77");
      const { messagesCol, parentRef, owner } = setup;
      await parentRef.set({ error: "an earlier skip", errorCode: "PAGE_NOT_FOUND" }, { merge: true });
      await messagesCol.doc("i1").set(interactive(owner, BASE + 1));
      await messagesCol.doc("u2").set(learnerUser(owner, 5, 1, BASE + 2));
      const fake = fakeProvider(turn => {
        if (turn.unit.kind === "interactive") {
          throw error();
        }
        return { reply: { userText: "ok" }, state: {} };
      });
      const ctx = learnerCtx(setup, capped(fake.provider), entryDoc("fake", 5));

      await processAndDrain(ctx);
      const settled = (await parentRef.get()).data() as any;
      expect(settled.lastProcessedMessageId).toBe("i1");
      expect(settled.error).toBe("an earlier skip");
      expect((await assistantDocs(messagesCol))[0]).toMatchObject({ userText: null, errorCode: code, sourceMessageId: "i1" });

      await processAndDrain(ctx);
      const parent = (await parentRef.get()).data() as any;
      expect(fake.turns.map(t => t.unit.docs[0].id)).toEqual(["i1", "u2"]);
      expect(parent.status).toBe("idle");
      expect(parent.error).toBeUndefined();
      expect(parent.errorCode).toBeUndefined();
    });

    it("settles an interactive-surface turn whose delivery is unconfirmed quietly, not holding the queue", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, parentRef, owner } = setup;
      await messagesCol.doc("i1").set(interactive(owner, BASE + 1));
      await messagesCol.doc("u2").set(learnerUser(owner, 5, 1, BASE + 2));
      const fake = fakeProvider(turn => {
        if (turn.unit.kind === "interactive") {
          throw new DeliveryFailure("blocked", "DELIVERY_UNCONFIRMED");
        }
        return { reply: { userText: "ok" }, state: {} };
      });
      const ctx = learnerCtx(setup, capped(fake.provider), entryDoc("fake", 5));

      await processAndDrain(ctx);

      expect((await assistantDocs(messagesCol))[0]).toMatchObject({
        userText: null, errorCode: "DELIVERY_UNCONFIRMED", sourceMessageId: "i1",
      });
      expect((await parentRef.get()).get("delivery")).toBeUndefined();
      expect(await docsOfKind(messagesCol, "delivery")).toHaveLength(0);

      await processAndDrain(ctx);
      expect(fake.turns.map(t => t.unit.docs[0].id)).toEqual(["i1", "u2"]);
      expect((await parentRef.get()).get("status")).toBe("idle");
    });

    it("settles an interactive-surface turn quietly when it cannot be routed", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, parentRef, owner } = setup;
      await messagesCol.doc("i1").set(interactive(owner, BASE + 1, { pageId: 2 }));
      const fake = fakeProvider();

      await processAndDrain(learnerCtx(setup, createProviderRegistry({ fake: () => fake.provider }), entryDoc("fake", 5, [1])));

      expect(fake.turns).toHaveLength(0);
      expect(await assistantDocs(messagesCol)).toEqual([expect.objectContaining({
        userText: null, errorCode: "PAGE_NOT_ENABLED", sourceMessageId: "i1", activityId: 5, pageId: 2,
      })]);
      const parent = (await parentRef.get()).data() as any;
      expect(parent).toMatchObject({ status: "idle", lastProcessedMessageId: "i1" });
      expect(parent.error).toBeUndefined();
    });

    it("settles an OpenAI rejection on an interactive-surface turn as PROVIDER_ERROR", async () => {
      const setup = await learnerSetup("77");
      await setup.messagesCol.doc("i1").set(interactive(setup.owner, BASE + 1));
      const openai = makeFakeOpenAI();
      openai.responses.create = async () => { throw new Error("503 upstream unavailable"); };
      const providers = createProviderRegistry({
        openai: () => createOpenAIProvider({ openai: openai as any, model: "m", genericText: "generic" }),
      });
      const restore = stubActivityFetch({ 5: [1] });
      try {
        await processAndDrain(learnerCtx(setup, providers));
      } finally {
        restore();
      }
      expect(await assistantDocs(setup.messagesCol)).toEqual([expect.objectContaining({
        userText: null, errorCode: "PROVIDER_ERROR", sourceMessageId: "i1",
      })]);
      const parent = (await setup.parentRef.get()).data() as any;
      expect(parent.status).toBe("idle");
      expect(parent.error).toBeUndefined();
    });

    it("settles an interactive-surface turn quietly when its reply cannot be saved", async () => {
      const setup = await learnerSetup("77");
      await setup.messagesCol.doc("i1").set(interactive(setup.owner, BASE + 1));
      const fake = fakeProvider(() => ({ reply: { userText: "lost" }, state: {}, replyRecord: { unsaveable: undefined } }));
      const process = fake.provider.processTurn;
      fake.provider.processTurn = async turn => {
        await turn.markPending("req_9");
        return process(turn);
      };

      await processAndDrain(learnerCtx(setup, createProviderRegistry({ fake: () => fake.provider }), entryDoc("fake", 5)));

      expect(await assistantDocs(setup.messagesCol)).toEqual([expect.objectContaining({
        userText: null, errorCode: "DELIVERY_UNCONFIRMED", sourceMessageId: "i1",
      })]);
      const parent = (await setup.parentRef.get()).data() as any;
      expect(parent.delivery).toBeUndefined();
      expect(parent.status).toBe("idle");
      expect(await docsOfKind(setup.messagesCol, "delivery")).toHaveLength(0);
    });

    it("settles an interactive-surface turn quietly when its reply cannot be saved and no request was pending", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, owner, conversation } = setup;
      await messagesCol.doc("i1").set(interactive(owner, BASE + 1));
      await messagesCol.doc("u2").set(learnerUser(owner, 5, 1, BASE + 2));
      const fake = fakeProvider(() => ({ reply: { userText: "lost" }, state: {}, replyRecord: { unsaveable: undefined } }));

      await processAndDrain(learnerCtx(setup, capped(fake.provider), entryDoc("fake", 5)));

      expect(fake.turns.map(t => t.unit.docs[0].id)).toEqual(["i1"]);
      expect(await assistantDocs(messagesCol)).toEqual([expect.objectContaining({
        userText: null, errorCode: "INTERNAL_ERROR", sourceMessageId: "i1",
      })]);
      const parent = (await setup.parentRef.get()).data() as any;
      expect(parent.lastProcessedMessageId).toBe("i1");
      expect(parent.delivery).toBeUndefined();
      expect(await wakesFor(conversation.uid as string)).toHaveLength(1);
    });

    it("leaves a quiet head unit unsettled when the hand-off at the turn cap fails", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, owner } = setup;
      await messagesCol.doc("u1").set(learnerUser(owner, 5, 1, BASE + 1));
      await messagesCol.doc("i2").set(interactive(owner, BASE + 2));
      const fake = fakeProvider();
      const collection = db.collection.bind(db);
      const refused = jest.spyOn(db, "collection").mockImplementation((path: string) => {
        if (path === WAKE_COLLECTION) {
          throw new Error("wake refused");
        }
        return collection(path);
      });

      try {
        await expect(processAndDrain(learnerCtx(setup, capped(fake.provider), entryDoc("fake", 5))))
          .rejects.toThrow("wake refused");
      } finally {
        refused.mockRestore();
      }

      expect(fake.turns.map(t => t.unit.docs[0].id)).toEqual(["u1"]);
      expect((await assistantDocs(messagesCol)).map((d: any) => d.sourceMessageId)).toEqual(["u1"]);
      expect((await setup.parentRef.get()).get("lastProcessedMessageId")).toBe("u1");
    });

    it("settles a dead drain's pending interactive-surface turn quietly, leaving its controls stale", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, parentRef, owner } = setup;
      await messagesCol.doc("i1").set(interactive(owner, BASE + 1));
      await messagesCol.doc("r1").set({
        ...owner, kind: "recovery", action: "retry", recoveryId: "d-old", createdAt: ts(BASE + 2),
        activityId: 5, pageId: 1, pageVisitId: "pv",
      });
      await messagesCol.doc("u2").set(learnerUser(owner, 5, 1, BASE + 3));
      await parentRef.set({
        delivery: { id: "d-old", messageId: "i1", state: "unknown", code: "REQUEST_PENDING", requestId: "req_7" },
      }, { merge: true });
      const fake = fakeProvider();

      await processAndDrain(learnerCtx(setup, createProviderRegistry({ fake: () => fake.provider }), entryDoc("fake", 5)));

      expect((await messagesCol.doc("r1").get()).get("disposition")).toBe("stale_or_invalid");
      expect(fake.turns.map(t => t.unit.docs[0].id)).toEqual(["u2"]);
      const replies = await assistantDocs(messagesCol);
      expect(replies.find((r: any) => r.sourceMessageId === "i1"))
        .toMatchObject({ userText: null, errorCode: "DELIVERY_UNCONFIRMED" });
      const parent = (await parentRef.get()).data() as any;
      expect(parent.delivery).toBeUndefined();
      expect(parent.status).toBe("idle");
      expect(await docsOfKind(messagesCol, "delivery")).toHaveLength(0);
    });

    it("resends a retried chat-surface interactive doc through the provider that sent it", async () => {
      const run = async (doc: Record<string, any>) => {
        const setup = await learnerSetup("77");
        await setup.messagesCol.doc("m1").set(doc.kind === "user" ? learnerUser(setup.owner, 5, 1, BASE + 1) : doc);
        await setup.parentRef.collection("server").doc("session").set({ resend: { messageId: "m1", provider: "fake" } });
        const fake = fakeProvider();
        const openai = fakeProvider();
        await processAndDrain(learnerCtx(setup,
          createProviderRegistry({ fake: () => fake.provider, openai: () => openai.provider })));
        return { fake: fake.turns.length, openai: openai.turns.length };
      };
      const owner = learnerOwner("77");
      expect(await run(interactive(owner, BASE + 1, { replyTo: "chat" }))).toEqual({ fake: 1, openai: 0 });
      expect(await run({ kind: "user" })).toEqual({ fake: 1, openai: 0 });
    });

    it("steps over an answer unit with no onAnswers without loading the learner", async () => {
      const setup = await learnerSetup("77");
      await setup.messagesCol.doc("a1").set(answer(setup.owner, BASE + 1, "q1"));
      const fake = fakeProvider();
      await db.doc(`sources/s/chats/${setup.uid}/classes/class-a`).set({
        owner: { platform_id: PLATFORM, platform_user_id: "9999", context_id: "class-a" }, learnerId: "ap-other",
      });

      await processAndDrain(learnerCtx(setup, createProviderRegistry({ fake: () => fake.provider }), entryDoc("fake", 5)));

      const parent = (await setup.parentRef.get()).data() as any;
      expect(parent).toMatchObject({ status: "idle", lastProcessedMessageId: "a1" });
      expect(parent.error).toBeUndefined();
      expect(fake.turns).toHaveLength(0);
      expect(await assistantDocs(setup.messagesCol)).toHaveLength(0);
    });

    it("does not count an answer unit stepped over toward its provider's cap", async () => {
      const setup = await learnerSetup("77");
      await setup.messagesCol.doc("a1").set(answer(setup.owner, BASE + 1, "q1"));
      await setup.messagesCol.doc("u2").set(learnerUser(setup.owner, 5, 1, BASE + 2));
      const fake = fakeProvider();
      const providers = createProviderRegistry({ fake: () => ({ ...fake.provider, maxTurnsPerDrain: 1 }) });

      await processAndDrain(learnerCtx(setup, providers, entryDoc("fake", 5)));

      expect(fake.turns.map(t => t.unit.docs[0].id)).toEqual(["u2"]);
      expect(await wakesFor(setup.conversation.uid as string)).toHaveLength(0);
      expect((await setup.parentRef.get()).data()).toMatchObject({ status: "idle", lastProcessedMessageId: "u2" });
    });

    it("takes answer units without processTurn on OpenAI, moving the cursor past them", async () => {
      const setup = await learnerSetup("77");
      await setup.messagesCol.doc("a1").set(answer(setup.owner, BASE + 1, "q1"));
      const openai = makeFakeOpenAI();
      const providers = createProviderRegistry({
        openai: () => createOpenAIProvider({ openai: openai as any, model: "m", genericText: "generic" }),
      });

      await processAndDrain(learnerCtx(setup, providers));

      expect(openai.calls).toEqual({ responses: 0, conversations: 0, items: 0 });
      expect(await assistantDocs(setup.messagesCol)).toHaveLength(0);
      expect((await setup.parentRef.get()).data()).toMatchObject({ status: "idle", lastProcessedMessageId: "a1" });
    });

    it("hands an answer unit to onAnswers once, saves its state with the cursor and counts no turn", async () => {
      const setup = await learnerSetup("77");
      const { messagesCol, parentRef, owner, conversation } = setup;
      await messagesCol.doc("u1").set(learnerUser(owner, 5, 1, BASE + 1));
      await messagesCol.doc("a1").set(answer(owner, BASE + 2, "q1"));
      await messagesCol.doc("a2").set(answer(owner, BASE + 3, "q2"));
      await messagesCol.doc("i1").set(interactive(owner, BASE + 4, { replyTo: "chat" }));
      const fake = fakeProvider();
      const answered: string[][] = [];
      fake.provider.onAnswers = async turn => {
        answered.push(turn.unit.docs.map(d => d.id));
        return { state: { answers: answered.length } };
      };
      const ctx = learnerCtx(setup, capped(fake.provider), entryDoc("fake", 5));

      await processAndDrain(ctx);

      expect(fake.turns.map(t => t.unit.docs[0].id)).toEqual(["u1"]);
      expect(answered).toEqual([["a1", "a2"]]);
      expect((await assistantDocs(messagesCol)).map((r: any) => r.sourceMessageId)).toEqual(["u1"]);
      expect((await parentRef.get()).get("lastProcessedMessageId")).toBe("a2");
      const session = (await parentRef.collection("server").doc("session").get()).data() as any;
      expect(session.providerState.fake).toEqual({ answers: 1 });
      expect(await wakesFor(conversation.uid as string)).toHaveLength(1);

      await processAndDrain(ctx);
      expect(fake.turns.map(t => t.unit.docs[0].id)).toEqual(["u1", "i1"]);
      expect(answered).toHaveLength(1);
    });

    it("does not apply the entry's pageIds to an answer unit", async () => {
      const setup = await learnerSetup("77");
      await setup.messagesCol.doc("a1").set({ ...answer(setup.owner, BASE + 1, "q1"), pageId: 2 });
      const fake = fakeProvider();
      let calls = 0;
      fake.provider.onAnswers = async () => {
        calls++;
        return { state: {} };
      };

      await processAndDrain(learnerCtx(setup, createProviderRegistry({ fake: () => fake.provider }), entryDoc("fake", 5, [1])));

      expect(calls).toBe(1);
      expect((await setup.parentRef.get()).data()).toMatchObject({ status: "idle", lastProcessedMessageId: "a1" });
    });

    it("fetches a log-first turn from the log's own host, and an old-path log with none from the default host", async () => {
      const staging = "authoring.lara.staging.concord.org";
      const providers = createProviderRegistry({
        openai: () => createOpenAIProvider({
          openai: makeFakeOpenAI() as any, model: "m", genericText: "generic", defaultAuthoringHost: staging,
        }),
      });
      const setup = await learnerSetup("77");
      await setup.messagesCol.doc("l1").set(learnerLog(setup.owner, 14384, 164319, BASE + 1,
        `${AUTHORING}/activities/14384`));
      const restore = stubActivityFetch({ 14384: [164319] });
      try {
        await processAndDrain(learnerCtx(setup, providers));
        expect(restore.urls).toEqual([`${AUTHORING}/api/v1/activities/14384.json`]);

        const { parentRef, messagesCol, pageId, activityId } = freshPaths();
        await parentRef.set({ run_key: "anon-run-0123456789", status: "generating" });
        await messagesCol.doc("l1").set({ kind: "log", action: "change", createdAt: ts(BASE + 1),
          run_key: "anon-run-0123456789" });
        await processAndDrain({ ...ctxFor(parentRef, messagesCol, makeFakeOpenAI(), pageId), providers });
        expect(restore.urls[1]).toBe(`https://${staging}/api/v1/activities/${activityId}.json`);
      } finally {
        restore();
      }
    });
  });
});
