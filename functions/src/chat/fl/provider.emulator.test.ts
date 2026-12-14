// The ForeverLearning provider against a stub ForeverLearning. Runs under `npm run test:emulator`;
// self-skips without FIRESTORE_EMULATOR_HOST.
import * as fs from "fs";
import * as admin from "firebase-admin";
import * as path from "path";

import { AssistantConfigDoc, indexAssistants } from "../assistants";
import { learnerConversation, legacyConversation } from "../conversation";
import { WAKE_COLLECTION } from "../drain";
import { clearActivityCache } from "../fetch-activity";
import { HandlerDeps, handleMessageCreate, handleWake } from "../handle-create";
import { ChatTurn, TutorProvider, createProviderRegistry, noDeliveryRecovery } from "../provider";
import { clearCatalogCache } from "./catalog";
import { createFlClient } from "./client";
import { createForeverLearningProvider } from "./provider";
import { LeaseBudget } from "./lease";
import { FlStub, startFlStub } from "./stub";
import { validateContext } from "./validate";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(30000);

const FIXTURES = path.join(__dirname, "__fixtures__");
const realFetch: typeof fetch = globalThis.fetch.bind(globalThis);
const SEQUENCE_URL = "https://authoring.concord.org/sequences/855";
const ts = (ms: number) => admin.firestore.Timestamp.fromMillis(ms);
const BASE = 1_700_000_000_000;

const entry = (id: string, provider: string, over: Record<string, unknown> = {}) => ({
  id, enabled: true, provider, intro: null, view: "page" as const, studentCanChooseView: false,
  forwardLogsWhileClosed: true, ...over,
});
const assistants = (flOver: Record<string, unknown> = {}): AssistantConfigDoc => ({
  assistants: [entry("wildfire-855", "foreverlearning", flOver), entry("plain", "openai")],
  resources: [
    { key: "authoring.concord.org/activities/14384", assistantId: "wildfire-855" },
    { key: "authoring.concord.org/activities/14385", assistantId: "wildfire-855" },
    { key: "authoring.concord.org/activities/999", assistantId: "plain" },
  ],
});

// Serves the committed activity JSON for authoring URLs and passes everything else to the network.
const serveActivities = () => {
  const g = globalThis as any;
  const previous = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    const id = /^https:\/\/authoring\.concord\.org\/api\/v1\/activities\/(\d+)\.json$/.exec(url)?.[1];
    if (id) {
      const file = path.join(FIXTURES, `activity-${id}.json`);
      return fs.existsSync(file)
        ? new Response(fs.readFileSync(file, "utf8"), { status: 200, headers: { "Content-Type": "application/json" } })
        : new Response("", { status: 404 });
    }
    return realFetch(url, init);
  };
  return () => {
    g.fetch = previous;
  };
};

const fakeOpenAI = () => {
  const turns: ChatTurn[] = [];
  const provider: TutorProvider = {
    id: "openai",
    recover: noDeliveryRecovery,
    processTurn: async turn => {
      turns.push(turn);
      return { reply: turn.unit.kind === "user" ? { userText: "openai" } : null, state: {} };
    },
  };
  return { provider, turns };
};

describeEmu("the ForeverLearning provider [emulator]", () => {
  let db: admin.firestore.Firestore;
  let stub: FlStub;
  let restoreFetch: () => void;
  let n = 0;

  beforeAll(() => {
    if (!admin.apps.length) {
      admin.initializeApp({ projectId: "report-service-dev" });
    }
    db = admin.firestore();
  });

  beforeEach(async () => {
    stub = await startFlStub();
    restoreFetch = serveActivities();
  });

  afterEach(async () => {
    restoreFetch();
    await stub.close();
    clearActivityCache();
    clearCatalogCache();
  });

  const clientFor = (opts: { chatTimeoutMs?: number } = {}) =>
    createFlClient({ baseUrl: stub.url, assignmentId: "asg_test", apiKey: "key_test", fetchImpl: realFetch, ...opts });

  const depsFor = (opts: {
    chatTimeoutMs?: number; config?: AssistantConfigDoc; openai?: TutorProvider; newBudget?: () => LeaseBudget;
  } = {}) => {
    const provider = createForeverLearningProvider({ client: clientFor(opts), db, newBudget: opts.newBudget });
    const deps: HandlerDeps = {
      providers: () => createProviderRegistry({
        foreverlearning: () => provider,
        openai: () => opts.openai ?? fakeOpenAI().provider,
      }),
      loadAssistants: async () => indexAssistants(opts.config ?? assistants()),
    };
    return { deps, provider };
  };

  // One student, so every offering below shares the student's class doc.
  const student = () => {
    const uid = `fl-uid-${n++}`;
    const classRef = db.doc(`sources/s/chats/${uid}/classes/class-a`);
    let at = BASE;
    const offering = (offeringId: string) => {
      const conversation = learnerConversation({ source: "s", uid, offeringId });
      const parentRef = db.doc(conversation.parentPath);
      const messagesCol = parentRef.collection("messages");
      const owner = {
        platform_id: "https://portal.concord.org", platform_user_id: "1234", context_id: "class-a",
        resource_link_id: offeringId,
      };
      const docFor = (kind: "user" | "log", activityId: number, pageId: number, text = "Why does wind matter?") => {
        at += 1;
        return {
          ...owner, kind, createdAt: ts(at), activityId, pageId, pageVisitId: `pv-${pageId}`, activityUrl: SEQUENCE_URL,
          ...(kind === "user" ? { text } : { action: "SimulationStarted" }),
        };
      };
      const send = async (id: string, activityId = 14384, pageId = 164319, kind: "user" | "log" = "user") => {
        await messagesCol.doc(id).set(docFor(kind, activityId, pageId));
        return messagesCol.doc(id).get();
      };
      return { conversation, parentRef, messagesCol, owner, docFor, send };
    };
    return { uid, classRef, offering };
  };

  const chats = () => stub.requests.filter(r => r.route === "chat");
  const bodyOf = (r: { body: string }) => JSON.parse(r.body);
  const replies = async (messagesCol: admin.firestore.CollectionReference) =>
    (await messagesCol.where("kind", "==", "assistant").orderBy("createdAt").get()).docs;

  it("answers a typed message on a sequence page with one prepare and one chat", async () => {
    const { classRef, offering } = student();
    const o = offering("101");
    const { deps } = depsFor();

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    expect(stub.requests.map(r => r.route)).toEqual(["prepare", "catalog", "chat"]);
    const body = bodyOf(chats()[0]);
    expect(body.prompt).toBe("Why does wind matter?");
    expect(validateContext(body.context)).toEqual({ ok: true, errors: [] });
    expect(body.context.activity_context).toMatchObject({
      task_id: "page:164319", page_visit_id: "pv-164319", sequence_id: "855", activity_id: "14384",
      source: { system: "concord.activity-player", lesson_id: "https://authoring.concord.org/api/v1/activities/14384.json" },
    });
    const learnerId = (await classRef.get()).get("learnerId");
    expect(learnerId).toMatch(/^ap-/);
    expect(stub.requests.every(r => r.headers["x-user-id"] === learnerId)).toBe(true);
    expect(chats()[0].headers["idempotency-key"]).toEqual(expect.any(String));

    const docs = await replies(o.messagesCol);
    expect(docs).toHaveLength(1);
    expect(docs[0].data()).toMatchObject({ needsReservation: true, sourceMessageId: "u1", activityId: 14384, pageId: 164319 });
    expect(docs[0].get("userText")).toMatch(/^I can help you find it\./);
    const record = (await o.parentRef.collection("server").doc(`reply-${docs[0].id}`).get()).data();
    expect(record).toMatchObject({ requestId: expect.stringMatching(/^req_/), pageVisitId: "pv-164319" });
    expect((await o.parentRef.collection("server").doc("request").get()).exists).toBe(false);
    const parent = (await o.parentRef.get()).data() as any;
    expect(parent.delivery).toBeUndefined();
    expect(parent.status).toBe("idle");
  });

  it("never calls ForeverLearning for an anonymous run or another provider's activity", async () => {
    const openai = fakeOpenAI();
    const { deps, provider } = depsFor({ openai: openai.provider });
    const anonymous = legacyConversation({ source: "s", key: "anon-run-0123456789", activityId: "14384", pageId: "164319" },
      { run_key: "anon-run-0123456789" });
    const anonymousMessages = db.doc(anonymous.parentPath).collection("messages");
    await anonymousMessages.doc("a1").set({ kind: "user", text: "hi", createdAt: ts(BASE), run_key: "anon-run-0123456789" });
    await handleMessageCreate(await anonymousMessages.doc("a1").get(), anonymous, deps);

    const { offering } = student();
    const o = offering("102");
    await handleMessageCreate(await o.send("u1", 999, 1), o.conversation, deps);

    expect(openai.turns).toHaveLength(2);
    expect(stub.requests).toHaveLength(0);

    const direct = await o.send("u2", 999, 1);
    await expect(provider.processTurn({
      ...openai.turns[1], unit: { kind: "user", docs: [direct as admin.firestore.QueryDocumentSnapshot] },
      assistant: entry("plain", "openai"),
    })).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(stub.requests).toHaveLength(0);
  });

  it("prepares one class session for two offerings that start at once", async () => {
    const { classRef, offering } = student();
    const a = offering("103");
    const b = offering("104");
    const { deps } = depsFor();
    const [ua, ub] = [await a.send("u1"), await b.send("u1")];

    await Promise.all([handleMessageCreate(ua, a.conversation, deps), handleMessageCreate(ub, b.conversation, deps)]);

    const prepareKeys = new Set(stub.requests.filter(r => r.route === "prepare").map(r => r.headers["idempotency-key"]));
    expect(prepareKeys.size).toBe(1);
    expect(chats()).toHaveLength(2);
    const sessions = new Set(chats().map(r => bodyOf(r).session_id));
    expect(sessions.size).toBe(1);
    expect((await classRef.get()).get("providerState.foreverlearning.sessionId")).toBe([...sessions][0]);
    expect(await replies(a.messagesCol)).toHaveLength(1);
    expect(await replies(b.messagesCol)).toHaveLength(1);
  });

  it("sends no logs and reports an empty, unobserved interval", async () => {
    const { offering } = student();
    const o = offering("105");
    const { deps } = depsFor();
    await o.send("l1", 14384, 164319, "log");
    await o.send("l2", 14384, 164319, "log");
    await o.send("l3", 14384, 164319, "log");
    const u1 = await o.send("u1");

    await handleMessageCreate(u1, o.conversation, deps);

    expect(stub.requests.map(r => r.route)).toEqual(["prepare", "catalog", "chat"]);
    expect(bodyOf(chats()[0]).context.envelope.trace.turn).toBe(1);
    expect(bodyOf(chats()[0]).context.between_turn_activity).toMatchObject({
      events: [], from_revision: "0", to_revision: "0",
      completeness: { collection_active: true, coalesced: 0, dropped: 0, unknown_periods: true },
    });
    expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe("u1");
  });

  it("serializes the class session's calls across offerings", async () => {
    const { offering } = student();
    const a = offering("106");
    const b = offering("107");
    const { deps } = depsFor();
    await handleMessageCreate(await a.send("u0"), a.conversation, deps);
    stub.requests.length = 0;
    stub.setDefault("chat", { sse: "replays/hosted-new-http-1.sse", delayMs: 300 });
    const batch = db.batch();
    batch.set(a.messagesCol.doc("u1"), a.docFor("user", 14384, 164319));
    batch.set(b.messagesCol.doc("u1"), b.docFor("user", 14384, 164319));
    await batch.commit();

    await Promise.all([
      handleMessageCreate(await a.messagesCol.doc("u1").get(), a.conversation, deps),
      handleMessageCreate(await b.messagesCol.doc("u1").get(), b.conversation, deps),
    ]);

    expect(await replies(a.messagesCol)).toHaveLength(2);
    expect(await replies(b.messagesCol)).toHaveLength(1);
    const spans = stub.requests.map(r => [r.start, r.end as number]).sort((x, y) => x[0] - y[0]);
    for (let i = 1; i < spans.length; i++) {
      expect(spans[i][0]).toBeGreaterThanOrEqual(spans[i - 1][1]);
    }
  });

  it("ends SESSION_BUSY with no chat when the lease outlasts the turn's deadline", async () => {
    const { classRef, offering } = student();
    const o = offering("108");
    const { deps } = depsFor({ newBudget: () => ({ deadline: Date.now() + 1_000 }) });
    await handleMessageCreate(await o.send("u0"), o.conversation, deps);
    stub.requests.length = 0;
    await classRef.update("providerState.foreverlearning.lease", { holder: "other", expiresAt: Date.now() + 120_000 });

    await expect(handleMessageCreate(await o.send("u1"), o.conversation, deps)).rejects.toThrow("busy");

    expect(chats()).toHaveLength(0);
    const parent = (await o.parentRef.get()).data() as any;
    expect(parent.errorCode).toBe("SESSION_BUSY");
    expect(parent.status).toBe("error");
    expect(parent.delivery).toBeUndefined();
    expect(parent.lastProcessedMessageId).toBe("u0");
  });

  it("sends no chat once the turn's deadline has passed, and sends the saved body on the next attempt", async () => {
    const { offering } = student();
    const o = offering("108b");
    let spent = true;
    const { deps } = depsFor({ newBudget: () => ({ deadline: spent ? Date.now() - 1 : Date.now() + 20_000 }) });
    const u1 = await o.send("u1");

    await expect(handleMessageCreate(u1, o.conversation, deps)).rejects.toThrow("no time is left");

    expect(chats()).toHaveLength(0);
    const parent = (await o.parentRef.get()).data() as any;
    expect(parent).toMatchObject({ status: "error", errorCode: "SESSION_BUSY" });
    expect(parent.delivery).toBeUndefined();
    const saved = (await o.parentRef.collection("server").doc("request").get()).data() as any;
    expect(saved.bodyJson).toEqual(expect.any(String));

    spent = false;
    await handleMessageCreate(u1, o.conversation, deps);

    expect(chats()).toHaveLength(1);
    expect(chats()[0].body).toBe(saved.bodyJson);
    expect(chats()[0].headers["idempotency-key"]).toBe(saved.key);
    expect(await replies(o.messagesCol)).toHaveLength(1);
  });

  it("closes the class session a session_ended reply ends, for its other conversations", async () => {
    const { classRef, offering } = student();
    const a = offering("108c");
    const b = offering("108d");
    const { deps } = depsFor();
    await handleMessageCreate(await b.send("u0"), b.conversation, deps);
    stub.script("chat", { sse: "replays/hosted-end-http-0.sse" });
    await handleMessageCreate(await a.send("u1"), a.conversation, deps);
    expect((await classRef.get()).get("providerState.foreverlearning.closed")).toBe(true);
    stub.requests.length = 0;

    await handleMessageCreate(await b.send("u1"), b.conversation, deps);

    expect(stub.requests).toHaveLength(0);
    expect((await b.parentRef.get()).get("delivery")).toMatchObject({ state: "closed", code: "SESSION_CLOSED" });
  });

  it("answers two queued pages in order, one chat per invocation", async () => {
    const { offering } = student();
    const o = offering("109");
    const { deps } = depsFor();
    const batch = db.batch();
    batch.set(o.messagesCol.doc("u1"), o.docFor("user", 14384, 164319));
    batch.set(o.messagesCol.doc("u2"), o.docFor("user", 14385, 164327));
    await batch.commit();

    await handleMessageCreate(await o.messagesCol.doc("u1").get(), o.conversation, deps);

    expect(chats()).toHaveLength(1);
    const wakes = (await db.collection(WAKE_COLLECTION).get()).docs
      .filter(d => d.get("conversation.offeringId") === "109");
    expect(wakes).toHaveLength(1);
    await handleWake(wakes[0], deps);

    const sent = chats();
    expect(sent).toHaveLength(2);
    expect(sent[1].start).toBeGreaterThanOrEqual(sent[0].end as number);
    expect(bodyOf(sent[0]).context.activity_context).toMatchObject({ activity_id: "14384", page_id: "164319" });
    expect(bodyOf(sent[1]).context.activity_context).toMatchObject({ activity_id: "14385", page_id: "164327" });
    const docs = await replies(o.messagesCol);
    expect(docs.map(d => [d.get("sourceMessageId"), d.get("activityId"), d.get("pageId")]))
      .toEqual([["u1", 14384, 164319], ["u2", 14385, 164327]]);
  });

  it("records an unconfirmed delivery when the chat never finishes", async () => {
    const { offering } = student();
    const o = offering("110");
    const { deps } = depsFor({ chatTimeoutMs: 200 });
    stub.script("chat", { hang: true });

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    const parent = (await o.parentRef.get()).data() as any;
    expect(parent).toMatchObject({ status: "error", delivery: { state: "unknown", code: "DELIVERY_UNCONFIRMED", messageId: "u1" } });
    expect(parent.lockedAt).toBeUndefined();
    expect((await o.messagesCol.where("kind", "==", "delivery").get()).size).toBe(1);
    expect((await o.parentRef.collection("server").doc("request").get()).exists).toBe(true);
  });

  it("closes a refused session the status check reports closed, for every conversation that used it", async () => {
    const { classRef, offering } = student();
    const a = offering("111");
    const b = offering("112");
    const c = offering("113");
    const { deps } = depsFor();
    await handleMessageCreate(await a.send("u0"), a.conversation, deps);
    await handleMessageCreate(await b.send("u0"), b.conversation, deps);
    const firstSession = (await classRef.get()).get("providerState.foreverlearning.sessionId");
    stub.requests.length = 0;
    stub.script("chat", { json: "probes/refusal-403.json", status: 403 });
    stub.script("status", { json: "probes/status-closed.json" });

    await handleMessageCreate(await a.send("u1"), a.conversation, deps);

    expect((await a.parentRef.get()).get("delivery")).toMatchObject({ state: "closed", code: "DEVELOPER_OPERATION_REFUSED" });
    expect((await classRef.get()).get("providerState.foreverlearning.closed")).toBe(true);

    stub.requests.length = 0;
    await handleMessageCreate(await b.send("u1"), b.conversation, deps);
    expect(stub.requests).toHaveLength(0);
    expect((await b.parentRef.get()).get("delivery")).toMatchObject({ state: "closed", code: "SESSION_CLOSED" });

    await handleMessageCreate(await c.send("u1"), c.conversation, deps);
    expect(stub.requests.map(r => r.route)).toEqual(["prepare", "catalog", "chat"]);
    const secondSession = (await classRef.get()).get("providerState.foreverlearning.sessionId");
    expect(secondSession).not.toBe(firstSession);
    expect((await classRef.get()).get("providerState.foreverlearning.closed")).toBeUndefined();
    expect(await replies(c.messagesCol)).toHaveLength(1);
  });

  it.each([
    ["a 403 on an active session", "blocked", "DEVELOPER_OPERATION_REFUSED", [{ json: "probes/refusal-403.json", status: 403 }]],
    ["a 429", "retryable", "DEVELOPER_CAPACITY_LIMIT", [{ json: "synthetic/refusal-429-capacity-limit.json", status: 429 }]],
  ] as Array<[string, string, string, any[]]>)("records %s as %s", async (_, state, code, answers) => {
    const { offering } = student();
    const o = offering(`114-${state}`);
    const { deps } = depsFor();
    stub.script("chat", ...answers);
    stub.script("status", { json: "probes/status-active.json" });

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    expect((await o.parentRef.get()).get("delivery")).toMatchObject({ state, code });
  });

  it("records a reply that fails ap.response.v1 as failed RESPONSE_INVALID", async () => {
    const { offering } = student();
    const o = offering("115");
    const { deps } = depsFor();
    const sse = fs.readFileSync(path.join(FIXTURES, "replays/hosted-new-http-1.sse"), "utf8");
    const broken = sse.split("\n\n").map(block => {
      if (!block.startsWith("data: {\"type\":\"content\"")) {
        return block;
      }
      const event = JSON.parse(block.slice("data: ".length));
      const packet = JSON.parse(event.text);
      delete packet.delivery;
      return `data: ${JSON.stringify({ ...event, text: JSON.stringify(packet) })}`;
    }).join("\n\n");
    stub.script("chat", { sseText: broken });

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    expect((await o.parentRef.get()).get("delivery")).toMatchObject({ state: "failed", code: "RESPONSE_INVALID" });
    expect(await replies(o.messagesCol)).toHaveLength(0);
  });

  it("starts a new investigation when the conversation moves from another provider", async () => {
    const { offering } = student();
    const o = offering("116");
    await o.parentRef.collection("server").doc("session").set({
      provider: "openai", assistantId: null,
      providerState: { foreverlearning: { investigationId: "old", turn: 7, interval: { captureEpoch: "e", acceptedRevision: 0 } } },
    });
    const { deps } = depsFor();

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    const trace = bodyOf(chats()[0]).context.envelope.trace;
    expect(trace.investigation_id).not.toBe("old");
    expect(trace.turn).toBe(1);
  });

  it("sends the same body whatever the entry's view settings", async () => {
    const bodies: any[] = [];
    for (const [i, over] of [{ view: "page", studentCanChooseView: false }, { view: "drawer", studentCanChooseView: true }].entries()) {
      const { offering } = student();
      const o = offering(`117-${i}`);
      const { deps } = depsFor({ config: assistants(over) });
      stub.requests.length = 0;
      await handleMessageCreate(await o.send("u1"), o.conversation, deps);
      const body = bodyOf(chats()[0]);
      body.session_id = "masked";
      body.context.envelope.trace.client_request_id = "masked";
      body.context.envelope.trace.investigation_id = "masked";
      body.context.between_turn_activity.capture_epoch = "masked";
      bodies.push(body);
    }
    expect(bodies[0]).toEqual(bodies[1]);
  });
});
