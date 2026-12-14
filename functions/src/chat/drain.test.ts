// Tests for the drain.
//   - extractUnit (log coalescing + cap): PURE, always runs.
//   - processAndDrain, acquireLock, routing and the learner path: need the Firestore emulator, with fake
//     providers and a fake OpenAI client (no network, no spend). They self-SKIP when FIRESTORE_EMULATOR_HOST
//     is unset, and run under:
//       firebase emulators:exec --only firestore --project report-service-dev "npx jest --runInBand src/chat"
import * as admin from "firebase-admin";
import { WAKE_COLLECTION, extractUnit, processAndDrain, acquireLock, DrainContext } from "./drain";
import { AssistantConfigDoc, indexAssistants } from "./assistants";
import { ChatTurnError, errorCodeOf } from "./codes";
import { Conversation, learnerConversation, legacyConversation, placeOf } from "./conversation";
import { clearActivityCache } from "./fetch-activity";
import { handleMessageCreate } from "./handle-create";
import { buildLogBatchEnvelope, createOpenAIProvider } from "./openai-provider";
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

  it("caps a coalesced log run at MAX_COALESCED_LOGS (20) — overflow drains next turn", () => {
    const logs = Array.from({ length: 25 }, (_, i) => fakeSnap(`l${i}`, "log"));
    const u = extractUnit(logs);
    expect(u.kind).toBe("log");
    expect(u.docs).toHaveLength(20);
  });
});

// A fake snapshot whose .data() returns a log doc (buildLogBatchEnvelope reads .data()).
const fakeLogSnap = (data: any) => ({ data: () => data } as any);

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
});
