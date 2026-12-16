// Recovery controls on ForeverLearning deliveries, against a stub ForeverLearning. Runs under
// `npm run test:emulator`; self-skips without FIRESTORE_EMULATOR_HOST.
import * as admin from "firebase-admin";

import { DRAIN_BATCH, WAKE_COLLECTION } from "../drain";
import { clearActivityCache } from "../fetch-activity";
import { handleMessageCreate, handleWake } from "../handle-create";
import { FOREVERLEARNING_PROVIDER_ID } from "../provider-ids";
import { clearCatalogCache } from "./catalog";
import { flHarness, serveActivities } from "./emulator-harness";
import { markActivitySessionClosed, recordKeyOf } from "./session";
import { FlStub, startFlStub } from "./stub";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(30000);

const LOST_REQUEST_ID = "req_d7134599b5a248fdf1f3c67d46e3660f407a33de31b5c9a2b2d635b53b344780";
const policyBlocked = [
  `data: ${JSON.stringify({ type: "metadata", request_id: "req_blocked", sessionId: "s" })}`,
  `data: ${JSON.stringify({ type: "error", error: true, code: "DEVELOPER_POLICY_BLOCKED", message: "blocked", request_id: "req_blocked" })}`,
  "", "",
].join("\n\n");

describeEmu("ForeverLearning recovery [emulator]", () => {
  let db: admin.firestore.Firestore;
  let stub: FlStub;
  let restoreFetch: () => void;
  let controls = 0;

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

  const { depsFor, student, chats, bodyOf, replies, recordOf } = flHarness(() => db, () => stub, "fl-recovery-uid");

  type Offering = ReturnType<ReturnType<typeof student>["offering"]>;

  const parentOf = async (o: Offering) => (await o.parentRef.get()).data() as any;
  const notices = async (o: Offering) =>
    (await o.messagesCol.where("kind", "==", "delivery").get()).docs.map(d => ({ id: d.id, ...d.data() } as any));

  // Writes and handles a recovery control; recoveryId defaults to the parent's current delivery id.
  const control = async (o: Offering, action: string, over: Record<string, unknown> = {},
                         deps = depsFor().deps) => {
    const id = `r${controls++}`;
    await o.messagesCol.doc(id).set({
      ...o.owner, kind: "recovery", createdAt: admin.firestore.Timestamp.now(), action,
      recoveryId: (await parentOf(o)).delivery?.id ?? "none", activityId: 14384, pageId: 164319, pageVisitId: "pv-164319",
      ...over,
    });
    await handleMessageCreate(await o.messagesCol.doc(id).get(), o.conversation, deps);
    return (await o.messagesCol.doc(id).get()).data() as any;
  };

  it("resends a lost stream's saved body under its own key and takes the replayed reply", async () => {
    const o = student().offering("201");
    const { deps } = depsFor();
    stub.script("chat", { cutAfter: "metadata", sse: "replays/hosted-first-lost-after-pin-http-1.sse" },
      { sse: "replays/hosted-replay-http-1.sse" });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const failed = (await parentOf(o)).delivery;
    expect(failed).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED", requestId: LOST_REQUEST_ID });

    expect(await control(o, "retry", {}, deps)).toMatchObject({ disposition: "accepted" });

    const [first, second] = chats();
    expect(second.body).toBe(first.body);
    expect(second.headers["idempotency-key"]).toBe(first.headers["idempotency-key"]);
    const docs = await replies(o.messagesCol);
    expect(docs).toHaveLength(1);
    expect((await o.parentRef.collection("server").doc(`reply-${docs[0].id}`).get()).get("requestId"))
      .toBe(LOST_REQUEST_ID);
    const parent = await parentOf(o);
    expect(parent.delivery).toBeUndefined();
    expect(parent.lastProcessedMessageId).toBe("u1");
    expect(await notices(o)).toEqual([expect.objectContaining({
      id: `delivery-${failed.id}`, resolved: true, resolution: "recovered",
    })]);
    expect((await o.messagesCol.doc("delivery-u1").get()).exists).toBe(false);
    expect((await o.parentRef.collection("server").doc("request").get()).exists).toBe(false);
  });

  it("resends a lost request under its own key after its activity's session closed", async () => {
    const { classRef, offering } = student();
    const o = offering("216");
    const { deps } = depsFor();
    await handleMessageCreate(await o.send("u0"), o.conversation, deps);
    stub.script("chat", { cutAfter: "metadata", sse: "replays/hosted-first-lost-after-pin-http-1.sse" },
      { sse: "replays/hosted-replay-http-1.sse" });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED" });
    await markActivitySessionClosed(classRef, recordKeyOf(o.owner, 14384), (await recordOf(classRef, o))?.sessionId as string);

    expect(await control(o, "retry", {}, deps)).toMatchObject({ disposition: "accepted" });

    const [, lost, resent] = chats();
    expect(resent.body).toBe(lost.body);
    expect(resent.headers["idempotency-key"]).toBe(lost.headers["idempotency-key"]);
    expect((await replies(o.messagesCol)).map(d => d.get("sourceMessageId"))).toEqual(["u0", "u1"]);
    expect((await parentOf(o)).delivery).toBeUndefined();
  });

  it("takes a retry queued behind a dead drain's pending delivery before the fence converts it", async () => {
    const o = student().offering("215");
    const { deps } = depsFor();
    stub.script("chat", { cutAfter: "metadata", sse: "replays/hosted-first-lost-after-pin-http-1.sse" },
      { sse: "replays/hosted-replay-http-1.sse" });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    await Promise.all((await o.messagesCol.where("kind", "==", "delivery").get()).docs.map(d => d.ref.delete()));
    await o.parentRef.update({
      status: "generating", lockedAt: admin.firestore.Timestamp.fromMillis(Date.now() - 10 * 60 * 1000),
      delivery: { id: "d-pending", messageId: "u1", state: "unknown", code: "REQUEST_PENDING" },
    });
    await o.parentRef.collection("server").doc("session").update({
      deliveryProvider: { deliveryId: "d-pending", provider: FOREVERLEARNING_PROVIDER_ID },
    });

    expect(await control(o, "retry", { recoveryId: "d-pending" }, deps)).toMatchObject({ disposition: "accepted" });

    const [first, second] = chats();
    expect(second.body).toBe(first.body);
    expect(second.headers["idempotency-key"]).toBe(first.headers["idempotency-key"]);
    expect(await replies(o.messagesCol)).toHaveLength(1);
    expect(await notices(o)).toEqual([]);
    expect((await parentOf(o)).delivery).toBeUndefined();
  });

  it("resends under the same key when the failure came before any request id", async () => {
    const o = student().offering("202");
    const { deps } = depsFor({ chatTimeoutMs: 200 });
    stub.script("chat", { hang: true });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED" });
    expect((await parentOf(o)).delivery.requestId).toBeUndefined();

    await control(o, "retry", {}, deps);

    const [first, second] = chats();
    expect(second.body).toBe(first.body);
    expect(second.headers["idempotency-key"]).toBe(first.headers["idempotency-key"]);
    expect(await replies(o.messagesCol)).toHaveLength(1);
  });

  it("keeps a refused turn's events for the retry, which resends the saved body", async () => {
    const o = student().offering("219");
    const { deps } = depsFor();
    await handleMessageCreate(await o.send("l1", 14384, 164319, "log"), o.conversation, deps);
    stub.script("chat", { json: "synthetic/refusal-409-request-failed.json", status: 409 });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    expect((await o.parentRef.get()).get("delivery")).toMatchObject({ state: "retryable" });

    await control(o, "retry", {}, deps);

    const [refused, retried] = chats().map(r => bodyOf(r).context.between_turn_activity);
    expect(refused.events.map((e: any) => e.event_id)).toEqual(["l1"]);
    expect(retried).toEqual(refused);

    await handleMessageCreate(await o.send("u2"), o.conversation, deps);
    expect(bodyOf(chats()[2]).context.between_turn_activity)
      .toMatchObject({ capture_epoch: refused.capture_epoch, from_revision: "1", events: [] });
  });

  it("keeps the mark of a same-key resend that could not get the lease", async () => {
    const { classRef, offering } = student();
    const o = offering("218");
    const { deps } = depsFor({ chatTimeoutMs: 200, newBudget: () => ({ deadline: Date.now() + 1_000 }) });
    stub.script("chat", { hang: true });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const key = chats()[0].headers["idempotency-key"];
    await classRef.update("providerState.foreverlearning.lease", { holder: "other", expiresAt: Date.now() + 120_000 });

    await control(o, "retry", {}, deps);

    expect(chats()).toHaveLength(1);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "unknown", code: "SESSION_BUSY" });
    expect((await recordOf(classRef, o))?.tutorRequests).toEqual([key]);
  });

  it("keeps the mark of a same-key resend refused at the door, since its first send may have landed", async () => {
    const { classRef, offering } = student();
    const o = offering("220");
    const { deps } = depsFor({ chatTimeoutMs: 200 });
    stub.script("chat", { hang: true },
      { body: { error: true, code: "RATE_LIMITED", message: "slow down" }, status: 429 });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const key = chats()[0].headers["idempotency-key"];

    await control(o, "retry", {}, deps);

    expect(chats().map(r => r.headers["idempotency-key"])).toEqual([key, key]);
    expect((await recordOf(classRef, o))?.tutorRequests).toEqual([key]);
  });

  it("blocks a retry of an unknown outcome whose saved request is gone, sending nothing new", async () => {
    const o = student().offering("217");
    const { deps } = depsFor({ chatTimeoutMs: 200 });
    stub.script("chat", { hang: true });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED" });
    await o.parentRef.collection("server").doc("request").delete();

    await control(o, "retry", {}, deps);

    expect(chats()).toHaveLength(1);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "blocked", code: "DELIVERY_UNCONFIRMED" });
    expect(await replies(o.messagesCol)).toHaveLength(0);
  });

  it("stays unknown, with a new notice, when the resend is still in progress after its one wait", async () => {
    const o = student().offering("203");
    const { deps } = depsFor();
    stub.script("chat", { cutAfter: "metadata", sse: "replays/hosted-first-lost-after-pin-http-1.sse" },
      { json: "synthetic/refusal-409-request-in-progress.json", status: 409 },
      { json: "synthetic/refusal-409-request-in-progress.json", status: 409 });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const first = (await parentOf(o)).delivery;

    await control(o, "retry", {}, deps);

    const parent = await parentOf(o);
    expect(parent.delivery).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED" });
    const [, resent, again] = chats();
    expect(again.headers["idempotency-key"]).toBe(resent.headers["idempotency-key"]);
    expect(again.body).toBe(resent.body);
    expect(parent.delivery.id).not.toBe(first.id);
    expect((await notices(o)).map(n => [n.id, n.resolved]).sort())
      .toEqual([[`delivery-${first.id}`, false], [`delivery-${parent.delivery.id}`, false]].sort());
    expect(await replies(o.messagesCol)).toHaveLength(0);
  });

  it("keeps the lost request's id when its same-key resend fails before naming one", async () => {
    const o = student().offering("216");
    stub.script("chat", { cutAfter: "metadata", sse: "replays/hosted-first-lost-after-pin-http-1.sse" }, { hang: true });
    await handleMessageCreate(await o.send("u1"), o.conversation, depsFor().deps);
    const first = (await parentOf(o)).delivery;

    await control(o, "retry", {}, depsFor({ chatTimeoutMs: 300 }).deps);

    const parent = await parentOf(o);
    expect(chats()).toHaveLength(2);
    expect(parent.delivery).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED", requestId: LOST_REQUEST_ID });
    expect(parent.delivery.id).not.toBe(first.id);
  });

  it("names no request id when a new-key resend fails before ForeverLearning names one", async () => {
    const o = student().offering("217");
    stub.script("chat", { json: "synthetic/refusal-409-request-failed.json", status: 409 }, { hang: true });
    await handleMessageCreate(await o.send("u1"), o.conversation, depsFor().deps);
    expect((await parentOf(o)).delivery).toMatchObject({ requestId: "req_synthetic_request_failed" });

    await control(o, "retry", {}, depsFor({ chatTimeoutMs: 300 }).deps);

    const parent = await parentOf(o);
    expect(chats()).toHaveLength(2);
    expect(parent.delivery).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED" });
    expect(parent.delivery.requestId).toBeUndefined();
  });

  it("resends a refused request's body under a new key, which replaces the old one's mark", async () => {
    const { classRef, offering } = student();
    const o = offering("204");
    const { deps } = depsFor();
    stub.script("chat", { json: "synthetic/refusal-409-request-failed.json", status: 409 });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const failed = (await parentOf(o)).delivery;
    expect(failed).toMatchObject({ state: "retryable", code: "REQUEST_FAILED" });
    expect((await recordOf(classRef, o))?.tutorRequests).toEqual([]);

    await control(o, "retry", {}, deps);

    const [first, second] = chats();
    expect((await recordOf(classRef, o))?.tutorRequests).toEqual([second.headers["idempotency-key"]]);
    expect(second.body).toBe(first.body);
    expect(second.headers["idempotency-key"]).not.toBe(first.headers["idempotency-key"]);
    expect(await replies(o.messagesCol)).toHaveLength(1);
    expect(await notices(o)).toEqual([expect.objectContaining({ resolved: true, resolution: "recovered" })]);
  });

  it("resends a request that failed after its stream began under a new key, which replaces the old one's mark", async () => {
    const { classRef, offering } = student();
    const o = offering("235");
    const { deps } = depsFor();
    stub.script("chat", { sseText: [
      `data: ${JSON.stringify({ type: "metadata", request_id: "req_started" })}`,
      `data: ${JSON.stringify({ type: "error", code: "REQUEST_FAILED" })}`,
    ].join("\n\n") + "\n\n" });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "retryable", code: "REQUEST_FAILED" });
    const oldKey = chats()[0].headers["idempotency-key"];
    expect((await recordOf(classRef, o))?.tutorRequests).toEqual([oldKey]);

    await control(o, "retry", {}, deps);

    const [first, second] = chats();
    const newKey = second.headers["idempotency-key"];
    expect(newKey).not.toBe(oldKey);
    expect(second.body).toBe(first.body);
    expect((await recordOf(classRef, o))?.tutorRequests).toEqual([newKey]);
    expect(await replies(o.messagesCol)).toHaveLength(1);
  });

  it("keeps a recovered first turn's investigation and capture epoch for the turn after it", async () => {
    const o = student().offering("214");
    const { deps } = depsFor();
    stub.script("chat", { json: "synthetic/refusal-409-request-failed.json", status: 409 });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    await control(o, "retry", {}, deps);

    await handleMessageCreate(await o.send("u2"), o.conversation, deps);

    const contexts = chats().map(r => bodyOf(r).context);
    expect(contexts).toHaveLength(3);
    const [first, , next] = contexts;
    expect(next.envelope.trace).toMatchObject({ investigation_id: first.envelope.trace.investigation_id, turn: 2 });
    expect(next.between_turn_activity.capture_epoch).toBe(first.between_turn_activity.capture_epoch);
  });

  it("continues past a failed turn and answers the message queued behind it", async () => {
    const o = student().offering("205");
    const { deps } = depsFor();
    stub.script("chat", { sseText: policyBlocked });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const failed = (await parentOf(o)).delivery;
    expect(failed).toMatchObject({ state: "failed", code: "DEVELOPER_POLICY_BLOCKED" });
    await handleMessageCreate(await o.send("u2", 14385, 164327), o.conversation, deps);
    expect(chats()).toHaveLength(1);

    await control(o, "continue", {}, deps);

    expect(chats()).toHaveLength(2);
    expect(bodyOf(chats()[1]).context.activity_context).toMatchObject({ activity_id: "14385", page_id: "164327" });
    const docs = await replies(o.messagesCol);
    expect(docs.map(d => d.get("sourceMessageId"))).toEqual(["u2"]);
    const parent = await parentOf(o);
    expect(parent.delivery).toBeUndefined();
    expect(parent.lastProcessedMessageId).toBe("u2");
    expect(await notices(o)).toEqual([expect.objectContaining({
      id: `delivery-${failed.id}`, resolved: true, resolution: "continued",
    })]);
  });

  it("settles to idle, clearing an earlier error, once a continue is accepted with nothing queued", async () => {
    const o = student().offering("218");
    const { deps } = depsFor();
    stub.script("chat", { sseText: policyBlocked });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    await o.parentRef.set({ error: "an earlier skipped message", errorCode: "PAGE_NOT_ENABLED" }, { merge: true });

    expect(await control(o, "continue", {}, deps)).toMatchObject({ disposition: "accepted" });

    const parent = await parentOf(o);
    expect(parent.delivery).toBeUndefined();
    expect(parent).toMatchObject({ status: "idle" });
    expect(parent.error).toBeUndefined();
    expect(parent.errorCode).toBeUndefined();
  });

  it("drops the held activity's session on new_session, so the held turn goes out on a new one", async () => {
    const { classRef, offering } = student();
    const o = offering("207");
    const { deps } = depsFor();
    await handleMessageCreate(await o.send("u0"), o.conversation, deps);
    const old = (await recordOf(classRef, o))?.sessionId as string;
    const sessionDoc = o.parentRef.collection("server").doc("session");
    await sessionDoc.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "sessions", "207:999"), "other-activity");
    await markActivitySessionClosed(classRef, recordKeyOf(o.owner, 14384), old);
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "closed", code: "SESSION_CLOSED" });

    await control(o, "new_session", { activityId: 14384, pageId: 164319 }, deps);

    const sent = bodyOf(chats()[chats().length - 1]).session_id;
    expect(chats()).toHaveLength(2);
    expect(sent).not.toBe(old);
    expect(sent).toBe((await recordOf(classRef, o))?.sessionId);
    expect((await sessionDoc.get()).get("providerState.foreverlearning.sessions"))
      .toEqual({ [recordKeyOf(o.owner, 14384)]: sent, "207:999": "other-activity" });
  });

  it("starts a new session for a closed one and drains the queue on it", async () => {
    const { classRef, offering } = student();
    const o = offering("206");
    const { deps } = depsFor();
    stub.script("chat", { json: "probes/refusal-403.json", status: 403 });
    stub.script("status", { json: "probes/status-closed.json" });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "closed", code: "DEVELOPER_OPERATION_REFUSED" });
    const closedSession = (await recordOf(classRef, o))?.sessionId;
    await handleMessageCreate(await o.send("u2"), o.conversation, deps);

    await control(o, "new_session", { activityId: 14385, pageId: 164327 }, deps);
    expect(chats()).toHaveLength(2);
    const wakes = (await db.collection(WAKE_COLLECTION).get()).docs
      .filter(d => d.get("conversation.offeringId") === "206");
    expect(wakes).toHaveLength(1);
    await handleWake(wakes[0], deps);

    const sessions = chats().map(r => bodyOf(r).session_id);
    expect(sessions).toHaveLength(3);
    expect(sessions[1]).not.toBe(closedSession);
    expect(sessions[2]).toBe(sessions[1]);
    expect(chats()[1].body).not.toBe(chats()[0].body);
    expect((await replies(o.messagesCol)).map(d => d.get("sourceMessageId"))).toEqual(["u1", "u2"]);
    const fresh = (await notices(o)).find(n => n.notice === "new_session");
    expect(fresh).toMatchObject({ resolved: true, activityId: 14385, pageId: 164327, resource_link_id: "206" });
    expect(fresh.sourceMessageId).toBeUndefined();
  });

  it("retries a busy turn that saved no request by building a fresh one", async () => {
    const o = student().offering("230");
    const late = depsFor({ newBudget: () => ({ deadline: Date.now() - 1 }) }).deps;
    await handleMessageCreate(await o.send("u1"), o.conversation, late);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "retryable", code: "SESSION_BUSY" });

    expect(await control(o, "retry")).toMatchObject({ disposition: "accepted" });

    expect(stub.requests.map(r => r.route)).toEqual(["prepare", "catalog", "chat"]);
    expect(await replies(o.messagesCol)).toHaveLength(1);
    expect((await parentOf(o)).delivery).toBeUndefined();
    expect(await notices(o)).toEqual([expect.objectContaining({ resolved: true, resolution: "recovered" })]);
  });

  const holdLease = (classRef: admin.firestore.DocumentReference) =>
    classRef.update("providerState.foreverlearning.lease", { holder: "other", expiresAt: Date.now() + 120_000 });
  const freeLease = (classRef: admin.firestore.DocumentReference) =>
    classRef.update("providerState.foreverlearning.lease", admin.firestore.FieldValue.delete());

  it("resends a request saved before a busy lease under a new key", async () => {
    const { classRef, offering } = student();
    const o = offering("231");
    const short = depsFor({ newBudget: () => ({ deadline: Date.now() + 1_000 }) }).deps;
    await handleMessageCreate(await o.send("u0"), o.conversation, short);
    await holdLease(classRef);
    await handleMessageCreate(await o.send("u1"), o.conversation, short);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "retryable", code: "SESSION_BUSY" });
    const saved = (await o.parentRef.collection("server").doc("request").get()).data() as any;
    await freeLease(classRef);

    expect(await control(o, "retry")).toMatchObject({ disposition: "accepted" });

    const resent = chats()[1];
    expect(resent.body).toBe(saved.bodyJson);
    expect(resent.headers["idempotency-key"]).not.toBe(saved.key);
    expect((await replies(o.messagesCol)).map(d => d.get("sourceMessageId"))).toEqual(["u0", "u1"]);
  });

  it("records a new-key resend that cannot get the lease as retryable", async () => {
    const { classRef, offering } = student();
    const o = offering("231b");
    const short = depsFor({ newBudget: () => ({ deadline: Date.now() + 1_000 }) }).deps;
    stub.script("chat", { json: "synthetic/refusal-409-request-failed.json", status: 409 });
    await handleMessageCreate(await o.send("u1"), o.conversation, short);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "retryable", code: "REQUEST_FAILED" });
    await holdLease(classRef);

    expect(await control(o, "retry", {}, short)).toMatchObject({ disposition: "accepted" });

    expect(chats()).toHaveLength(1);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "retryable", code: "SESSION_BUSY" });
  });

  it("keeps the key of a same-key resend that cannot get the lease, and sends it on the next retry", async () => {
    const { classRef, offering } = student();
    const o = offering("232");
    const short = depsFor({ newBudget: () => ({ deadline: Date.now() + 1_000 }) }).deps;
    stub.script("chat", { cutAfter: "metadata", sse: "replays/hosted-first-lost-after-pin-http-1.sse" },
      { sse: "replays/hosted-replay-http-1.sse" });
    await handleMessageCreate(await o.send("u1"), o.conversation, short);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED" });
    const lostKey = chats()[0].headers["idempotency-key"];
    await holdLease(classRef);

    expect(await control(o, "retry", {}, short)).toMatchObject({ disposition: "accepted" });

    expect(chats()).toHaveLength(1);
    expect((await parentOf(o)).delivery).toMatchObject({
      state: "unknown", code: "SESSION_BUSY", requestId: LOST_REQUEST_ID,
    });
    expect((await o.parentRef.collection("server").doc("request").get()).get("key")).toBe(lostKey);
    await freeLease(classRef);

    expect(await control(o, "retry")).toMatchObject({ disposition: "accepted" });

    expect(chats()[1].headers["idempotency-key"]).toBe(lostKey);
    expect(await replies(o.messagesCol)).toHaveLength(1);
  });

  it("continues past a blocked delivery, resending nothing, and answers the message queued behind it", async () => {
    const o = student().offering("233");
    const { deps } = depsFor();
    stub.script("chat", { json: "probes/refusal-403.json", status: 403 });
    stub.script("status", { json: "probes/status-active.json" });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "blocked", code: "DEVELOPER_OPERATION_REFUSED" });
    await o.send("u2");
    stub.requests.length = 0;

    expect(await control(o, "continue", {}, deps)).toMatchObject({ disposition: "accepted" });

    expect(chats()).toHaveLength(1);
    expect(bodyOf(chats()[0]).prompt).toBe("Why does wind matter?");
    const parent = await parentOf(o);
    expect(parent.delivery).toBeUndefined();
    expect(parent.lastProcessedMessageId).toBe("u2");
    expect((await replies(o.messagesCol)).map(d => d.get("sourceMessageId"))).toEqual(["u2"]);
  });

  it("closes a refusal left unknown once its same-key resend is refused and the status says closed", async () => {
    const { classRef, offering } = student();
    const o = offering("234");
    const { deps } = depsFor();
    stub.script("chat", { json: "probes/refusal-403.json", status: 403 }, { json: "probes/refusal-403.json", status: 403 });
    stub.script("status", { json: "probes/status-closed.json", status: 500 }, { json: "probes/status-closed.json" });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "unknown", code: "DEVELOPER_OPERATION_REFUSED" });

    expect(await control(o, "retry", {}, deps)).toMatchObject({ disposition: "accepted" });

    const [first, resent] = chats();
    expect(resent.headers["idempotency-key"]).toBe(first.headers["idempotency-key"]);
    expect((await parentOf(o)).delivery).toMatchObject({ state: "closed", code: "DEVELOPER_OPERATION_REFUSED" });
    expect((await recordOf(classRef, o))?.closed).toBe(true);
  });

  it("keeps each failed retry's notice and marks only the last one recovered", async () => {
    const o = student().offering("207");
    const { deps } = depsFor();
    const refused = { json: "synthetic/refusal-409-request-failed.json", status: 409 };
    stub.script("chat", refused, refused);
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const first = (await parentOf(o)).delivery;

    await control(o, "retry", {}, deps);
    const second = (await parentOf(o)).delivery;
    expect(second).toMatchObject({ state: "retryable" });
    expect(second.id).not.toBe(first.id);

    await control(o, "retry", {}, deps);

    expect(chats()).toHaveLength(3);
    expect(new Set(chats().map(r => r.headers["idempotency-key"])).size).toBe(3);
    const byId = Object.fromEntries((await notices(o)).map(n => [n.id, n]));
    expect(byId[`delivery-${first.id}`]).toMatchObject({ resolved: false });
    expect(byId[`delivery-${first.id}`].resolution).toBeUndefined();
    expect(byId[`delivery-${second.id}`]).toMatchObject({ resolved: true, resolution: "recovered" });
    expect(await replies(o.messagesCol)).toHaveLength(1);
  });

  it("takes the held queue's controls in order, past a stale one to a valid one", async () => {
    const o = student().offering("210");
    const { deps } = depsFor();
    stub.script("chat", { json: "synthetic/refusal-409-request-failed.json", status: 409 });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const id = (await parentOf(o)).delivery.id;
    const at = admin.firestore.Timestamp.now();
    const fields = { ...o.owner, kind: "recovery", action: "retry", activityId: 14384, pageId: 164319, pageVisitId: "pv-164319" };
    await o.messagesCol.doc("stale").set({ ...fields, createdAt: at, recoveryId: "old" });
    await o.messagesCol.doc("valid").set({ ...fields, createdAt: admin.firestore.Timestamp.fromMillis(at.toMillis() + 1), recoveryId: id });

    await handleMessageCreate(await o.messagesCol.doc("valid").get(), o.conversation, deps);

    const stale = (await o.messagesCol.doc("stale").get()).data() as any;
    const valid = (await o.messagesCol.doc("valid").get()).data() as any;
    expect(stale.disposition).toBe("stale_or_invalid");
    expect(valid.disposition).toBe("accepted");
    expect(stale.processedAt.toMillis()).toBeLessThanOrEqual(valid.processedAt.toMillis());
    expect(chats()).toHaveLength(2);
    expect(await replies(o.messagesCol)).toHaveLength(1);
  });

  it("finds a held queue's control behind more docs than one scan window holds", async () => {
    const o = student().offering("211");
    const { deps } = depsFor();
    stub.script("chat", { json: "synthetic/refusal-409-request-failed.json", status: 409 });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const logs = db.batch();
    for (let i = 0; i < DRAIN_BATCH; i++) {
      logs.set(o.messagesCol.doc(`l${String(i).padStart(3, "0")}`), o.docFor("log", 14384, 164319));
    }
    await logs.commit();

    expect(await control(o, "retry", {}, deps)).toMatchObject({ disposition: "accepted" });

    expect(chats()).toHaveLength(2);
    expect(await replies(o.messagesCol)).toHaveLength(1);
    expect((await o.messagesCol.where("disposition", "==", "stale_or_invalid").get()).docs).toHaveLength(0);
  });

  it.each([
    ["a stale recovery id", "retry", { recoveryId: "old" }],
    ["the wrong action for the state", "continue", {}],
    ["another student's control", "retry", { platform_user_id: "9999" }],
  ] as Array<[string, string, Record<string, unknown>]>)("changes nothing for %s", async (_, action, over) => {
    const o = student().offering(`208-${action}-${Object.keys(over).join("")}`);
    const { deps } = depsFor();
    stub.script("chat", { json: "synthetic/refusal-409-request-failed.json", status: 409 });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const before = await parentOf(o);
    const saved = (await o.parentRef.collection("server").doc("request").get()).data();

    expect(await control(o, action, over, deps)).toMatchObject({ disposition: "stale_or_invalid" });

    const after = await parentOf(o);
    expect(after.delivery).toEqual(before.delivery);
    expect(after.lastProcessedMessageId).toEqual(before.lastProcessedMessageId);
    expect((await o.parentRef.collection("server").doc("request").get()).data()).toEqual(saved);
    expect(chats()).toHaveLength(1);
  });
});
