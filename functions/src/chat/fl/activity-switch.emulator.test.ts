// Runs under `npm run test:emulator`; self-skips without FIRESTORE_EMULATOR_HOST.
import * as admin from "firebase-admin";
import * as fs from "fs";
import * as path from "path";

import { WAKE_COLLECTION } from "../drain";
import { clearActivityCache } from "../fetch-activity";
import { handleMessageCreate, handleWake } from "../handle-create";
import { clearCatalogCache } from "./catalog";
import { SwitchInput, activitySwitch } from "./activity-switch";
import { createFlClient } from "./client";
import { FIXTURES, assistants, flHarness, serveActivities } from "./emulator-harness";
import { newLeaseBudget } from "./lease";
import { FL_REQUEST_TIMEOUT_MS } from "./constants";
import { FIRST_UPLOAD_MS, classFlStateOf } from "./session";
import { FlStub, startFlStub } from "./stub";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(30000);

const A = 14384;
const B = 14385;
const PAGE: Record<number, number> = { [A]: 164319, [B]: 164327 };
const DAY = 86_400_000;
const EXAMPLE_00 = JSON.parse(fs.readFileSync(
  path.join(FIXTURES, "attention/ap-example-attention-00-session-lifecycle.json"), "utf8"));

describeEmu("moving between activities [emulator]", () => {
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

  const { depsFor, student, chats, recordOf } = flHarness(() => db, () => stub, "fl-switch-uid");
  type Offering = ReturnType<ReturnType<typeof student>["offering"]>;

  const routes = () => stub.requests.map(r => r.route);
  // A close sent for `sessionId` has the method, path, header names and body keys of example 00's call
  // of its kind, the example's session id in place of the real one.
  const expectCloseLikeExample = (kind: "end" | "discard", sessionId: string) => {
    const sent = stub.requests.filter(r => r.route === kind);
    expect(sent).toHaveLength(1);
    const calls = kind === "end" ? EXAMPLE_00.calls : EXAMPLE_00.unused_session.calls;
    const example = calls.find((c: any) => c.request?.path.endsWith(`/${kind}`)).request;
    const exampleSession = /^\/v1\/sessions\/([^/]+)\//.exec(example.path)![1];
    expect(sent[0].method).toBe(example.method);
    expect(sent[0].path).toBe(example.path.replace(exampleSession, sessionId));
    for (const name of Object.keys(example.headers)) {
      expect(sent[0].headers[name.toLowerCase()]).toEqual(expect.any(String));
    }
    const body = JSON.parse(sent[0].body);
    expect(Object.keys(body)).toEqual(Object.keys(example.body));
    expect(body.operation_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  };
  const closesOf = async (classRef: admin.firestore.DocumentReference) => classFlStateOf(await classRef.get()).closes ?? {};
  const currentOf = async (o: Offering) =>
    (await o.parentRef.collection("server").doc("session").get()).get("activityCurrent");
  const log = (o: Offering, deps: any, id: string, activityId: number) =>
    o.send(id, activityId, PAGE[activityId], "log").then(snap => handleMessageCreate(snap, o.conversation, deps));
  const user = (o: Offering, deps: any, id: string, activityId: number) =>
    o.send(id, activityId, PAGE[activityId], "user").then(snap => handleMessageCreate(snap, o.conversation, deps));

  it("prepares an activity's session for its first log and makes it the conversation's current activity", async () => {
    const { classRef, offering } = student();
    const o = offering("301");
    const { deps } = depsFor();

    await log(o, deps, "l1", A);

    expect(routes()).toEqual(["prepare"]);
    expect((await recordOf(classRef, o, A))?.sessionId).toEqual(expect.any(String));
    expect(await currentOf(o)).toBe(String(A));
  });

  it("prepares nothing for a reload, a second log in the current activity", async () => {
    const o = student().offering("302");
    const { deps } = depsFor();
    await log(o, deps, "l1", A);
    stub.requests.length = 0;

    await log(o, deps, "l2", A);

    expect(routes()).toEqual([]);
  });

  it("discards an unused session when the student moves on, at the drain's end, and prepares the next", async () => {
    const { classRef, offering } = student();
    const o = offering("303");
    const { deps } = depsFor();
    await log(o, deps, "l1", A);
    const first = (await recordOf(classRef, o, A))?.sessionId;
    stub.requests.length = 0;

    await log(o, deps, "l2", B);

    expect(routes()).toEqual(["prepare", "discard"]);
    expect(stub.requests[1].path).toBe(`/v1/sessions/${first}/discard`);
    expect(JSON.parse(stub.requests[1].body)).toEqual({ operation_id: expect.any(String) });
    expect(await recordOf(classRef, o, A)).toBeUndefined();
    expect((await recordOf(classRef, o, B))?.sessionId).toEqual(expect.any(String));
    expect(await closesOf(classRef)).toEqual({});
    expect(await currentOf(o)).toBe(String(B));
  });

  it("ends a session with a tutor request when the student moves on, after the turn's commit", async () => {
    const { classRef, offering } = student();
    const o = offering("304");
    const { deps } = depsFor();
    await user(o, deps, "u1", A);
    const first = (await recordOf(classRef, o, A))?.sessionId;
    expect((await recordOf(classRef, o, A))?.tutorRequests).toEqual([chats()[0].headers["idempotency-key"]]);
    stub.requests.length = 0;

    await user(o, deps, "u2", B);

    expect(routes()).toEqual(["prepare", "catalog", "chat", "end"]);
    expect(stub.requests[3].path).toBe(`/v1/sessions/${first}/end`);
  });

  it("discards the oldest unused session for a log at the preparation limit, then prepares", async () => {
    const { classRef, offering } = student();
    const o = offering("325");
    const { deps } = depsFor();
    await log(o, deps, "l1", A);
    await o.parentRef.collection("server").doc("session").update({ activityCurrent: admin.firestore.FieldValue.delete() });
    stub.requests.length = 0;
    stub.script("prepare", { json: "synthetic/refusal-429-preparation-limit.json", status: 429 });

    await log(o, deps, "l2", B);

    expect(routes()).toEqual(["prepare", "discard", "prepare"]);
    expect(await recordOf(classRef, o, A)).toBeUndefined();
    expect((await recordOf(classRef, o, B))?.sessionId).toEqual(expect.any(String));
  });

  it("prepares a session for an answer in the current activity, and nothing for one in another", async () => {
    const { classRef, offering } = student();
    const o = offering("326");
    const { deps } = depsFor({ config: assistants({ uploadInteractiveState: true }), memoryKeySet: true });
    await log(o, deps, "l1", A);
    await classRef.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "activities", `326:${A}`),
      admin.firestore.FieldValue.delete());
    stub.requests.length = 0;
    const answer = async (id: string, activityId: number) => {
      await o.messagesCol.doc(id).set({ ...o.docFor("log", activityId, PAGE[activityId]), kind: "answer", questionId: "q1" });
      await handleMessageCreate(await o.messagesCol.doc(id).get(), o.conversation, deps);
    };

    const prepares = () => routes().filter(r => r === "prepare");
    await answer("a1", B);
    expect(prepares()).toEqual([]);
    await answer("a2", A);
    expect(prepares()).toEqual(["prepare"]);
    expect(await currentOf(o)).toBe(String(A));
  });

  it("does not try a failed preparation again for a log within the retry interval of the same invocation", async () => {
    const { classRef, offering } = student();
    const o = offering("319");
    const { deps } = depsFor();
    stub.script("prepare", { json: "synthetic/refusal-503-unavailable.json", status: 503 });
    const batch = db.batch();
    batch.set(o.messagesCol.doc("l1"), o.docFor("log", A, PAGE[A]));
    batch.set(o.messagesCol.doc("l2"), o.docFor("log", A, PAGE[A]));
    await batch.commit();

    await handleMessageCreate(await o.messagesCol.doc("l1").get(), o.conversation, deps);

    expect(routes()).toEqual(["prepare"]);
    expect(await recordOf(classRef, o, A)).toMatchObject({ prepareKey: expect.any(String) });
    expect((await recordOf(classRef, o, A))?.sessionId).toBeUndefined();

    await log(o, deps, "l3", A);
    expect(routes()).toEqual(["prepare", "prepare"]);
  });

  it("leaves the closes to the wake when the drain hands a waiting turn on", async () => {
    const { classRef, offering } = student();
    const o = offering("317");
    const { deps } = depsFor();
    await user(o, deps, "u1", A);
    const sessionA = (await recordOf(classRef, o, A))?.sessionId as string;
    stub.requests.length = 0;
    const batch = db.batch();
    batch.set(o.messagesCol.doc("u2"), o.docFor("user", B, PAGE[B]));
    batch.set(o.messagesCol.doc("u3"), o.docFor("user", B, PAGE[B]));
    await batch.commit();

    await handleMessageCreate(await o.messagesCol.doc("u2").get(), o.conversation, deps);
    expect(routes()).toEqual(["prepare", "catalog", "chat"]);

    const wakes = (await db.collection(WAKE_COLLECTION).get()).docs.filter(d => d.get("conversation.offeringId") === "317");
    await handleWake(wakes[0], deps);
    expect(routes()).toEqual(["prepare", "catalog", "chat", "chat", "end"]);
    expectCloseLikeExample("end", sessionA);
  });

  it("sends the closes of a drain that ends on a recorded delivery", async () => {
    const o = student().offering("318");
    const { deps } = depsFor();
    await log(o, deps, "l1", A);
    stub.requests.length = 0;
    stub.script("chat", { json: "probes/refusal-400-context.json", status: 400 });

    await user(o, deps, "u1", B);

    expect((await o.parentRef.get()).get("delivery")).toMatchObject({ state: "failed" });
    expect(routes()).toEqual(["prepare", "catalog", "chat", "discard"]);
  });

  it("sends a close after the turn, never before it", async () => {
    const { classRef, offering } = student();
    const o = offering("305");
    const { deps } = depsFor();
    await log(o, deps, "l1", A);
    const sessionA = (await recordOf(classRef, o, A))?.sessionId as string;
    stub.requests.length = 0;

    await o.messagesCol.doc("u1").set({ ...o.docFor("user", B, PAGE[B]), createdAt: admin.firestore.Timestamp.now() });
    await handleMessageCreate(await o.messagesCol.doc("u1").get(), o.conversation, deps);

    expect(routes()).toEqual(["prepare", "catalog", "chat", "discard"]);
    expectCloseLikeExample("discard", sessionA);
  });

  it("prepares a new session on a return within one drain, and closes the first one and the one left", async () => {
    const { classRef, offering } = student();
    const o = offering("306");
    const { deps } = depsFor();
    const batch = db.batch();
    batch.set(o.messagesCol.doc("l1"), o.docFor("log", A, PAGE[A]));
    batch.set(o.messagesCol.doc("l2"), o.docFor("log", B, PAGE[B]));
    batch.set(o.messagesCol.doc("l3"), o.docFor("log", A, PAGE[A]));
    await batch.commit();

    await handleMessageCreate(await o.messagesCol.doc("l1").get(), o.conversation, deps);

    const prepared = new Set(stub.requests.filter(r => r.route === "prepare").map(r => r.headers["idempotency-key"]));
    expect(prepared.size).toBe(3);
    const discarded = stub.requests.filter(r => r.route === "discard").map(r => r.path);
    expect(discarded).toHaveLength(2);
    const newA = (await recordOf(classRef, o, A))?.sessionId as string;
    expect(newA).toEqual(expect.any(String));
    expect(discarded.some(p => p.includes(newA))).toBe(false);
    expect(await recordOf(classRef, o, B)).toBeUndefined();
    expect(await closesOf(classRef)).toEqual({});
  });

  it("keeps a pending close with its operation id for the next drain, and drops a refused one", async () => {
    const { classRef, offering } = student();
    const o = offering("307");
    const { deps } = depsFor();
    await log(o, deps, "l1", A);
    stub.script("discard", { json: "synthetic/close-pending.json" });

    await log(o, deps, "l2", B);
    const kept = await closesOf(classRef);
    expect(Object.values(kept)).toHaveLength(1);

    stub.script("discard", { json: "probes/refusal-403.json", status: 403 });
    await log(o, deps, "l3", B);

    const sent = stub.requests.filter(r => r.route === "discard").map(r => JSON.parse(r.body).operation_id);
    expect(sent).toEqual([Object.values(kept)[0].operationId, Object.values(kept)[0].operationId]);
    expect(await closesOf(classRef)).toEqual({});
  });

  it("sends an end answered as ended once, dropping its close and its record", async () => {
    const { classRef, offering } = student();
    const o = offering("330");
    const { deps } = depsFor();
    await user(o, deps, "u1", A);

    await log(o, deps, "l1", B);
    expect(routes().filter(r => r === "end")).toHaveLength(1);
    expect(await closesOf(classRef)).toEqual({});
    expect(await recordOf(classRef, o, A)).toBeUndefined();

    await log(o, deps, "l2", B);
    expect(routes().filter(r => r === "end")).toHaveLength(1);
  });

  it("sends an end whose answer broke off again with its operation id, until it is answered as ended", async () => {
    const { classRef, offering } = student();
    const o = offering("331");
    const { deps } = depsFor();
    await user(o, deps, "u1", A);
    stub.script("end", { cutAfter: "metadata", sse: "replays/hosted-end-http-0.sse" },
      { sse: "replays/hosted-replay-end-http-0.sse" });

    await log(o, deps, "l1", B);
    const kept = Object.values(await closesOf(classRef));
    expect(kept).toHaveLength(1);

    await log(o, deps, "l2", B);
    const sent = stub.requests.filter(r => r.route === "end").map(r => JSON.parse(r.body).operation_id);
    expect(sent).toEqual([kept[0].operationId, kept[0].operationId]);
    expect(await closesOf(classRef)).toEqual({});
  });

  it("sends an end ForeverLearning says failed again under a new operation id", async () => {
    const { classRef, offering } = student();
    const o = offering("332");
    const { deps } = depsFor();
    await user(o, deps, "u1", A);
    stub.script("end", { json: "synthetic/refusal-409-request-failed.json", status: 409 });

    await log(o, deps, "l1", B);
    await log(o, deps, "l2", B);

    const sent = stub.requests.filter(r => r.route === "end").map(r => JSON.parse(r.body).operation_id);
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toBe(sent[0]);
    expect(await closesOf(classRef)).toEqual({});
  });

  it("drops a close refused with a 400, with a warning naming the status", async () => {
    const { classRef, offering } = student();
    const o = offering("327");
    const { deps } = depsFor();
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    await log(o, deps, "l1", A);
    stub.script("discard", { json: "probes/refusal-400-context.json", status: 400 });

    try {
      await log(o, deps, "l2", B);

      expect(routes().filter(r => r === "discard")).toHaveLength(1);
      expect(await closesOf(classRef)).toEqual({});
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/discard of .* refused with 400/));
    } finally {
      warn.mockRestore();
    }
  });

  it.each<[string, { json: string; status: number }]>([
    ["a 409 other than in progress", { json: "synthetic/refusal-409-request-failed.json", status: 409 }],
    ["a 429", { json: "synthetic/refusal-429-capacity-limit.json", status: 429 }],
    ["a 503", { json: "synthetic/refusal-503-unavailable.json", status: 503 }],
  ])("keeps a close answered %s for the next drain", async (_label, answer) => {
    const { classRef, offering } = student();
    const o = offering(`328-${answer.status}`);
    const { deps } = depsFor();
    await log(o, deps, "l1", A);
    stub.script("discard", answer);

    await log(o, deps, "l2", B);

    expect(routes().filter(r => r === "discard")).toHaveLength(1);
    expect(Object.values(await closesOf(classRef))).toHaveLength(1);
  });

  it("ends a session whose request's outcome is unknown, and discards one whose only request was refused", async () => {
    const { classRef, offering } = student();
    const unknown = offering("308");
    const refused = offering("309");
    const { deps } = depsFor({ chatTimeoutMs: 300 });
    stub.script("chat", { hang: true }, { json: "synthetic/refusal-429-capacity-limit.json", status: 429 });
    await user(unknown, deps, "u1", A);
    await user(refused, deps, "u1", A);
    expect((await recordOf(classRef, unknown, A))?.tutorRequests).toHaveLength(1);
    expect((await recordOf(classRef, refused, A))?.tutorRequests).toEqual([]);
    for (const o of [unknown, refused]) {
      await o.parentRef.update({ delivery: admin.firestore.FieldValue.delete() });
      await o.parentRef.collection("server").doc("request").delete();
      await o.messagesCol.doc("u1").delete();
    }
    stub.requests.length = 0;

    await log(unknown, deps, "l2", B);
    await log(refused, deps, "l2", B);

    expect(routes().filter(r => r === "end" || r === "discard")).toEqual(["end", "discard"]);
  });

  it("keeps a current session past its stored answers' limit and prepares nothing for a new doc there", async () => {
    const { classRef, offering } = student();
    const o = offering("310");
    const { deps } = depsFor();
    await log(o, deps, "l1", A);
    const record = await recordOf(classRef, o, A);
    await classRef.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "activities", `310:${A}`, "preparedAt"),
      Date.now() - 28 * DAY);
    stub.requests.length = 0;

    await log(o, deps, "l2", A);

    expect(routes()).toEqual([]);
    expect((await recordOf(classRef, o, A))?.sessionId).toBe(record?.sessionId);
  });

  it("opens a new session for a turn on a return to an activity whose session was ended, with no closed delivery", async () => {
    const { classRef, offering } = student();
    const o = offering("311");
    const { deps } = depsFor();
    await user(o, deps, "u1", B);
    const ended = (await recordOf(classRef, o, B))?.sessionId as string;
    await log(o, deps, "l1", A);
    expect(stub.requests.some(r => r.route === "end" && r.path.includes(ended))).toBe(true);
    stub.requests.length = 0;

    await user(o, deps, "u2", B);

    const fresh = (await recordOf(classRef, o, B))?.sessionId;
    expect(fresh).not.toBe(ended);
    expect(chats().map(r => JSON.parse(r.body).session_id)).toEqual([fresh]);
    expect((await o.parentRef.get()).get("delivery")).toBeUndefined();
  });

  it("keeps each conversation's own current activity, so two offerings of a class record no close", async () => {
    const { classRef, offering } = student();
    const a = offering("312");
    const b = offering("313");
    const { deps } = depsFor();

    await log(a, deps, "l1", A);
    await log(b, deps, "l1", B);
    await log(a, deps, "l2", A);

    expect(await currentOf(a)).toBe(String(A));
    expect(await currentOf(b)).toBe(String(B));
    expect(routes()).toEqual(["prepare", "prepare"]);
    expect(await closesOf(classRef)).toEqual({});
  });

  it("records the move and prepares nothing for a log in an activity ForeverLearning does not serve", async () => {
    const { classRef, offering } = student();
    const o = offering("315");
    const { deps } = depsFor();
    await log(o, deps, "l1", A);
    stub.requests.length = 0;

    await o.messagesCol.doc("l2").set({
      ...o.docFor("log", 999, 1), activityUrl: "https://authoring.concord.org/activities/999",
    });
    await handleMessageCreate(await o.messagesCol.doc("l2").get(), o.conversation, deps);

    expect(routes()).toEqual(["discard"]);
    expect(await currentOf(o)).toBe("999");
    expect(Object.keys(classFlStateOf(await classRef.get()).activities ?? {})).toEqual([]);
  });

  it("moves the current activity for a log on a page the entry does not enable, preparing nothing", async () => {
    const { classRef, offering } = student();
    const o = offering("316");
    const { deps } = depsFor({ config: assistants({ pageIds: [PAGE[A]] }) });
    await log(o, deps, "l1", A);
    stub.requests.length = 0;

    await log(o, deps, "l2", B);

    expect(routes()).toEqual(["discard"]);
    expect(await currentOf(o)).toBe(String(B));
    expect(await recordOf(classRef, o, B)).toBeUndefined();
  });

  describe("activitySwitch", () => {
    const switchFor = (o: Offering, classRef: admin.firestore.DocumentReference, kind: string, activityId: number,
                       routed = true, extra: Partial<SwitchInput> = {}) =>
      activitySwitch({
        ...extra,
        classRef, sessionDocRef: o.parentRef.collection("server").doc("session"), owner: o.owner, kind,
        activityId: String(activityId), pageId: extra.pageId ?? "1", userId: "ap-1", budget: newLeaseBudget(),
        retentionDays: 30, routed, deadline: extra.deadline ?? Infinity,
        client: createFlClient({ baseUrl: stub.url, assignmentId: "asg_test", apiKey: "key_test" }),
      });
    const seeded = async (offeringId: string, current?: number, activities: Record<string, unknown> = {}) => {
      const { classRef, offering } = student();
      const o = offering(offeringId);
      await classRef.set({ learnerId: "ap-1", providerState: { foreverlearning: { activities } } });
      if (current !== undefined) {
        await o.parentRef.collection("server").doc("session").set({ activityCurrent: String(current) });
      }
      return { o, classRef };
    };

    describe("re-reading a current session's saved answers", () => {
      const stale = () => ({ sessionId: "a", preparedAt: Date.now() - 28 * 86_400_000, lastPageId: "7" });
      const rereads: string[] = [];
      const reread = () => async (sessionId: string) => {
        rereads.push(sessionId);
        return () => ({ restoredAt: admin.firestore.Timestamp.fromMillis(2) });
      };
      beforeEach(() => {
        rereads.length = 0;
      });

      it("does not run without the time of an activity fetch and a catalog call left", async () => {
        const { o, classRef } = await seeded("325", A, { [`325:${A}`]: stale() });

        await switchFor(o, classRef, "log", A, true,
          { pageId: "8", reread: reread(), deadline: Date.now() + FIRST_UPLOAD_MS - 1_000 });

        expect(rereads).toEqual([]);
        expect((await recordOf(classRef, o, A))?.restoredAt).toBeUndefined();
      });

      it("runs for a log from another page and counts the stored answers' age from it", async () => {
        const { o, classRef } = await seeded("323", A, { [`323:${A}`]: stale() });

        await switchFor(o, classRef, "log", A, true, { pageId: "8", reread: reread() });

        expect(rereads).toEqual(["a"]);
        const record = await recordOf(classRef, o, A);
        expect((record?.restoredAt as unknown as admin.firestore.Timestamp).toMillis()).toBe(2);
        expect(record?.firstUploadAt).toBeGreaterThan(Date.now() - 60_000);
        expect(record?.lastPageId).toBe("8");
        expect(routes()).toEqual([]);
      });

      it("does not run for a session whose stored answers are not old yet", async () => {
        const { o, classRef } = await seeded("326", A, {
          [`326:${A}`]: { sessionId: "a", preparedAt: Date.now(), lastPageId: "7" },
        });

        await switchFor(o, classRef, "log", A, true, { pageId: "8", reread: reread() });

        expect(rereads).toEqual([]);
        expect((await recordOf(classRef, o, A))?.lastPageId).toBe("8");
      });

      it("does not run for a log from the page last seen, or for a typed doc", async () => {
        const { o, classRef } = await seeded("324", A, { [`324:${A}`]: stale() });

        await switchFor(o, classRef, "log", A, true, { pageId: "7", reread: reread() });
        await switchFor(o, classRef, "user", A, true, { pageId: "8", reread: reread() });

        expect(rereads).toEqual([]);
        expect((await recordOf(classRef, o, A))?.restoredAt).toBeUndefined();
      });

      it("leaves a failed read to the next page change", async () => {
        const { o, classRef } = await seeded("327", A, { [`327:${A}`]: stale() });
        const failing = async () => {
          throw new Error("catalog unavailable");
        };

        await switchFor(o, classRef, "log", A, true, { pageId: "8", reread: failing });

        const record = await recordOf(classRef, o, A);
        expect(record?.lastPageId).toBe("8");
        expect(record?.restoredAt).toBeUndefined();
        expect(record?.firstUploadAt).toBeUndefined();
      });

      it("writes nothing when the answers were read again meanwhile", async () => {
        const { o, classRef } = await seeded("328", A, { [`328:${A}`]: stale() });
        const readMeanwhile = async (sessionId: string) => {
          await classRef.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "activities", `328:${A}`,
            "firstUploadAt"), Date.now());
          return reread()(sessionId);
        };

        await switchFor(o, classRef, "log", A, true, { pageId: "8", reread: readMeanwhile });

        expect((await recordOf(classRef, o, A))?.restoredAt).toBeUndefined();
      });

      it("writes nothing when the session is replaced while its answers are read", async () => {
        const { o, classRef } = await seeded("325", A, { [`325:${A}`]: stale() });
        const replacing = async (sessionId: string) => {
          await classRef.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "activities", `325:${A}`,
            "sessionId"), "b");
          return reread()(sessionId);
        };

        await switchFor(o, classRef, "log", A, true, { pageId: "8", reread: replacing });

        const record = await recordOf(classRef, o, A);
        expect(record?.sessionId).toBe("b");
        expect(record?.restoredAt).toBeUndefined();
        expect(record?.firstUploadAt).toBeUndefined();
      });
    });

    it("records no close and prepares nothing for an answer in an activity that is not current", async () => {
      const { o, classRef } = await seeded("320", A, { [`320:${A}`]: { sessionId: "a", preparedAt: Date.now() } });

      await switchFor(o, classRef, "answer", B);

      expect(routes()).toEqual([]);
      expect(await closesOf(classRef)).toEqual({});
      expect(await currentOf(o)).toBe(String(A));
    });

    it("prepares nothing and sets no current activity for an answer on a conversation with no current one", async () => {
      const { o, classRef } = await seeded("321");

      await switchFor(o, classRef, "answer", A);

      expect(routes()).toEqual([]);
      expect(await currentOf(o)).toBeUndefined();
    });

    it("prepares the session for an answer in the current activity", async () => {
      const { o, classRef } = await seeded("322", A);

      await switchFor(o, classRef, "answer", A);

      expect(routes()).toEqual(["prepare"]);
      expect((await recordOf(classRef, o, A))?.sessionId).toEqual(expect.any(String));
    });

    it("prepares nothing for a log with less than a request's time left, while still recording the move", async () => {
      const { o, classRef } = await seeded("326", A);

      await expect(switchFor(o, classRef, "log", B, true, { deadline: Date.now() + FL_REQUEST_TIMEOUT_MS - 1_000 }))
        .rejects.toThrow("no time left");

      expect(routes()).toEqual([]);
      expect(await currentOf(o)).toBe(String(B));
      expect((await recordOf(classRef, o, B))?.sessionId).toBeUndefined();
    });

    it("prepares a session but leaves its first upload to the unit's commit without the time for it", async () => {
      const { o, classRef } = await seeded("327", A);
      const firstUpload = jest.fn();
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

      await switchFor(o, classRef, "log", B, true, { firstUpload, deadline: Date.now() + FIRST_UPLOAD_MS - 1_000 });

      expect(routes()).toEqual(["prepare"]);
      expect(firstUpload).not.toHaveBeenCalled();
      const record = await recordOf(classRef, o, B);
      expect(record?.sessionId).toEqual(expect.any(String));
      expect(record?.firstUploadAt).toBeUndefined();
      warn.mockRestore();
    });

    it("prepares nothing for a log routed elsewhere, while still recording the move", async () => {
      const { o, classRef } = await seeded("323", A, { [`323:${A}`]: { sessionId: "a", preparedAt: Date.now() } });

      await switchFor(o, classRef, "log", B, false);

      expect(routes()).toEqual([]);
      expect(Object.keys(await closesOf(classRef))).toEqual(["a"]);
      expect(await currentOf(o)).toBe(String(B));
    });

    it("replaces a session past its stored answers' limit when its activity was not current, closing it", async () => {
      const { o, classRef } = await seeded("324", undefined,
        { [`324:${A}`]: { sessionId: "stale", preparedAt: Date.now() - 28 * DAY, tutorRequests: ["k"] } });
      await o.parentRef.collection("server").doc("session")
        .set({ providerState: { foreverlearning: { sessions: { [`324:${A}`]: "stale" } } } });

      await switchFor(o, classRef, "log", A);

      expect(routes()).toEqual(["prepare"]);
      expect((await recordOf(classRef, o, A))?.sessionId).not.toBe("stale");
      expect((await closesOf(classRef)).stale).toMatchObject({ recordKey: `324:${A}`, kind: "end" });
      expect((await o.parentRef.collection("server").doc("session").get()).get("providerState.foreverlearning.sessions"))
        .toEqual({});
    });
  });

  it("closes the last ForeverLearning session when the conversation moves to another provider", async () => {
    const { classRef, offering } = student();
    const o = offering("314");
    const { deps } = depsFor();
    await log(o, deps, "l1", A);
    const first = (await recordOf(classRef, o, A))?.sessionId;
    stub.requests.length = 0;

    await o.messagesCol.doc("u1").set({
      ...o.docFor("user", 999, 1), activityUrl: "https://authoring.concord.org/activities/999",
    });
    await handleMessageCreate(await o.messagesCol.doc("u1").get(), o.conversation, deps);

    expect(routes()).toEqual(["discard"]);
    expect(stub.requests[0].path).toBe(`/v1/sessions/${first}/discard`);
    expect(await currentOf(o)).toBe("999");
  });
});
