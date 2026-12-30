// The ForeverLearning provider against a stub ForeverLearning. Runs under `npm run test:emulator`;
// self-skips without FIRESTORE_EMULATOR_HOST.
import * as fs from "fs";
import * as admin from "firebase-admin";
import * as path from "path";

import { legacyConversation } from "../conversation";
import { WAKE_COLLECTION } from "../drain";
import { clearActivityCache } from "../fetch-activity";
import { handleMessageCreate, handleWake } from "../handle-create";
import { SESSION_CATALOGS, clearCatalogCache } from "./catalog";
import { FL_CATALOG_TTL_MS, FL_REQUEST_TIMEOUT_MS } from "./constants";
import { MAX_ACTIONS_JSON } from "./declarations";
import {
  BASE, FIXTURES, WILDFIRE_INTERACTIVE, assistants, editedSse, entry, fakeOpenAI, flHarness, serveActivities, ts, wildfireMap,
} from "./emulator-harness";
import { bodyHash } from "./reservation";
import { markActivitySessionClosed, recordKeyOf } from "./session";
import { buildStagingMapDoc } from "./seed-staging-map";
import { STAGING_MAP_PATH } from "./staging-map";
import { FlStub, startFlStub } from "./stub";
import { settingChangesExample, stagingActivityJson, stagingMapFixture } from "./test-activity";
import { validateContext } from "./validate";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(30000);

describeEmu("the ForeverLearning provider [emulator]", () => {
  let db: admin.firestore.Firestore;
  let stub: FlStub;
  let restoreFetch: () => void;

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

  const { depsFor, student, chats, bodyOf, replies, recordOf } = flHarness(() => db, () => stub, "fl-uid");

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
    expect(chats()[0].requestId).toMatch(/^req_/);
    expect(record).toMatchObject({ requestId: chats()[0].requestId, pageVisitId: "pv-164319" });
    expect((await o.parentRef.collection("server").doc("request").get()).exists).toBe(false);
    const parent = (await o.parentRef.get()).data() as any;
    expect(parent.delivery).toBeUndefined();
    expect(parent.status).toBe("idle");
  });

  describe("a call that gets no answer", () => {
    const routes = () => stub.requests.map(r => r.route);
    beforeEach(() => {
      jest.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    it("reads the catalog a second time after a timeout of the production length and answers the turn", async () => {
      const o = student().offering("130");
      const { deps } = depsFor({ requestTimeoutMs: FL_REQUEST_TIMEOUT_MS });
      stub.script("catalog", { hang: true });

      await handleMessageCreate(await o.send("u1"), o.conversation, deps);

      expect(routes()).toEqual(["prepare", "catalog", "catalog", "chat"]);
      expect(await replies(o.messagesCol)).toHaveLength(1);
    });

    it("prepares a second time under the same key after a timeout and answers the turn", async () => {
      const o = student().offering("131");
      const { deps } = depsFor({ requestTimeoutMs: 500 });
      stub.script("prepare", { hang: true });

      await handleMessageCreate(await o.send("u1"), o.conversation, deps);

      const prepares = stub.requests.filter(r => r.route === "prepare");
      expect(prepares).toHaveLength(2);
      expect(prepares[1].headers["idempotency-key"]).toBe(prepares[0].headers["idempotency-key"]);
      expect(await replies(o.messagesCol)).toHaveLength(1);
    });

    it("fails the turn as today when the second try times out too", async () => {
      const o = student().offering("132");
      const { deps } = depsFor({ requestTimeoutMs: 500 });
      stub.script("catalog", { hang: true }, { hang: true });

      await expect(handleMessageCreate(await o.send("u1"), o.conversation, deps)).rejects.toMatchObject({
        code: "PROVIDER_ERROR", message: expect.stringMatching(/\/catalog failed: AbortError$/),
      });

      expect(routes()).toEqual(["prepare", "catalog", "catalog"]);
      expect(await replies(o.messagesCol)).toHaveLength(0);
    });

    it("reads an open session's catalog a second time only when that ends inside the class lease", async () => {
      const s = student();
      const o = s.offering("134");
      await handleMessageCreate(await o.send("u1"), o.conversation, depsFor().deps);
      const sessionId = (await recordOf(s.classRef, o))?.sessionId as string;
      clearCatalogCache();
      await s.classRef.collection(SESSION_CATALOGS).doc(sessionId).delete();
      stub.requests.length = 0;
      stub.script("catalog", { hang: true });
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

      await expect(handleMessageCreate(await o.send("u2"), o.conversation, depsFor({ requestTimeoutMs: 6_000 }).deps))
        .rejects.toMatchObject({ code: "PROVIDER_ERROR" });

      expect(routes()).toEqual(["catalog"]);
      warn.mockRestore();
    });
  });

  it("reads a session's kept catalog on an instance with none cached, with no catalog call", async () => {
    const { classRef, offering } = student();
    const o = offering("133");
    const { deps } = depsFor();
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const sessionId = (await recordOf(classRef, o))?.sessionId as string;
    const kept = (await classRef.collection(SESSION_CATALOGS).doc(sessionId).get()).data();
    expect(JSON.parse(kept?.catalog).registry.activities).toEqual(expect.any(Array));
    expect(kept?.expireAt.toMillis()).toBeGreaterThan(Date.now() + FL_CATALOG_TTL_MS - 60_000);
    clearCatalogCache();
    stub.requests.length = 0;

    await handleMessageCreate(await o.send("u2"), o.conversation, deps);

    expect(stub.requests.map(r => r.route)).toEqual(["chat"]);
    expect(await replies(o.messagesCol)).toHaveLength(2);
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

  it("prepares a session for each of two offerings of one activity that start at once", async () => {
    const { classRef, offering } = student();
    const a = offering("103");
    const b = offering("104");
    const { deps } = depsFor();
    const [ua, ub] = [await a.send("u1"), await b.send("u1")];

    await Promise.all([handleMessageCreate(ua, a.conversation, deps), handleMessageCreate(ub, b.conversation, deps)]);

    const prepareKeys = new Set(stub.requests.filter(r => r.route === "prepare").map(r => r.headers["idempotency-key"]));
    expect(prepareKeys.size).toBe(2);
    expect(chats().map(r => bodyOf(r).session_id).sort())
      .toEqual([(await recordOf(classRef, a))?.sessionId, (await recordOf(classRef, b))?.sessionId].sort());
    expect(new Set(chats().map(r => bodyOf(r).session_id)).size).toBe(2);
    expect(await replies(a.messagesCol)).toHaveLength(1);
    expect(await replies(b.messagesCol)).toHaveLength(1);
  });

  it("sends the logs buffered since the last turn as events, and none once they are accepted", async () => {
    const { offering } = student();
    const o = offering("105");
    const { deps } = depsFor();
    for (const id of ["l1", "l2", "l3"]) {
      await handleMessageCreate(await o.send(id, 14384, 164319, "log"), o.conversation, deps);
    }

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    expect(stub.requests.map(r => r.route)).toEqual(["prepare", "catalog", "chat"]);
    const first = bodyOf(chats()[0]).context.between_turn_activity;
    expect(first).toMatchObject({
      from_revision: "0", to_revision: "3",
      completeness: { collection_active: true, coalesced: 0, dropped: 0, unknown_periods: true },
    });
    expect(first.events.map((e: any) => [e.event_id, e.observation_cursor])).toEqual([["l1", "1"], ["l2", "2"], ["l3", "3"]]);

    await handleMessageCreate(await o.send("u2"), o.conversation, deps);

    const second = bodyOf(chats()[1]).context.between_turn_activity;
    expect(second).toMatchObject({ capture_epoch: first.capture_epoch, from_revision: "3", to_revision: "3", events: [] });
    expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe("u2");
  });

  it("folds buffered events until the context fits its byte limit", async () => {
    const o = student().offering("108f");
    const { deps } = depsFor();
    const wide = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, "€".repeat(64)]));
    for (let i = 1; i <= 12; i++) {
      await o.messagesCol.doc(`l${i}`).set({ ...o.docFor("log", 14384, 164319), data: wide });
      await handleMessageCreate(await o.messagesCol.doc(`l${i}`).get(), o.conversation, deps);
    }

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    const between = bodyOf(chats()[0]).context.between_turn_activity;
    expect(between.events.length).toBeLessThan(12);
    expect(between).toMatchObject({ to_revision: "12", completeness: { coalesced: 12 - between.events.length } });
    expect(await replies(o.messagesCol)).toHaveLength(1);
  });

  it("sends a setting_change log on the next turn as the contract's event, after eleven other logs and one more", async () => {
    const o = student().offering("108o");
    const { deps } = depsFor();
    const example = settingChangesExample("set-wind-speed");
    const { name, details, directive_id, command_id, authorization_ref, outcome } =
      example.result_in_next_context.between_turn_activity.events[0];
    await handleMessageCreate(await o.sendLog("sc1", {
      action: name, data: { directive_id, command_id, authorization_ref, outcome, details },
    }), o.conversation, deps);
    for (let i = 1; i <= 12; i++) {
      await handleMessageCreate(await o.sendLog(`l${i}`, { action: "ButtonClicked" }), o.conversation, deps);
    }

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    const context = bodyOf(chats()[0]).context;
    const between = context.between_turn_activity;
    expect(between).toMatchObject({ to_revision: "13", completeness: { coalesced: 1 } });
    expect(between.events).toHaveLength(12);
    expect(between.events[0]).toMatchObject({
      event_id: "sc1", name: "setting_change", actor: "system", initiated_by: "tutor", details,
      directive_id, command_id, authorization_ref, outcome,
    });
    expect(validateContext(context)).toEqual({ ok: true, errors: [] });
  });

  it("starts a new capture epoch for a log in another activity", async () => {
    const o = student().offering("107");
    const { deps } = depsFor();
    await handleMessageCreate(await o.send("l1", 14384, 164319, "log"), o.conversation, deps);
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    await handleMessageCreate(await o.send("l2", 14385, 164327, "log"), o.conversation, deps);

    await handleMessageCreate(await o.send("u2", 14385, 164327), o.conversation, deps);

    const [a, b] = chats().map(r => bodyOf(r).context.between_turn_activity);
    expect(b.capture_epoch).not.toBe(a.capture_epoch);
    expect(b).toMatchObject({ from_revision: "0", to_revision: "1" });
    expect(b.events.map((e: any) => e.event_id)).toEqual(["l2"]);
  });

  it("serializes the class's ForeverLearning calls across offerings", async () => {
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
    expect(stub.requests.map(r => r.route).sort()).toEqual(["catalog", "chat", "chat", "prepare"]);
    const spans = stub.requests.map(r => [r.start, r.end as number]).sort((x, y) => x[0] - y[0]);
    for (let i = 1; i < spans.length; i++) {
      expect(spans[i][0]).toBeGreaterThanOrEqual(spans[i - 1][1]);
    }
  });

  it("records a retryable SESSION_BUSY delivery, with no chat, when the lease outlasts the turn's deadline", async () => {
    const { classRef, offering } = student();
    const o = offering("108");
    const { deps } = depsFor({ newBudget: () => ({ deadline: Date.now() + 1_000 }) });
    await handleMessageCreate(await o.send("u0"), o.conversation, deps);
    const answeredKey = chats()[0].headers["idempotency-key"];
    stub.requests.length = 0;
    await classRef.update("providerState.foreverlearning.lease", { holder: "other", expiresAt: Date.now() + 120_000 });

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    expect(chats()).toHaveLength(0);
    expect((await recordOf(classRef, o))?.tutorRequests).toEqual([answeredKey]);
    const parent = (await o.parentRef.get()).data() as any;
    expect(parent.delivery).toMatchObject({ state: "retryable", code: "SESSION_BUSY", messageId: "u1" });
    expect(parent.lastProcessedMessageId).toBe("u0");
    const saved = (await o.parentRef.collection("server").doc("request").get()).data() as any;
    expect(saved.bodyJson).toEqual(expect.any(String));
    expect(saved.resend).toBeUndefined();
  });

  it("takes no lease once the turn's deadline has passed, even a free one, and saves no request", async () => {
    const { classRef, offering } = student();
    const o = offering("108b");
    const { deps } = depsFor({ newBudget: () => ({ deadline: Date.now() - 1 }) });

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    expect(stub.requests).toHaveLength(0);
    expect((await o.parentRef.get()).get("delivery")).toMatchObject({ state: "retryable", code: "SESSION_BUSY" });
    expect((await o.parentRef.collection("server").doc("request").get()).exists).toBe(false);
    expect((await classRef.get()).get("providerState.foreverlearning.lease")).toBeUndefined();
  });

  it("answers past a saved request that was never sent for a message no longer queued", async () => {
    const { offering } = student();
    const o = offering("118");
    const { deps } = depsFor();
    await o.parentRef.collection("server").doc("request").set({
      version: 1, sourceIds: ["gone"], sessionId: "sess_old", key: "k-old", bodyJson: "{}", bodyHash: bodyHash("{}"),
    });

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    expect(chats()).toHaveLength(1);
    expect(chats()[0].headers["idempotency-key"]).not.toBe("k-old");
    expect(await replies(o.messagesCol)).toHaveLength(1);
    expect((await o.parentRef.get()).get("delivery")).toBeUndefined();
  });

  it("closes the activity's session a session_ended reply ends, and leaves another offering's open", async () => {
    const { classRef, offering } = student();
    const a = offering("108c");
    const b = offering("108d");
    const { deps } = depsFor();
    await handleMessageCreate(await b.send("u0"), b.conversation, deps);
    await handleMessageCreate(await a.send("u0"), a.conversation, deps);
    stub.script("chat", { sse: "replays/hosted-end-http-0.sse" });
    await handleMessageCreate(await a.send("u1"), a.conversation, deps);
    expect((await recordOf(classRef, a))?.closed).toBe(true);
    expect((await recordOf(classRef, b))?.closed).toBeUndefined();
    stub.requests.length = 0;

    await handleMessageCreate(await a.send("u2"), a.conversation, deps);
    expect(stub.requests).toHaveLength(0);
    expect((await a.parentRef.get()).get("delivery")).toMatchObject({ state: "closed", code: "SESSION_CLOSED" });

    await handleMessageCreate(await b.send("u1"), b.conversation, deps);
    expect(stub.requests.map(r => r.route)).toEqual(["chat"]);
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

  it("closes a refused session the status check reports closed, and only that activity's", async () => {
    const { classRef, offering } = student();
    const a = offering("111");
    const b = offering("112");
    const { deps } = depsFor();
    await handleMessageCreate(await a.send("u0"), a.conversation, deps);
    await handleMessageCreate(await b.send("u0"), b.conversation, deps);
    const answeredKey = chats()[0].headers["idempotency-key"];
    stub.requests.length = 0;
    stub.script("chat", { json: "probes/refusal-403.json", status: 403 });
    stub.script("status", { json: "probes/status-closed.json" });

    await handleMessageCreate(await a.send("u1"), a.conversation, deps);

    expect((await a.parentRef.get()).get("delivery")).toMatchObject({ state: "closed", code: "DEVELOPER_OPERATION_REFUSED" });
    expect((await recordOf(classRef, a))?.closed).toBe(true);
    expect((await recordOf(classRef, a))?.tutorRequests).toEqual([answeredKey]);

    stub.requests.length = 0;
    await handleMessageCreate(await b.send("u1"), b.conversation, deps);
    expect(stub.requests.map(r => r.route)).toEqual(["chat"]);
    expect((await recordOf(classRef, b))?.closed).toBeUndefined();
    expect(await replies(b.messagesCol)).toHaveLength(2);
  });

  it.each([
    ["a 403 on an active session", "blocked", "DEVELOPER_OPERATION_REFUSED", [{ json: "probes/refusal-403.json", status: 403 }],
     { json: "probes/status-active.json" }],
    ["a 403 whose status check fails", "unknown", "DEVELOPER_OPERATION_REFUSED",
     [{ json: "probes/refusal-403.json", status: 403 }], { json: "probes/status-closed.json", status: 500 }],
    ["a 403 whose status check is refused", "blocked", "DEVELOPER_OPERATION_REFUSED",
     [{ json: "probes/refusal-403.json", status: 403 }], { json: "probes/refusal-403.json", status: 403 }],
    ["a 429", "retryable", "DEVELOPER_CAPACITY_LIMIT", [{ json: "synthetic/refusal-429-capacity-limit.json", status: 429 }],
     { json: "probes/status-active.json" }],
  ] as Array<[string, string, string, any[], any]>)("records %s as %s", async (name, state, code, answers, status) => {
    const { classRef, offering } = student();
    const o = offering(`114-${name.length}`);
    const { deps } = depsFor();
    stub.script("chat", ...answers);
    stub.script("status", status);

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    expect((await o.parentRef.get()).get("delivery")).toMatchObject({ state, code });
    expect((await recordOf(classRef, o))?.closed).toBeUndefined();
  });

  it("checks a refused session's status a second time after a timeout of the production length", async () => {
    const { classRef, offering } = student();
    const o = offering("114c");
    const { deps } = depsFor({ requestTimeoutMs: FL_REQUEST_TIMEOUT_MS });
    await handleMessageCreate(await o.send("u0"), o.conversation, deps);
    stub.requests.length = 0;
    stub.script("chat", { json: "probes/refusal-403.json", status: 403 });
    stub.script("status", { hang: true }, { json: "probes/status-closed.json" });

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    expect(stub.requests.map(r => r.route)).toEqual(["chat", "status", "status"]);
    expect((await o.parentRef.get()).get("delivery")).toMatchObject({ state: "closed", code: "DEVELOPER_OPERATION_REFUSED" });
    expect((await recordOf(classRef, o))?.closed).toBe(true);
  });

  it("records a refusal as unknown when its status check cannot get the class lease", async () => {
    const { classRef, offering } = student();
    const o = offering("114b");
    let deadline = () => Date.now() + 20_000;
    const { deps } = depsFor({ newBudget: () => ({ deadline: deadline() }) });
    await handleMessageCreate(await o.send("u0"), o.conversation, deps);
    stub.requests.length = 0;
    stub.script("chat", { json: "probes/refusal-403.json", status: 403, delayMs: 1_000 });
    deadline = () => Date.now() + 1_500;

    const turn = handleMessageCreate(await o.send("u1"), o.conversation, deps);
    while (chats().length === 0) {
      await new Promise(r => setTimeout(r, 20));
    }
    await classRef.update("providerState.foreverlearning.lease", { holder: "other", expiresAt: Date.now() + 120_000 });
    await turn;

    expect(stub.requests.map(r => r.route)).toEqual(["chat"]);
    expect((await o.parentRef.get()).get("delivery")).toMatchObject({ state: "unknown", code: "DEVELOPER_OPERATION_REFUSED" });
  });

  it("still checks the session's status for a refusal that comes after the turn's deadline", async () => {
    const { classRef, offering } = student();
    const o = offering("114c");
    let deadline = () => Date.now() + 20_000;
    const { deps } = depsFor({ newBudget: () => ({ deadline: deadline() }) });
    await handleMessageCreate(await o.send("u0"), o.conversation, deps);
    stub.script("chat", { json: "probes/refusal-403.json", status: 403, delayMs: 1_000 });
    stub.script("status", { json: "probes/status-closed.json" });
    deadline = () => Date.now() + 500;

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    expect((await o.parentRef.get()).get("delivery")).toMatchObject({ state: "closed", code: "DEVELOPER_OPERATION_REFUSED" });
    expect((await recordOf(classRef, o))?.closed).toBe(true);
  });

  it("checks the session's status for a refusal that comes as a stream error event", async () => {
    const { classRef, offering } = student();
    const o = offering("119");
    const { deps } = depsFor();
    stub.script("chat", { sseText: [
      `data: ${JSON.stringify({ type: "metadata", request_id: "req_refused" })}`,
      `data: ${JSON.stringify({ type: "error", code: "DEVELOPER_OPERATION_REFUSED" })}`,
    ].join("\n\n") + "\n\n" });
    stub.script("status", { json: "probes/status-closed.json" });

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    expect(stub.requests.map(r => r.route)).toEqual(["prepare", "catalog", "chat", "status"]);
    expect((await o.parentRef.get()).get("delivery"))
      .toMatchObject({ state: "closed", code: "DEVELOPER_OPERATION_REFUSED", requestId: "req_refused" });
    expect((await recordOf(classRef, o))?.closed).toBe(true);
  });

  it.each(["DEVELOPER_INVALID_REQUEST", "REQUEST_FAILED"])("keeps counting a request whose stream began before a %s error", async code => {
    const { classRef, offering } = student();
    const o = offering(`124-${code}`);
    const { deps } = depsFor();
    stub.script("chat", { sseText: [
      `data: ${JSON.stringify({ type: "metadata", request_id: "req_started" })}`,
      `data: ${JSON.stringify({ type: "error", code })}`,
    ].join("\n\n") + "\n\n" });

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    expect((await o.parentRef.get()).get("delivery")).toMatchObject({ code });
    expect((await recordOf(classRef, o))?.tutorRequests).toEqual([chats()[0].headers["idempotency-key"]]);
  });

  it("steps over a turn whose context packet is invalid as CONTEXT_INVALID, with no chat", async () => {
    const { offering } = student();
    const o = offering("116");
    const { deps } = depsFor();
    await o.messagesCol.doc("u1").set({ ...o.docFor("user", 14384, 164319), pageVisitId: "p".repeat(129) });

    await handleMessageCreate(await o.messagesCol.doc("u1").get(), o.conversation, deps);

    expect(chats()).toHaveLength(0);
    expect((await o.parentRef.get()).data()).toMatchObject({ status: "error", errorCode: "CONTEXT_INVALID" });
    expect((await o.parentRef.get()).get("delivery")).toBeUndefined();
  });

  it("steps over a turn on a page the catalog does not list as CATALOG_MISMATCH, with no chat", async () => {
    const { offering } = student();
    const o = offering("117");
    const { deps } = depsFor();

    await handleMessageCreate(await o.send("u1", 14384, 164325), o.conversation, deps);

    expect(stub.requests.map(r => r.route)).toEqual(["prepare", "catalog"]);
    expect((await o.parentRef.get()).data()).toMatchObject({ status: "error", errorCode: "CATALOG_MISMATCH" });
    expect((await o.parentRef.get()).get("delivery")).toBeUndefined();
  });

  describe("on a staging page", () => {
    const STAGING_LESSON = "https://authoring.lara.staging.concord.org/api/v1/activities/1533.json";
    const config = assistants();
    config.resources.push({ key: "authoring.lara.staging.concord.org/activities/1533", assistantId: "wildfire-855" });

    beforeEach(() => {
      restoreFetch();
      restoreFetch = serveActivities({ [STAGING_LESSON]: stagingActivityJson(stagingMapFixture(), 14384) });
    });

    afterEach(async () => {
      await db.doc(STAGING_MAP_PATH).delete();
    });

    // Activity 1533's page 3146 is the staging copy of 14384's page 164319, in staging sequence 767.
    const sendStaging = async (o: ReturnType<ReturnType<typeof student>["offering"]>) => {
      await o.messagesCol.doc("u1").set({
        ...o.docFor("user", 1533, 3146), activityUrl: "https://authoring.lara.staging.concord.org/sequences/767",
      });
      return o.messagesCol.doc("u1").get();
    };

    it("sends the catalog's IDs with the map seeded, and keeps the staging IDs on the reply", async () => {
      await db.doc(STAGING_MAP_PATH).set(buildStagingMapDoc(stagingMapFixture()));
      const o = student().offering("130");
      const { deps } = depsFor({ config });

      await handleMessageCreate(await sendStaging(o), o.conversation, deps);

      expect(chats()).toHaveLength(1);
      const context = bodyOf(chats()[0]).context;
      expect(validateContext(context)).toEqual({ ok: true, errors: [] });
      expect(context.activity_context).toMatchObject({
        source: { system: "concord.activity-player", lesson_id: "https://authoring.concord.org/api/v1/activities/14384.json" },
        sequence_id: "855", activity_id: "14384", page_id: "164319", task_id: "page:164319",
        content_sha256: "86887a4137f9a80146abed51834ce8b90f7bceea38aa490364e65134da51a63f", page_visit_id: "pv-3146",
      });
      const docs = await replies(o.messagesCol);
      expect(docs).toHaveLength(1);
      expect(docs[0].data()).toMatchObject({ sourceMessageId: "u1", activityId: 1533, pageId: 3146 });
    });

    it("steps over the staging page as CATALOG_MISMATCH with no map, with no chat", async () => {
      const o = student().offering("131");
      const { deps } = depsFor({ config });

      await handleMessageCreate(await sendStaging(o), o.conversation, deps);

      expect(chats()).toHaveLength(0);
      expect((await o.parentRef.get()).data()).toMatchObject({ status: "error", errorCode: "CATALOG_MISMATCH" });
    });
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

  describe("interactive turns", () => {
    const BASIS = { state_epoch: "epoch-1", state_cursor: "4" };
    const focus = (id: string, targetId: string) => ({
      directive_id: id, tier: "observe", basis: BASIS, evidence_refs: ["page 164319"], op: "focus",
      target: { interactive_id: WILDFIRE_INTERACTIVE, target_id: targetId }, label: `Look at ${targetId}`,
    });
    const tour = {
      directive_id: "tour-wind", tier: "observe", basis: BASIS, evidence_refs: ["page 164319"], op: "tour",
      steps: [
        { step_id: "s-terrain", target: { interactive_id: WILDFIRE_INTERACTIVE, target_id: "terrain-button" },
          caption: "Open Terrain Setup.", advance: "learner_next" },
        { step_id: "s-wind", target: { interactive_id: WILDFIRE_INTERACTIVE, target_id: "terrain-wind" },
          caption: "Set the wind here.", advance: "learner_next" },
      ],
    };
    const replyWith = (change: (packet: any) => void) =>
      ({ sseText: editedSse("replays/hosted-new-http-1.sse", change) });

    it("sends the interactive's context and trigger, and writes its advertised directives in order", async () => {
      const o = student().offering("201");
      const { deps } = depsFor();
      stub.script("chat", replyWith(p => {
        p.directives = [focus("focus-spark", "spark-button"), focus("focus-wind", "terrain-wind"), tour];
      }));

      await handleMessageCreate(await o.sendInteractive("i1"), o.conversation, deps);

      const body = bodyOf(chats()[0]);
      expect(validateContext(body.context)).toEqual({ ok: true, errors: [] });
      expect(body.prompt).toBe("Where is the wind control?");
      expect(body.context.trigger).toEqual({
        kind: "learner_text", origin: "interactive", target: { interactive_id: WILDFIRE_INTERACTIVE, target_id: "terrain-wind" },
      });
      expect(body.context.interactive_context).toMatchObject({
        interactive_id: WILDFIRE_INTERACTIVE, basis: BASIS,
        capabilities: { target_ids: ["terrain-button", "terrain-wind"], operations: ["highlight", "focus", "tour"] },
        snapshot: { windSpeed: 12 },
      });
      expect(body.context.feedback_context).toEqual([
        { source: "interactive", text: "Try a higher wind", run_id: null, rule_id: null },
      ]);
      const [reply] = await replies(o.messagesCol);
      expect(reply.data()).toMatchObject({
        sourceMessageId: "i1",
        highlights: [{
          label: "Look at terrain-wind", op: "focus", interactiveId: WILDFIRE_INTERACTIVE, targetId: "terrain-wind",
          directiveId: "focus-wind", basis: { stateEpoch: "epoch-1", stateCursor: "4" }, order: 1,
        }],
        tours: [{
          tourId: "tour-wind", basis: { stateEpoch: "epoch-1", stateCursor: "4" }, order: 2,
          steps: [
            { interactiveId: WILDFIRE_INTERACTIVE, targetId: "terrain-button", text: "Open Terrain Setup.", advance: "button",
              receiptStepId: "s-terrain" },
            { interactiveId: WILDFIRE_INTERACTIVE, targetId: "terrain-wind", text: "Set the wind here.", advance: "button",
              receiptStepId: "s-wind" },
          ],
        }],
      });
    });

    it("sends every declared guidance id, and warns of one left out, on a session whose catalog accepts target_ids", async () => {
      const catalog = JSON.parse(fs.readFileSync(path.join(FIXTURES, "probes/catalog.json"), "utf8"));
      stub.script("catalog", { body: { ...catalog, accepts: ["target_ids"] } });
      const o = student().offering("205");
      const { deps } = depsFor();
      const warn = jest.spyOn(console, "warn");

      await handleMessageCreate(await o.sendInteractive("i1", {
        interactive: {
          interactiveId: WILDFIRE_INTERACTIVE, basis: { stateEpoch: "epoch-1", stateCursor: "4" },
          targets: [{ id: "terrain-wind" }, { id: "not-in-catalog" }, { id: "" }],
          contextJson: JSON.stringify({ windSpeed: 12 }),
        },
      }), o.conversation, deps);

      const body = bodyOf(chats()[0]);
      expect(validateContext(body.context)).toEqual({ ok: true, errors: [] });
      expect(body.context.interactive_context.capabilities.target_ids).toEqual(["terrain-wind", "not-in-catalog"]);
      expect(warn.mock.calls.some(c => String(c[0]).includes(`left out of ${WILDFIRE_INTERACTIVE}'s context`))).toBe(true);
      warn.mockRestore();
    });

    it("leaves out the last declarations, with a warning, when the context would be over its size with every event folded", async () => {
      const catalog = JSON.parse(fs.readFileSync(path.join(FIXTURES, "probes/catalog.json"), "utf8"));
      stub.script("catalog", { body: { ...catalog, accepts: ["settings", "actions", "target_ids"] } });
      const o = student().offering("208");
      const { deps } = depsFor();
      const warn = jest.spyOn(console, "warn");
      const names = Array.from({ length: 8 }, (_, i) => `pick-${i}`);
      const actionsJson = JSON.stringify(names.map(name => ({
        name, label: name, kind: "command", parameters: { type: "object", properties: { value: {
          type: "string", enum: Array.from({ length: 16 }, (_, v) => `${v}`.padEnd(64, "\u20AC")),
        } } },
      })));
      expect(actionsJson.length).toBeLessThanOrEqual(MAX_ACTIONS_JSON);

      await handleMessageCreate(await o.sendInteractive("i1", { interactive: { ...wildfireMap(), actionsJson } }),
        o.conversation, deps);

      const capabilities = bodyOf(chats()[0]).context.interactive_context.capabilities;
      expect(validateContext(bodyOf(chats()[0]).context)).toEqual({ ok: true, errors: [] });
      const kept = capabilities.actions.map((a: any) => a.target_id);
      expect(kept.length).toBeGreaterThan(0);
      expect(kept.length).toBeLessThan(names.length);
      expect(kept).toEqual(names.slice(0, kept.length));
      expect(capabilities.operations).toContain("do");
      const dropped = names.slice(kept.length).reverse().map(n => JSON.stringify(n)).join(", ");
      expect(warn.mock.calls.some(c => String(c[0]).endsWith(`to fit its size: ${dropped}`))).toBe(true);
      warn.mockRestore();
    });

    describe("a set reply", () => {
      const CATALOG = JSON.parse(fs.readFileSync(path.join(FIXTURES, "probes/catalog.json"), "utf8"));
      const declaringMap = () => ({
        ...wildfireMap(),
        contextJson: JSON.stringify({ "wind-speed": 0 }),
        actionsJson: JSON.stringify([{
          name: "wind-speed", label: "Wind speed", kind: "setting",
          parameters: { type: "object", properties: { value: { type: "integer", minimum: 0, maximum: 30 } } },
        }]),
      });
      const setReply = () => ({
        sseText: editedSse("synthetic/set-reply.sse", p => {
          p.directives[0].target.interactive_id = WILDFIRE_INTERACTIVE;
          p.directives[0].basis = BASIS;
        }),
      });

      it("to a turn that declared the setting writes one change request", async () => {
        stub.script("catalog", { body: { ...CATALOG, accepts: ["settings", "actions", "target_ids"] } });
        stub.script("chat", setReply());
        const o = student().offering("206");
        const { deps } = depsFor();

        await handleMessageCreate(await o.sendInteractive("i1", { interactive: declaringMap() }), o.conversation, deps);

        const capabilities = bodyOf(chats()[0]).context.interactive_context.capabilities;
        expect(capabilities.operations).toContain("set");
        expect(capabilities.settings).toEqual([
          { target_id: "wind-speed", label: "Wind speed", kind: "number", min: 0, max: 30, step: 1 },
        ]);
        const [reply] = await replies(o.messagesCol);
        expect(reply.get("changeRequests")).toEqual([{
          directiveId: "set-wind-speed-1", op: "set", interactiveId: WILDFIRE_INTERACTIVE, targetId: "wind-speed", value: 10,
          label: expect.stringMatching(/^Set the \*\*wind speed\*\* to 10/), basis: { stateEpoch: "epoch-1", stateCursor: "4" },
          order: 0,
        }]);
        expect(reply.get("highlights")).toBeUndefined();
      });

      it("on a session whose catalog has no accepts writes no change request and logs op_not_advertised", async () => {
        stub.script("chat", setReply());
        const o = student().offering("207");
        const { deps } = depsFor();
        const warn = jest.spyOn(console, "warn");

        await handleMessageCreate(await o.sendInteractive("i1", { interactive: declaringMap() }), o.conversation, deps);

        expect(bodyOf(chats()[0]).context.interactive_context.capabilities.settings).toBeUndefined();
        const [reply] = await replies(o.messagesCol);
        expect(reply.get("changeRequests")).toBeUndefined();
        expect(warn.mock.calls.some(c => String(c[0]).includes("dropped directive set-wind-speed-1 (op_not_advertised)")))
          .toBe(true);
        warn.mockRestore();
      });
    });

    it("drops every directive on a typed turn with no interactive context", async () => {
      const o = student().offering("202");
      const { deps } = depsFor();
      stub.script("chat", replyWith(p => {
        p.directives = [focus("focus-wind", "terrain-wind")];
      }));

      await handleMessageCreate(await o.send("u1"), o.conversation, deps);

      expect(bodyOf(chats()[0]).context.interactive_context).toBeNull();
      const [reply] = await replies(o.messagesCol);
      expect(reply.get("highlights")).toBeUndefined();
      expect(reply.get("userText")).toEqual(expect.any(String));
    });

    it.each(["interactive", "chat"])("writes a silent reply with no directives for a no_reply to replyTo %s", async replyTo => {
      const o = student().offering(`203-${replyTo}`);
      const { deps } = depsFor();
      stub.script("chat", { sseText: editedSse("replays/local-v3-no-reply.sse", p => {
        p.directives = [focus("focus-wind", "terrain-wind")];
      }) });

      await handleMessageCreate(await o.sendInteractive("i1", { replyTo }), o.conversation, deps);

      const [reply] = await replies(o.messagesCol);
      const data = reply.data();
      expect(data.userText).toBeNull();
      for (const key of ["needsReservation", "highlights", "tours", "changeRequests", "errorCode"]) {
        expect(Object.keys(data)).not.toContain(key);
      }
    });

    it("answers a refused interactive-surface turn with an error reply and no delivery", async () => {
      const o = student().offering("204");
      const { deps } = depsFor();
      stub.script("chat", { json: "synthetic/refusal-429-capacity-limit.json", status: 429 });

      await handleMessageCreate(await o.sendInteractive("i1"), o.conversation, deps);

      const [reply] = await replies(o.messagesCol);
      expect(reply.data()).toMatchObject({ userText: null, errorCode: "DEVELOPER_CAPACITY_LIMIT", sourceMessageId: "i1" });
      const parent = (await o.parentRef.get()).data() as any;
      expect(parent.delivery).toBeUndefined();
      expect(parent.status).toBe("idle");
      expect((await o.parentRef.collection("server").doc("request").get()).exists).toBe(false);
    });
  });

  it("stops counting a request refused at the door as failed", async () => {
    const { classRef, offering } = student();
    const o = offering("123");
    const { deps } = depsFor();
    stub.script("chat", { json: "probes/refusal-400-context.json", status: 400 });

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    expect((await o.parentRef.get()).get("delivery")).toMatchObject({ state: "failed", code: "DEVELOPER_INVALID_REQUEST" });
    expect((await recordOf(classRef, o))?.tutorRequests).toEqual([]);
  });

  it("sends a chat answered 409 in progress once more, the same body under the same key, after its wait", async () => {
    const o = student().offering("120");
    const { deps } = depsFor();
    stub.script("chat", { json: "synthetic/refusal-409-developer-request-in-progress.json", status: 409 });

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    const [first, again] = chats();
    expect(chats()).toHaveLength(2);
    expect(again.headers["idempotency-key"]).toBe(first.headers["idempotency-key"]);
    expect(again.body).toBe(first.body);
    expect(again.start - (first.end as number)).toBeGreaterThanOrEqual(900);
    expect(await replies(o.messagesCol)).toHaveLength(1);
    expect((await o.parentRef.get()).get("delivery")).toBeUndefined();
  });

  it("records a chat answered 409 in progress twice as unconfirmed", async () => {
    const o = student().offering("121");
    const { deps } = depsFor();
    stub.script("chat", { json: "synthetic/refusal-409-request-in-progress.json", status: 409 },
      { json: "synthetic/refusal-409-request-in-progress.json", status: 409 });

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    expect(chats()).toHaveLength(2);
    expect((await o.parentRef.get()).get("delivery")).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED" });
  });

  it("sends a typed turn in another activity on that activity's session, leaving the first one's record", async () => {
    const { classRef, offering } = student();
    const o = offering("122");
    const { deps } = depsFor();
    stub.script("end", { json: "synthetic/close-pending.json" });
    await handleMessageCreate(await o.send("u1", 14384, 164319), o.conversation, deps);
    const first = await recordOf(classRef, o, 14384);

    await handleMessageCreate(await o.send("u2", 14385, 164327), o.conversation, deps);

    expect(bodyOf(chats()[1]).session_id).toBe((await recordOf(classRef, o, 14385))?.sessionId);
    expect(bodyOf(chats()[1]).session_id).not.toBe(first?.sessionId);
    expect((await recordOf(classRef, o, 14384))?.sessionId).toBe(first?.sessionId);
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
