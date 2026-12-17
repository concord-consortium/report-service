// Runs under `npm run test:emulator`; self-skips without FIRESTORE_EMULATOR_HOST.
import * as fs from "fs";
import * as admin from "firebase-admin";
import * as path from "path";

import { clearActivityCache } from "../fetch-activity";
import { handleMessageCreate } from "../handle-create";
import * as attentionUpload from "./attention-upload";
import { answerHash, answersQuestionIdToRefId } from "./attention-answers";
import { ATTENTION_QUEUE } from "./attention-queue";
import { SESSION_CATALOGS, clearCatalogCache } from "./catalog";
import { FIXTURES, assistants, flHarness, serveActivities } from "./emulator-harness";
import { FlStub, startFlStub } from "./stub";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(30000);

// Activity 14384's page 164318 holds open response 374894 and multiple choice 374893; page 164319 holds
// open response 374902. Activity 14383's page 164310 holds 374866.
const OPEN_RESPONSE = "374894-ManagedInteractive";
const CHOICE = "374893-ManagedInteractive";
const OTHER_PAGE_QUESTION = "374902-ManagedInteractive";

describeEmu("saved answers in Attention [emulator]", () => {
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

  const { depsFor, student, recordOf } = flHarness(() => db, () => stub, "fl-answers-uid");
  const stateOn = (over: Record<string, unknown> = {}) =>
    ({ config: assistants({ uploadInteractiveState: true, ...over }), memoryKeySet: true });

  type Offering = ReturnType<ReturnType<typeof student>["offering"]>;
  let stored = 0;
  // A stored answer as the Activity Player saves it, for the offering's owner unless `over` says otherwise.
  const storeAnswer = async (o: Offering, refId: string, answer: Record<string, unknown>,
                             over: Record<string, unknown> = {}) => {
    const n = refId.split("-")[0];
    await db.collection("sources/s/answers").doc(`ans-${stored++}`).set({
      ...o.owner, question_id: `managed_interactive_${n}`, id: `ans-${stored}`, submitted: null, report_state: "{}",
      ...answer, ...over,
    });
  };
  const openResponse = (text: string) => ({ type: "open_response_answer", question_type: "open_response", answer: text });

  let answers = 0;
  // A forwarded answer doc, written now unless `createdAt` says otherwise.
  const sendAnswer = async (o: Offering, refId: string, text: string | null, pageId = 164318,
                            createdAt = admin.firestore.Timestamp.now(), id = `a${answers++}`) => {
    await o.messagesCol.doc(id).set({
      ...o.owner, kind: "answer", createdAt, activityId: 14384, pageId, pageVisitId: `pv-${pageId}`,
      activityUrl: "https://authoring.concord.org/sequences/855", refId,
      ...text === null ? { cleared: true } : { answerText: text, cleared: false },
    });
    return o.messagesCol.doc(id).get();
  };

  const queueOf = async (classRef: admin.firestore.DocumentReference) =>
    (await classRef.collection(ATTENTION_QUEUE).get()).docs;
  const answerDoc = async (classRef: admin.firestore.DocumentReference, sessionId: string, questionId: string) =>
    (await classRef.collection(ATTENTION_QUEUE).doc(`answer:${sessionId}:${questionId}`).get()).data();
  const sessionOf = async (s: ReturnType<typeof student>, o: Offering) =>
    (await recordOf(s.classRef, o))?.sessionId as string;

  it("restores the student's own answers on the activity's pages, under the read's time, in the first upload", async () => {
    const s = student();
    const o = s.offering("601");
    await storeAnswer(o, OPEN_RESPONSE, openResponse("Dry grass burns"));
    await storeAnswer(o, CHOICE, {
      type: "multiple_choice_answer", question_type: "multiple_choice", answer: { choice_ids: ["1"] },
      answer_text: "(correct) Dead grasses",
    });
    await storeAnswer(o, OTHER_PAGE_QUESTION, openResponse("not mine"), { platform_user_id: "9999" });
    await storeAnswer(o, OTHER_PAGE_QUESTION, openResponse("another offering"), { resource_link_id: "other" });
    await storeAnswer(o, OTHER_PAGE_QUESTION, openResponse("another class"), { context_id: "class-b" });
    await storeAnswer(o, OTHER_PAGE_QUESTION, openResponse("another portal"), { platform_id: "https://other.org" });
    await storeAnswer(o, "374866-ManagedInteractive", openResponse("activity 14383's page"));
    await storeAnswer(o, OTHER_PAGE_QUESTION, { type: "interactive_state", answer: "{}" });
    await storeAnswer(o, OTHER_PAGE_QUESTION, openResponse(""));
    await storeAnswer(o, "374892-ManagedInteractive", openResponse("written first"));
    await storeAnswer(o, "374892-ManagedInteractive", openResponse("written last"));
    const before = Date.now();

    await handleMessageCreate(await o.send("u1"), o.conversation, depsFor(stateOn()).deps);

    const record = await recordOf(s.classRef, o);
    expect(record?.firstUploadQueued).toBe(true);
    const restoredAt = (record?.restoredAt as unknown as admin.firestore.Timestamp).toMillis();
    expect(restoredAt).toBeGreaterThanOrEqual(before - 1000);
    expect(restoredAt).toBeLessThanOrEqual(Date.now());
    const docs = await queueOf(s.classRef);
    const opened = docs.find(d => d.get("signal.type") === "activity_opened")!;
    expect(opened.get("signal.fields.restored_answers")).toBe(3);
    const restored = docs.filter(d => d.get("signal.fields.origin") === "restored");
    expect(restored.map(d => [d.get("signal.fields.question_id"), d.get("signal.fields.answer")]).sort()).toEqual([
      ["374892-ManagedInteractive", "written last"], [CHOICE, "Dead grasses, leaves, or trees"],
      [OPEN_RESPONSE, "Dry grass burns"],
    ]);
    for (const d of restored) {
      expect(Date.parse(d.get("signal.occurredAt"))).toBe(restoredAt);
      expect(d.get("signal.actor")).toBe("system");
      expect(d.get("signal.fields.saved_before_ms")).toBeGreaterThanOrEqual(0);
      expect(d.get("signal.fields.saved_before_ms")).toBeLessThan(60_000);
    }
  });

  it("restores nothing for a question whose newest stored answer is emptied", async () => {
    const s = student();
    const o = s.offering("616");
    await storeAnswer(o, OPEN_RESPONSE, openResponse("written first"));
    await storeAnswer(o, OPEN_RESPONSE, openResponse(""));
    await storeAnswer(o, "374892-ManagedInteractive", openResponse("kept"));

    await handleMessageCreate(await o.send("u1"), o.conversation, depsFor(stateOn()).deps);

    const docs = await queueOf(s.classRef);
    expect(docs.find(d => d.get("signal.type") === "activity_opened")!.get("signal.fields.restored_answers")).toBe(1);
    const restored = docs.filter(d => d.get("signal.fields.origin") === "restored");
    expect(restored.map(d => [d.get("signal.fields.question_id"), d.get("signal.fields.answer")]))
      .toEqual([["374892-ManagedInteractive", "kept"]]);
  });

  it("queues no answer, restored or forwarded, whose question id is over 64 characters", async () => {
    const longQuestionId = `managed_interactive${"_padding".repeat(6)}_374894`;
    const longRef = answersQuestionIdToRefId(longQuestionId);
    expect(longRef.length).toBeGreaterThan(64);
    const renamed = (rel: string) => fs.readFileSync(path.join(FIXTURES, rel), "utf8")
      .split(`"${OPEN_RESPONSE}"`).join(`"${longRef}"`);
    restoreFetch();
    restoreFetch = serveActivities({
      "https://authoring.concord.org/api/v1/activities/14384.json": renamed("activity-14384.json"),
    });
    stub.setDefault("catalog", { body: JSON.parse(renamed("probes/catalog.json")) });
    const s = student();
    const o = s.offering("617");
    await storeAnswer(o, longRef, openResponse("restored"), { question_id: longQuestionId });
    await storeAnswer(o, "374892-ManagedInteractive", openResponse("kept"));
    const { deps } = depsFor(stateOn());
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    await sendAnswer(o, longRef, "forwarded");

    await handleMessageCreate(await sendAnswer(o, CHOICE, "Dead grasses"), o.conversation, deps);

    const docs = await queueOf(s.classRef);
    expect(docs.find(d => d.get("signal.type") === "activity_opened")!.get("signal.fields.restored_answers")).toBe(1);
    const answersQueued = docs.filter(d => d.get("signal.type") === "answer_saved");
    expect(answersQueued.map(d => [d.get("signal.fields.question_id"), d.get("signal.fields.origin")]).sort())
      .toEqual([["374892-ManagedInteractive", "restored"], [CHOICE, "saved"]]);
  });

  it("restores only the pages the entry's pageIds lists, and queues no forwarded answer from another page", async () => {
    const s = student();
    const o = s.offering("602");
    await storeAnswer(o, OPEN_RESPONSE, openResponse("page 164318"));
    await storeAnswer(o, OTHER_PAGE_QUESTION, openResponse("page 164319"));
    const { deps } = depsFor(stateOn({ pageIds: [164319] }));
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const sent = await sendAnswer(o, OPEN_RESPONSE, "new text");
    await handleMessageCreate(sent, o.conversation, deps);

    const answersQueued = (await queueOf(s.classRef)).filter(d => d.get("signal.type") === "answer_saved");
    expect(answersQueued.map(d => d.get("signal.fields.question_id"))).toEqual([OTHER_PAGE_QUESTION]);
    expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe(sent.id);
  });

  it("counts a save the restore read saw once, skips an older save, and replaces the waiting one with a newer", async () => {
    const s = student();
    const o = s.offering("603");
    await storeAnswer(o, OPEN_RESPONSE, openResponse("first"));
    const { deps } = depsFor(stateOn());
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const sessionId = await sessionOf(s, o);
    const restored = await answerDoc(s.classRef, sessionId, OPEN_RESPONSE);
    expect(restored?.signal.fields).toMatchObject({ origin: "restored", answer: "first" });

    await handleMessageCreate(await sendAnswer(o, OPEN_RESPONSE, "first"), o.conversation, deps);
    expect((await answerDoc(s.classRef, sessionId, OPEN_RESPONSE))?.signal).toEqual(restored?.signal);

    await handleMessageCreate(await sendAnswer(o, OPEN_RESPONSE, "older", 164318,
      admin.firestore.Timestamp.fromMillis(Date.now() - 60_000)), o.conversation, deps);
    expect((await answerDoc(s.classRef, sessionId, OPEN_RESPONSE))?.signal).toEqual(restored?.signal);

    const newer = await sendAnswer(o, OPEN_RESPONSE, "second");
    await handleMessageCreate(newer, o.conversation, deps);
    const replaced = await answerDoc(s.classRef, sessionId, OPEN_RESPONSE);
    expect(replaced?.signal).toMatchObject({
      eventId: newer.id, actor: "user", fields: { origin: "saved", answer: "second", saved_before_ms: 0 },
    });
    expect(replaced?.answerHash).toBe(answerHash({ answerText: "second", cleared: false }));
    expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe(newer.id);
  });

  it("sends a text that went back to the one uploaded, and nothing for a save of the text already uploaded", async () => {
    const s = student();
    const o = s.offering("604");
    const { deps } = depsFor(stateOn());
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const sessionId = await sessionOf(s, o);
    await s.classRef.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "activities", "604:14384",
      "uploaded"), { [OPEN_RESPONSE]: answerHash({ answerText: "A", cleared: false }) });

    await handleMessageCreate(await sendAnswer(o, OPEN_RESPONSE, "A"), o.conversation, deps);
    expect(await answerDoc(s.classRef, sessionId, OPEN_RESPONSE)).toBeUndefined();

    await handleMessageCreate(await sendAnswer(o, OPEN_RESPONSE, "B"), o.conversation, deps);
    await handleMessageCreate(await sendAnswer(o, OPEN_RESPONSE, "A"), o.conversation, deps);
    expect((await answerDoc(s.classRef, sessionId, OPEN_RESPONSE))?.signal.fields).toMatchObject({ answer: "A" });
  });

  it("keeps the later of two saves of one question drained together", async () => {
    const s = student();
    const o = s.offering("605");
    const { deps } = depsFor(stateOn());
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const sessionId = await sessionOf(s, o);
    const now = Date.now();
    await sendAnswer(o, OPEN_RESPONSE, "early", 164318, admin.firestore.Timestamp.fromMillis(now), "b1");
    const late = await sendAnswer(o, OPEN_RESPONSE, "late", 164318, admin.firestore.Timestamp.fromMillis(now + 1), "b2");

    await handleMessageCreate(late, o.conversation, deps);

    const queued = await answerDoc(s.classRef, sessionId, OPEN_RESPONSE);
    expect(queued?.signal.fields).toMatchObject({ answer: "late" });
    expect(queued?.signal.eventId).toBe("b2");
    expect(queued?.sources).toEqual([]);
    expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe("b2");
  });

  it("queues no forwarded answer for an embed that is not a question of a supported type", async () => {
    const s = student();
    const o = s.offering("612");
    const { deps } = depsFor(stateOn());
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    await sendAnswer(o, "374915-ManagedInteractive", "not an answer", 164322);
    const wrongPage = await sendAnswer(o, OPEN_RESPONSE, "on the wrong page", 164319);

    await handleMessageCreate(wrongPage, o.conversation, deps);

    const queued = (await queueOf(s.classRef)).filter(d => d.get("signal.type") === "answer_saved");
    expect(queued).toHaveLength(0);
    expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe(wrongPage.id);
  });

  it("queues the text a unit's saves end on when they change it and change it back", async () => {
    const s = student();
    const o = s.offering("613");
    const { deps } = depsFor(stateOn());
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const sessionId = await sessionOf(s, o);
    await handleMessageCreate(await sendAnswer(o, OPEN_RESPONSE, "A"), o.conversation, deps);
    const now = Date.now();
    await sendAnswer(o, OPEN_RESPONSE, "B", 164318, admin.firestore.Timestamp.fromMillis(now), "c1");
    const back = await sendAnswer(o, OPEN_RESPONSE, "A", 164318, admin.firestore.Timestamp.fromMillis(now + 1), "c2");

    await handleMessageCreate(back, o.conversation, deps);

    expect((await answerDoc(s.classRef, sessionId, OPEN_RESPONSE))?.signal).toMatchObject({
      eventId: "c2", fields: { answer: "A" },
    });
  });

  it("drops an answer unit's signals when they cannot be built, with no error on the conversation", async () => {
    const s = student();
    const o = s.offering("614");
    const { deps } = depsFor(stateOn());
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    clearCatalogCache();
    await s.classRef.collection(SESSION_CATALOGS).doc(await sessionOf(s, o)).delete();
    stub.script("catalog", { body: { error: { code: "UNAVAILABLE" } }, status: 503 });
    const sent = await sendAnswer(o, OPEN_RESPONSE, "lost");

    await handleMessageCreate(sent, o.conversation, deps);

    const parent = (await o.parentRef.get()).data();
    expect(parent?.lastProcessedMessageId).toBe(sent.id);
    expect(parent?.status).not.toBe("error");
    expect(await answerDoc(s.classRef, await sessionOf(s, o), OPEN_RESPONSE)).toBeUndefined();
  });

  it("queues a cleared answer as cleared with no answer", async () => {
    const s = student();
    const o = s.offering("606");
    await storeAnswer(o, OPEN_RESPONSE, openResponse("something"));
    const { deps } = depsFor(stateOn());
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    await handleMessageCreate(await sendAnswer(o, OPEN_RESPONSE, null), o.conversation, deps);

    expect((await answerDoc(s.classRef, await sessionOf(s, o), OPEN_RESPONSE))?.signal.fields)
      .toEqual({ question_id: OPEN_RESPONSE, origin: "cleared", saved_before_ms: 0 });
  });

  it("queues no answer with saved answers off", async () => {
    const s = student();
    const o = s.offering("607");
    await storeAnswer(o, OPEN_RESPONSE, openResponse("kept"));
    const { deps } = depsFor({ config: assistants({ uploadInteractiveLogs: true }), memoryKeySet: true });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    await handleMessageCreate(await sendAnswer(o, OPEN_RESPONSE, "new"), o.conversation, deps);

    const docs = await queueOf(s.classRef);
    expect(docs.filter(d => d.get("signal.type") === "answer_saved")).toHaveLength(0);
    expect(docs.find(d => d.get("signal.type") === "activity_opened")?.get("signal.fields.restored_answers")).toBe(0);
    expect((await recordOf(s.classRef, o))?.restoredAt).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>, boolean, boolean]>([
    ["saved answers off", { uploadInteractiveLogs: true }, true, true],
    ["its page outside pageIds", { uploadInteractiveState: true, pageIds: [164319] }, true, true],
    ["no Memory key", { uploadInteractiveState: true }, false, true],
    ["its entry taking it", { uploadInteractiveState: true }, true, false],
  ])("prepares a session for the current activity's answer doc only when its entry would take the answer: %s",
    async (_, entry, memoryKeySet, none) => {
      const s = student();
      const o = s.offering("615");
      await o.parentRef.collection("server").doc("session").set({ activityCurrent: "14384" });
      const { deps } = depsFor({ config: assistants(entry), memoryKeySet });
      await handleMessageCreate(await sendAnswer(o, OPEN_RESPONSE, "new"), o.conversation, deps);

      expect(stub.requests.filter(r => r.route === "prepare")).toHaveLength(none ? 0 : 1);
      expect((await o.parentRef.get()).get("status")).toBe("idle");
    });

  it("gives a session prepared before saved answers were on its restored answers with the next unit", async () => {
    const s = student();
    const o = s.offering("608");
    await storeAnswer(o, OPEN_RESPONSE, openResponse("before"));
    await handleMessageCreate(await o.send("u1"), o.conversation, depsFor({ memoryKeySet: true }).deps);
    expect((await recordOf(s.classRef, o))?.firstUploadQueued).toBeUndefined();

    await handleMessageCreate(await sendAnswer(o, OPEN_RESPONSE, "before"), o.conversation, depsFor(stateOn()).deps);

    const record = await recordOf(s.classRef, o);
    expect(record?.firstUploadQueued).toBe(true);
    expect(record?.restoredAt).toBeDefined();
    const queued = await answerDoc(s.classRef, record?.sessionId as string, OPEN_RESPONSE);
    expect(queued?.signal.fields).toMatchObject({ origin: "restored", answer: "before" });
  });

  it("restores the saved answers with the next unit once they are on for a session prepared with only logs on", async () => {
    const s = student();
    const o = s.offering("612");
    await storeAnswer(o, OPEN_RESPONSE, openResponse("before"));
    const logsOn = { config: assistants({ uploadInteractiveLogs: true }), memoryKeySet: true };
    await handleMessageCreate(await o.send("u1"), o.conversation, depsFor(logsOn).deps);
    const first = await recordOf(s.classRef, o);
    expect(first?.firstUploadQueued).toBe(true);
    expect(first?.restoredAt).toBeUndefined();

    await handleMessageCreate(await sendAnswer(o, OPEN_RESPONSE, "before"), o.conversation, depsFor(stateOn()).deps);

    const record = await recordOf(s.classRef, o);
    expect(record?.restoredAt).toBeDefined();
    const queued = await answerDoc(s.classRef, record?.sessionId as string, OPEN_RESPONSE);
    expect(queued?.signal.fields).toMatchObject({ origin: "restored", answer: "before" });
    const docs = await queueOf(s.classRef);
    expect(docs.filter(d => d.get("signal.type") === "activity_opened")).toHaveLength(1);
  });

  it("builds the first upload at the unit's commit when building it for the preparation fails", async () => {
    const s = student();
    const o = s.offering("610");
    await storeAnswer(o, OPEN_RESPONSE, openResponse("kept"));
    stub.script("catalog", { body: { error: { code: "UNAVAILABLE" } }, status: 503 });

    await handleMessageCreate(await o.send("u1"), o.conversation, depsFor(stateOn()).deps);

    expect(stub.requests.filter(r => r.route === "catalog")).toHaveLength(2);
    const record = await recordOf(s.classRef, o);
    expect(record?.firstUploadQueued).toBe(true);
    expect(record?.restoredAt).toBeDefined();
    expect((await answerDoc(s.classRef, record?.sessionId as string, OPEN_RESPONSE))?.signal.fields)
      .toMatchObject({ origin: "restored", answer: "kept" });
  });

  it("reads the saved answers again at a page change once the current session's stored answers grow old", async () => {
    const s = student();
    const o = s.offering("611");
    const { deps } = depsFor(stateOn());
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const sessionId = await sessionOf(s, o);
    const first = (await recordOf(s.classRef, o))?.restoredAt as unknown as admin.firestore.Timestamp;
    const recordField = (field: string) =>
      new admin.firestore.FieldPath("providerState", "foreverlearning", "activities", "611:14384", field);
    await s.classRef.update(recordField("firstUploadAt"), Date.now() - 28 * 86_400_000, recordField("lastPageId"), "164319");
    await storeAnswer(o, OPEN_RESPONSE, openResponse("written later"));
    stub.requests.length = 0;

    await handleMessageCreate(await o.sendLog("l1", { pageId: 164318, pageVisitId: "pv-164318" }), o.conversation, deps);

    const record = await recordOf(s.classRef, o);
    expect(record?.sessionId).toBe(sessionId);
    expect(stub.requests.map(r => r.route)).not.toContain("prepare");
    const reread = (record?.restoredAt as unknown as admin.firestore.Timestamp);
    expect(reread.toMillis()).toBeGreaterThan(first.toMillis());
    expect(record?.firstUploadAt).toBeGreaterThan(Date.now() - 60_000);
    const queued = await answerDoc(s.classRef, sessionId, OPEN_RESPONSE);
    expect(queued?.signal.fields).toMatchObject({ origin: "restored", answer: "written later" });
    expect(Date.parse(queued?.signal.occurredAt)).toBe(reread.toMillis());

    await handleMessageCreate(await o.sendLog("l2"), o.conversation, deps);
    expect(((await recordOf(s.classRef, o))?.restoredAt as unknown as admin.firestore.Timestamp).isEqual(reread)).toBe(true);
  });

  it("reads no saved answers again at a page change with only logs on", async () => {
    const s = student();
    const o = s.offering("615");
    const { deps } = depsFor({ config: assistants({ uploadInteractiveLogs: true }), memoryKeySet: true });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    await s.classRef.update(
      new admin.firestore.FieldPath("providerState", "foreverlearning", "activities", "615:14384", "firstUploadAt"),
      Date.now() - 28 * 86_400_000,
      new admin.firestore.FieldPath("providerState", "foreverlearning", "activities", "615:14384", "lastPageId"), "164319");
    await storeAnswer(o, OPEN_RESPONSE, openResponse("saved"));

    await handleMessageCreate(await o.sendLog("l1", { pageId: 164318, pageVisitId: "pv-164318" }), o.conversation, deps);

    expect((await queueOf(s.classRef)).filter(d => d.get("signal.type") === "answer_saved")).toHaveLength(0);
    expect((await recordOf(s.classRef, o))?.restoredAt).toBeUndefined();
  });

  it("carries every saved answer as restored in the first upload of the session that replaces a closed one", async () => {
    const s = student();
    const o = s.offering("609");
    await storeAnswer(o, OPEN_RESPONSE, openResponse("kept"));
    const { deps } = depsFor(stateOn());
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const old = await sessionOf(s, o);
    await s.classRef.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "activities", "609:14384",
      "closed"), true);

    await handleMessageCreate(await o.sendLog("l2"), o.conversation, deps);

    const fresh = await sessionOf(s, o);
    expect(fresh).not.toBe(old);
    expect((await answerDoc(s.classRef, fresh, OPEN_RESPONSE))?.signal.fields).toMatchObject({
      origin: "restored", answer: "kept",
    });
  });
});
