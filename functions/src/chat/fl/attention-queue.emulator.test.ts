// Runs under `npm run test:emulator`; self-skips without FIRESTORE_EMULATOR_HOST.
import * as admin from "firebase-admin";

import { clearActivityCache } from "../fetch-activity";
import { handleMessageCreate } from "../handle-create";
import * as attentionUpload from "./attention-upload";
import { ATTENTION_QUEUE } from "./attention-queue";
import { reservationRef } from "./reservation";
import { clearCatalogCache } from "./catalog";
import { DepsOptions, WILDFIRE_INTERACTIVE, assistants, flHarness, serveActivities } from "./emulator-harness";
import { FlStub, startFlStub } from "./stub";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(30000);

const WILDFIRE_URL = "https://wildfire.concord.org/branch/master/index.html?preset=plainsTwoZone";

describeEmu("the Attention queue [emulator]", () => {
  let db: admin.firestore.Firestore;
  let stub: FlStub;
  let restoreFetch: () => void;

  beforeAll(() => {
    if (!admin.apps.length) {
      admin.initializeApp({ projectId: "report-service-dev" });
    }
    db = admin.firestore();
  });

  // Idle uploads are stubbed: they would empty the queue these tests read.
  beforeEach(async () => {
    jest.spyOn(attentionUpload, "uploadOnce").mockResolvedValue("nothing");
    stub = await startFlStub();
    restoreFetch = serveActivities();
  });

  afterEach(async () => {
    restoreFetch();
    await stub.close();
    clearActivityCache();
    clearCatalogCache();
    jest.restoreAllMocks();
  });

  const { depsFor, student, recordOf } = flHarness(() => db, () => stub, "fl-attention-uid");
  const logsOn = { config: assistants({ uploadInteractiveLogs: true }), memoryKeySet: true };

  const queueOf = async (classRef: admin.firestore.DocumentReference) =>
    (await classRef.collection(ATTENTION_QUEUE).get()).docs;
  const wind = (speed: number) => ({
    action: "WindUpdated", interactive_id: WILDFIRE_INTERACTIVE, interactive_url: WILDFIRE_URL, data: { speed },
  });

  it("queues a session's activity_opened, then each log's signals, with the cursor's commit", async () => {
    const s = student();
    const o = s.offering("501");
    const { deps } = depsFor(logsOn);
    for (const [id, speed] of [["l1", 5], ["l2", 6], ["l3", 7]] as const) {
      await handleMessageCreate(await o.sendLog(id, wind(speed)), o.conversation, deps);
    }

    const sessionId = (await recordOf(s.classRef, o))?.sessionId as string;
    expect(sessionId).toBeDefined();
    expect((await recordOf(s.classRef, o))?.firstUploadQueued).toBe(true);
    const docs = await queueOf(s.classRef);
    expect(docs.map(d => d.get("signal.type")).sort()).toEqual(["activity_opened", "page_opened", "setting_changed"]);
    const setting = docs.find(d => d.get("signal.type") === "setting_changed")!;
    expect(setting.id).toBe(`setting:${sessionId}:${WILDFIRE_INTERACTIVE}:wind_speed`);
    expect(setting.data()).toMatchObject({
      activityId: "14384", sessionId, entryId: "wildfire-855", sources: ["l1", "l2", "l3"], signal: { eventId: "l3", fields: { setting: "wind_speed" } },
    });
    for (const d of docs) {
      expect(d.get("expireAt").toMillis() - d.get("at")).toBe(26 * 3_600_000);
      expect(d.get("at")).toBe(Date.parse(d.get("signal.occurredAt")));
    }
    const opened = docs.find(d => d.get("signal.type") === "activity_opened")!;
    expect(Math.min(...docs.filter(d => d !== opened).map(d => d.get("at")))).toBeGreaterThan(opened.get("at"));
    expect(opened.get("signal.fields")).toEqual({ activity_id: "14384", sequence_id: "855", restored_answers: 0 });
    expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe("l3");
  });

  it("queues no signal of a unit whose commit fails", async () => {
    const s = student();
    const o = s.offering("502");
    const { deps } = depsFor(logsOn);
    const commit = admin.firestore.WriteBatch.prototype.commit;
    jest.spyOn(admin.firestore.WriteBatch.prototype, "commit").mockImplementation(async function (this: any) {
      const caller = (new Error().stack ?? "").split("\n")
        .find(line => line.includes("/src/chat/") && !line.includes(".test.ts")) ?? "";
      if (caller.includes("/drain.ts")) {
        throw new Error("commit failed");
      }
      return commit.call(this);
    });

    await handleMessageCreate(await o.sendLog("l1", wind(5)), o.conversation, deps).catch(() => undefined);

    expect((await queueOf(s.classRef)).map(d => d.get("signal.type"))).toEqual(["activity_opened"]);
    expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBeUndefined();
  });

  it.each<[string, DepsOptions]>([
    ["both switches off", { config: assistants(), memoryKeySet: true }],
    ["no Memory key", { config: assistants({ uploadInteractiveLogs: true, uploadInteractiveState: true }), memoryKeySet: false }],
  ])("queues nothing with %s", async (_, opts) => {
    const s = student();
    const o = s.offering("503");
    const { deps } = depsFor(opts);
    await handleMessageCreate(await o.sendLog("l1", wind(5)), o.conversation, deps);

    expect((await recordOf(s.classRef, o))?.sessionId).toBeDefined();
    expect(await queueOf(s.classRef)).toHaveLength(0);
    expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe("l1");
  });

  it("queues activity_opened but no log signal with only saved answers on", async () => {
    const s = student();
    const o = s.offering("504");
    const { deps } = depsFor({ config: assistants({ uploadInteractiveState: true }), memoryKeySet: true });
    await handleMessageCreate(await o.sendLog("l1", wind(5)), o.conversation, deps);

    expect((await queueOf(s.classRef)).map(d => d.get("signal.type"))).toEqual(["activity_opened"]);
  });

  it("queues an open session's missing activity_opened once, before the unit's signals", async () => {
    const s = student();
    const o = s.offering("506");
    await handleMessageCreate(await o.sendLog("l1", wind(5)), o.conversation, depsFor({ memoryKeySet: true }).deps);
    expect((await recordOf(s.classRef, o))?.firstUploadQueued).toBeUndefined();

    const { deps } = depsFor(logsOn);
    await handleMessageCreate(await o.sendLog("l2", wind(6)), o.conversation, deps);
    await handleMessageCreate(await o.send("u3"), o.conversation, deps);

    expect((await recordOf(s.classRef, o))?.firstUploadQueued).toBe(true);
    const docs = await queueOf(s.classRef);
    const opened = docs.filter(d => d.get("signal.type") === "activity_opened");
    expect(opened).toHaveLength(1);
    const setting = docs.find(d => d.get("signal.type") === "setting_changed")!;
    expect(opened[0].get("at")).toBe(setting.get("at") - 1);
  });

  it("queues the signals of an event turn that fails quietly", async () => {
    const s = student();
    const o = s.offering("507");
    const { deps } = depsFor({ ...logsOn, config: assistants({ uploadInteractiveLogs: true, eventTurns: true }) });
    stub.script("chat", { json: "probes/refusal-400-context.json", status: 400 });
    await handleMessageCreate(await o.sendEventLog("e1", {
      interactive_url: WILDFIRE_URL, data: { reason: "ByItself", outcome: { durationHours: 5 } },
      createdAt: admin.firestore.Timestamp.fromMillis(Date.now()),
    }), o.conversation, deps);

    expect(stub.requests.some(r => r.route === "chat")).toBe(true);
    expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe("e1");
    const run = (await queueOf(s.classRef)).find(d => d.get("signal.type") === "sim_run");
    expect(run?.get("signal.fields")).toMatchObject({ ended_by: "burned_out", simulated_hours: 5 });
    expect(run?.get("sources")).toEqual(["e1"]);
  });

  it("queues the signals of the unit a dead drain left in flight, as it settles it", async () => {
    const s = student();
    const o = s.offering("509");
    const { deps } = depsFor({ ...logsOn, config: assistants({ uploadInteractiveLogs: true, eventTurns: true }) });
    await handleMessageCreate(await o.sendLog("l0", wind(5)), o.conversation, deps);
    const now = Date.now();
    await o.messagesCol.doc("r1").set({
      ...o.owner, kind: "receipt", createdAt: admin.firestore.Timestamp.fromMillis(now - 1), component: "message",
      stepId: "", activityId: 14384, pageId: 164319, pageVisitId: "pv-receipt", sourceMessageId: "x", status: "rendered",
    });
    await o.sendLog("l1", { ...wind(8), createdAt: admin.firestore.Timestamp.fromMillis(now) });
    await o.sendEventLog("e1", {
      interactive_url: WILDFIRE_URL, data: { reason: "ByItself", outcome: { durationHours: 5 } },
      createdAt: admin.firestore.Timestamp.fromMillis(now + 1),
    });
    await o.parentRef.set({
      status: "generating", lockedAt: admin.firestore.Timestamp.fromMillis(now - 10 * 60 * 1000),
      delivery: { id: "d-dead", messageId: "e1", state: "unknown", code: "REQUEST_PENDING" },
    }, { merge: true });
    await o.parentRef.collection("server").doc("session")
      .set({ deliveryProvider: { deliveryId: "d-dead", provider: "foreverlearning" } }, { merge: true });

    await handleMessageCreate(await o.sendLog("l2", { ...wind(9), createdAt: admin.firestore.Timestamp.fromMillis(now + 2) }),
      o.conversation, deps);

    const docs = await queueOf(s.classRef);
    expect(docs.find(d => d.get("signal.type") === "sim_run")?.get("sources")).toEqual(["e1"]);
    expect(docs.find(d => d.get("signal.type") === "setting_changed")?.get("sources")).toEqual(["l0", "l1", "l2"]);
    expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe("l2");
    expect(await reservationRef(o.parentRef).get()).toMatchObject({ exists: false });
  });

  it("queues activity_opened for the session that replaces a closed one, in the turn's preparation", async () => {
    const s = student();
    const o = s.offering("510");
    const { deps } = depsFor(logsOn);
    await handleMessageCreate(await o.send("u0"), o.conversation, deps);
    const old = (await recordOf(s.classRef, o))?.sessionId;
    stub.script("chat", { json: "probes/refusal-403.json", status: 403 });
    stub.script("status", { json: "probes/status-closed.json" });

    const turn = await o.sendInteractive("i1");
    await handleMessageCreate(turn, o.conversation, deps);

    const fresh = (await recordOf(s.classRef, o))?.sessionId as string;
    expect(fresh).not.toBe(old);
    const opened = (await queueOf(s.classRef))
      .filter(d => d.get("signal.type") === "activity_opened" && d.get("sessionId") === fresh);
    expect(opened).toHaveLength(1);
    expect(opened[0].get("at")).toBe(turn.get("createdAt").toMillis() - 1);
    expect((await recordOf(s.classRef, o))?.firstUploadQueued).toBe(true);
  });

  it("leaves activity_opened to the unit's commit when building it for the preparation fails", async () => {
    const s = student();
    const o = s.offering("512");
    let reads = 0;
    const { deps } = depsFor({
      ...logsOn,
      loadStagingMap: async () => {
        if (reads++ === 0) {
          throw new Error("staging map unreadable");
        }
        return undefined;
      },
    });

    const turn = await o.send("u1");
    await handleMessageCreate(turn, o.conversation, deps);

    expect(await o.messagesCol.where("kind", "==", "assistant").get()).toMatchObject({ size: 1 });
    expect((await recordOf(s.classRef, o))?.firstUploadQueued).toBe(true);
    const opened = (await queueOf(s.classRef)).filter(d => d.get("signal.type") === "activity_opened");
    expect(opened).toHaveLength(1);
    expect(opened[0].get("at")).toBe(turn.get("createdAt").toMillis() - 1);
  });

  it("keeps a typed turn's reply when building its signals fails", async () => {
    const s = student();
    const o = s.offering("511");
    const { deps } = depsFor({
      ...logsOn,
      loadStagingMap: async () => {
        if (stub.requests.some(r => r.route === "chat")) {
          throw new Error("staging map unreadable");
        }
        return undefined;
      },
    });

    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    expect(stub.requests.some(r => r.route === "chat")).toBe(true);
    expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe("u1");
    expect(await o.messagesCol.where("kind", "==", "assistant").get()).toMatchObject({ size: 1 });
    expect((await queueOf(s.classRef)).map(d => d.get("signal.type"))).toEqual(["activity_opened"]);
  });

  const fl = (...parts: string[]) => new admin.firestore.FieldPath("providerState", "foreverlearning", ...parts);
  it.each<[string, (recordKey: string, sessionId: string) => [admin.firestore.FieldPath, unknown]]>([
    ["closed", recordKey => [fl("activities", recordKey, "closed"), true]],
    ["close pending", (recordKey, sessionId) => [fl("closes", sessionId), { recordKey, kind: "end", operationId: "op-1", recordedAt: Date.now() }]],
  ])("queues nothing on a %s session's record", async (_label, closing) => {
    const s = student();
    const o = s.offering("508");
    const { deps } = depsFor(logsOn);
    await handleMessageCreate(await o.sendLog("l1", wind(5)), o.conversation, deps);
    const before = (await queueOf(s.classRef)).map(d => d.id);
    const recordKey = `508:14384`;
    const [field, value] = closing(recordKey, (await recordOf(s.classRef, o))?.sessionId as string);
    await s.classRef.update(field, value);
    const { provider } = depsFor(logsOn);
    const snap = await o.sendLog("l2", wind(9));
    const result = await provider.processTurn({
      conversation: o.conversation, unit: { kind: "log", docs: [snap as any] }, activityId: "14384", pageKey: "164319",
      owner: o.owner, assistant: assistants({ uploadInteractiveLogs: true }).assistants[0] as any, event: null,
      state: {}, learner: { learnerId: "ap-1", state: {} },
    } as any);

    expect(result.classWrites).toBeUndefined();
    expect((await queueOf(s.classRef)).map(d => d.id)).toEqual(before);
  });

  it("queues a typed turn's page_opened with its reply", async () => {
    const s = student();
    const o = s.offering("505");
    const { deps } = depsFor(logsOn);
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    const types = (await queueOf(s.classRef)).map(d => d.get("signal.type")).sort();
    expect(types).toEqual(["activity_opened", "page_opened"]);
  });
});
