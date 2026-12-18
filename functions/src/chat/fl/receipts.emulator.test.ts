// The receipt relay against a stub ForeverLearning. Runs under `npm run test:emulator`; self-skips
// without FIRESTORE_EMULATOR_HOST.
import Ajv from "ajv";
import * as admin from "firebase-admin";

import { clearActivityCache } from "../fetch-activity";
import { handleMessageCreate } from "../handle-create";
import { clearCatalogCache } from "./catalog";
import { FL_RECEIPT_RELAYS, STALE_LOCK_MS } from "./constants";
import { WILDFIRE_INTERACTIVE, editedSse, flHarness, serveActivities } from "./emulator-harness";
import { receiptTrackRef } from "./receipts";
import deliveryRequestSchema from "./schemas/ap.delivery-request.v1.schema.json";
import { FlStub, startFlStub } from "./stub";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(30000);

const validDeliveryRequest = new Ajv({ allErrors: true }).compile(deliveryRequestSchema);

const FOCUS_BASIS = { state_epoch: "5d2caa6c-f96a-4964-b253-fc0763e69f5a", state_cursor: "0" };

describeEmu("the ForeverLearning receipt relay [emulator]", () => {
  let db: admin.firestore.Firestore;
  let stub: FlStub;
  let restoreFetch: () => void;
  let receipts = 0;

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

  const { depsFor, student, replies } = flHarness(() => db, () => stub, "fl-receipt-uid");

  type Offering = ReturnType<ReturnType<typeof student>["offering"]>;

  // Every relayed body a test reads is checked against ap.delivery-request.v1 as it is read.
  const deliveries = () => {
    const relayed = stub.requests.filter(r => r.route === "delivery");
    relayed.forEach(r => {
      expect(validDeliveryRequest(JSON.parse(r.body)) ? [] : validDeliveryRequest.errors).toEqual([]);
    });
    return relayed;
  };
  const bodyOf = (r: { body: string }) => JSON.parse(r.body);

  // A learner's answered message: its deps, the reply's doc id and the reply's server record.
  const answered = async (o: Offering, sse: string | { sseText: string } = "replays/hosted-new-http-1.sse",
                          interactive = false) => {
    const { deps } = depsFor();
    stub.script("chat", typeof sse === "string" ? { sse } : sse);
    const id = `u${receipts++}`;
    await handleMessageCreate(await (interactive ? o.sendInteractive(id) : o.send(id)), o.conversation, deps);
    const [reply] = await replies(o.messagesCol);
    const record = (await o.parentRef.collection("server").doc(`reply-${reply.id}`).get()).data() as any;
    return { deps, replyId: reply.id, record };
  };

  // Writes a receipt doc, hands it to the trigger's handler, and returns the doc as the relay left it.
  const receipt = async (o: Offering, deps: ReturnType<typeof depsFor>["deps"], fields: Record<string, unknown>,
                         id = `rc${receipts++}`) => {
    await o.messagesCol.doc(id).set({
      ...o.owner, kind: "receipt", createdAt: admin.firestore.Timestamp.now(), component: "message", stepId: "",
      activityId: 14384, pageId: 164319, pageVisitId: "pv-receipt", ...fields,
    });
    await handleMessageCreate(await o.messagesCol.doc(id).get(), o.conversation, deps);
    return (await o.messagesCol.doc(id).get()).data() as any;
  };

  it("keeps a granted reservation's answer when the work after the answer fails", async () => {
    const o = student().offering("336");
    const { deps, replyId } = await answered(o);
    const ref = o.messagesCol.doc(`${replyId}-reserved`);
    await ref.set({
      ...o.owner, kind: "receipt", createdAt: admin.firestore.Timestamp.now(), component: "message", stepId: "",
      activityId: 14384, pageId: 164319, pageVisitId: "pv-receipt", sourceMessageId: replyId, status: "reserved",
    });
    const snap = await ref.get();
    // The receipt's ref, but its collection refuses queries, so finding the held finals after the
    // answer is written fails.
    const messages = new Proxy(ref.parent, {
      get: (target, key) => {
        if (key === "where") {
          return () => { throw new Error("query refused"); };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const brokenRef = Object.create(ref, { parent: { get: () => messages } });
    const brokenSnap = { id: snap.id, exists: true, ref: brokenRef, data: () => snap.data(), get: (f: string) => snap.get(f) };

    await expect(deps.relayReceipt!(brokenSnap as any, o.conversation)).rejects.toThrow("query refused");

    expect((await ref.get()).get("mayPresent")).toBe(true);
    expect(deliveries()).toHaveLength(1);
  });

  it("relays a message reservation and writes back mayPresent", async () => {
    const o = student().offering("301");
    const { deps, replyId, record } = await answered(o);

    const doc = await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });

    expect(doc.mayPresent).toBe(true);
    expect(doc.relayedAt).toBeDefined();
    expect(deliveries()).toHaveLength(1);
    expect(deliveries()[0].path).toBe(`/v1/activity-player/sessions/${record.sessionId}/delivery`);
    expect(bodyOf(deliveries()[0])).toEqual({
      request_id: record.requestId, component: "message", step_id: "", status: "reserved",
      binding: { page_visit_id: "pv-receipt", interactive_id: null, basis: null },
    });
  });

  it("binds a message receipt to the interactive the reply was delivered to", async () => {
    const o = student().offering("302");
    const { deps, replyId, record } = await answered(o, {
      sseText: editedSse("replays/hosted-new-http-1.sse", p => { p.delivery.interactive_id = WILDFIRE_INTERACTIVE; }),
    }, true);
    expect(record.deliveryInteractiveId).toBe(WILDFIRE_INTERACTIVE);

    await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });

    expect(bodyOf(deliveries()[0]).binding).toEqual({ page_visit_id: "pv-receipt", interactive_id: WILDFIRE_INTERACTIVE, basis: null });
  });

  it("binds a message receipt to no interactive when the reply record has no delivery interactive", async () => {
    const o = student().offering("303");
    const { deps, replyId } = await answered(o);
    await o.parentRef.collection("server").doc(`reply-${replyId}`).update({
      deliveryInteractiveId: admin.firestore.FieldValue.delete(),
    });

    await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });

    expect(bodyOf(deliveries()[0]).binding).toEqual({ page_visit_id: "pv-receipt", interactive_id: null, basis: null });
  });

  it("relays rendered after its reservation with no mayPresent, and refuses a reservation after it", async () => {
    const o = student().offering("302");
    const { deps, replyId } = await answered(o);
    stub.script("delivery", { json: "probes/delivery-reserved.json" }, { json: "probes/delivery-rendered.json" },
      { json: "probes/delivery-reserved-after-rendered.json" });

    await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });
    const rendered = await receipt(o, deps, { sourceMessageId: replyId, status: "rendered" });
    const again = await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });

    expect(rendered.relayedAt).toBeDefined();
    expect(rendered.mayPresent).toBeUndefined();
    expect(again).toMatchObject({ mayPresent: false });
    expect(again.relayedAt).toBeDefined();
    expect(deliveries().map(r => bodyOf(r).status)).toEqual(["reserved", "rendered", "reserved"]);
  });

  it.each([["unknown"], ["stale"]])("holds a final %s until its reservation is answered, then relays it", async status => {
    const o = student().offering(`303-${status}`);
    const { deps, replyId } = await answered(o);

    const held = await receipt(o, deps, { sourceMessageId: replyId, status, pageVisitId: "pv-final" }, `${replyId}-final`);

    expect(held.relayingAt).toBeUndefined();
    expect(held.relayedAt).toBeUndefined();
    expect(deliveries()).toHaveLength(0);

    const reservation = await receipt(o, deps, { sourceMessageId: replyId, status: "reserved", pageVisitId: "pv-final" });

    expect(reservation.mayPresent).toBe(true);
    expect(deliveries().map(r => bodyOf(r).status)).toEqual(["reserved", status]);
    expect(bodyOf(deliveries()[1])).toMatchObject({ binding: { page_visit_id: "pv-final" } });
    expect((await o.messagesCol.doc(`${replyId}-final`).get()).get("relayedAt")).toBeDefined();
  });

  it("holds a final receipt while its reservation's relay is still running", async () => {
    const o = student().offering("303-running");
    const { deps, replyId } = await answered(o);
    await o.messagesCol.doc("running").set({
      ...o.owner, kind: "receipt", createdAt: admin.firestore.Timestamp.now(), component: "message", stepId: "",
      activityId: 14384, pageId: 164319, pageVisitId: "pv-receipt", sourceMessageId: replyId, status: "reserved",
    });

    const held = await receipt(o, deps, { sourceMessageId: replyId, status: "stale" }, `${replyId}-final`);

    expect(held.relayingAt).toBeUndefined();
    expect(deliveries()).toHaveLength(0);

    await handleMessageCreate(await o.messagesCol.doc("running").get(), o.conversation, deps);

    expect(deliveries().map(r => bodyOf(r).status)).toEqual(["reserved", "stale"]);
  });

  it("relays a final receipt written after its reservation was answered at once", async () => {
    const o = student().offering("303-after");
    const { deps, replyId } = await answered(o);

    await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });
    const final = await receipt(o, deps, { sourceMessageId: replyId, status: "stale" }, `${replyId}-final`);

    expect(final.relayedAt).toBeDefined();
    expect(deliveries().map(r => bodyOf(r).status)).toEqual(["reserved", "stale"]);
  });

  it("releases a refused reservation's final receipt, and leaves another reply's and component's held", async () => {
    const o = student().offering("303-other");
    const first = await answered(o, "replays/hosted-interactive-http-0.sse");
    await answered(o);
    const second = { replyId: (await replies(o.messagesCol)).map(r => r.id).find(id => id !== first.replyId)! };
    expect(second.replyId).toBeDefined();
    stub.requests.length = 0;
    stub.script("delivery", { json: "probes/refusal-400-context.json", status: 400 });

    await receipt(o, first.deps, { sourceMessageId: second.replyId, status: "stale" }, "other-reply-final");
    await receipt(o, first.deps, { sourceMessageId: first.replyId, component: "focus-wind-direction", status: "stale" },
      "other-component-final");
    await receipt(o, first.deps, { sourceMessageId: first.replyId, status: "unknown" }, "own-final");
    const reservation = await receipt(o, first.deps, { sourceMessageId: first.replyId, status: "reserved" });

    expect(reservation.mayPresent).toBe(false);
    expect(deliveries().map(r => [bodyOf(r).component, bodyOf(r).status]))
      .toEqual([["message", "reserved"], ["message", "unknown"]]);
    for (const id of ["other-reply-final", "other-component-final"]) {
      expect((await o.messagesCol.doc(id).get()).get("relayingAt")).toBeUndefined();
    }
  });

  it.each([["one after the other", false], ["at once", true]])(
    "sends one request for a create event delivered twice, %s", async (_, atOnce) => {
      const o = student().offering(`304-${atOnce}`);
      const { deps, replyId } = await answered(o);
      await o.messagesCol.doc("twice").set({
        ...o.owner, kind: "receipt", createdAt: admin.firestore.Timestamp.now(), component: "message", stepId: "",
        activityId: 14384, pageId: 164319, pageVisitId: "pv-receipt", sourceMessageId: replyId, status: "reserved",
      });
      const created = await o.messagesCol.doc("twice").get();

      if (atOnce) {
        await Promise.all([handleMessageCreate(created, o.conversation, deps), handleMessageCreate(created, o.conversation, deps)]);
      } else {
        await handleMessageCreate(created, o.conversation, deps);
        await handleMessageCreate(created, o.conversation, deps);
      }

      expect(deliveries()).toHaveLength(1);
      expect((await o.messagesCol.doc("twice").get()).data()).toMatchObject({ mayPresent: true });
    });

  it("binds a directive's receipt to the directive the reply recorded", async () => {
    const o = student().offering("305");
    const { deps, replyId } = await answered(o, "replays/hosted-interactive-http-0.sse");

    await receipt(o, deps, { sourceMessageId: replyId, component: "focus-wind-direction", status: "reserved" });
    await receipt(o, deps, { sourceMessageId: replyId, component: "focus-wind-direction", status: "rendered" });

    expect(bodyOf(deliveries()[1])).toMatchObject({
      component: "focus-wind-direction", step_id: "",
      binding: { page_visit_id: "pv-receipt", interactive_id: "reference-interactive", basis: FOCUS_BASIS },
    });
  });

  it("binds a tour step's receipt to its step's target and the tour's basis", async () => {
    const o = student().offering("306");
    const { deps, replyId } = await answered(o, "synthetic/tour-reply.sse");

    await receipt(o, deps, { sourceMessageId: replyId, component: "tour-wind", stepId: "step-terrain", status: "rendered" },
      "other-step");
    await receipt(o, deps, { sourceMessageId: replyId, component: "tour-wind", stepId: "step-wind", status: "reserved" });
    await receipt(o, deps, { sourceMessageId: replyId, component: "tour-wind", stepId: "step-wind", status: "rendered" });

    expect((await o.messagesCol.doc("other-step").get()).get("relayingAt")).toBeUndefined();
    expect(deliveries().map(r => bodyOf(r).step_id)).toEqual(["step-wind", "step-wind"]);
    expect(bodyOf(deliveries()[1])).toMatchObject({
      component: "tour-wind", step_id: "step-wind",
      binding: { interactive_id: "wind-interactive", basis: FOCUS_BASIS },
    });
  });

  it("relays a whole-tour dismissal and nothing else with an empty step", async () => {
    const o = student().offering("307");
    const { deps, replyId } = await answered(o, "synthetic/tour-reply.sse");
    await receipt(o, deps, { sourceMessageId: replyId, component: "tour-wind", stepId: "step-wind", status: "reserved" });

    const stale = await receipt(o, deps, { sourceMessageId: replyId, component: "tour-wind", status: "stale" });
    expect(deliveries()).toHaveLength(1);
    expect(stale.relayedAt).toBeUndefined();

    await receipt(o, deps, { sourceMessageId: replyId, component: "tour-wind", status: "dismissed" });

    expect(deliveries()).toHaveLength(2);
    expect(bodyOf(deliveries()[1])).toMatchObject({
      component: "tour-wind", step_id: "", status: "dismissed",
      binding: { interactive_id: "reference-interactive", basis: FOCUS_BASIS },
    });
  });

  it.each([
    ["an inherited property name", { component: "constructor" }],
    ["a tour step that is an inherited property name", { component: "tour-wind", stepId: "__proto__" }],
  ] as Array<[string, Record<string, unknown>]>)("refuses a reservation naming %s", async (_, names) => {
    const o = student().offering(`313-${Object.values(names).join("")}`);
    const { deps, replyId } = await answered(o, "synthetic/tour-reply.sse");

    const doc = await receipt(o, deps, { sourceMessageId: replyId, status: "reserved", ...names });

    expect(doc.mayPresent).toBe(false);
    expect(doc.relayedAt).toBeUndefined();
    expect(deliveries()).toHaveLength(0);
  });

  it("refuses a reservation that names another conversation's reply", async () => {
    const { offering } = student();
    const a = offering("308");
    const b = offering("309");
    const { replyId } = await answered(a);
    const { deps } = await answered(b);
    stub.requests.length = 0;

    const doc = await receipt(b, deps, { sourceMessageId: replyId, status: "reserved" });

    expect(doc.mayPresent).toBe(false);
    expect(doc.relayedAt).toBeUndefined();
    expect(deliveries()).toHaveLength(0);
  });

  it("ignores another student's receipt", async () => {
    const o = student().offering("310");
    const { deps, replyId } = await answered(o);

    const doc = await receipt(o, deps, { sourceMessageId: replyId, status: "reserved", platform_user_id: "9999" });

    expect(doc.mayPresent).toBeUndefined();
    expect(doc.relayedAt).toBeUndefined();
    expect(deliveries()).toHaveLength(0);
  });

  it("refuses a reservation ForeverLearning answers with an error, once", async () => {
    const o = student().offering("311");
    const { deps, replyId } = await answered(o);
    stub.script("delivery", { json: "probes/refusal-403.json", status: 403 });

    const doc = await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });

    expect(doc.mayPresent).toBe(false);
    expect(doc.relayedAt).toBeUndefined();
    expect(deliveries()).toHaveLength(1);
  });

  it("refuses a reservation for a no_reply without relaying it", async () => {
    const o = student().offering("314");
    const { deps, replyId, record } = await answered(o, "replays/local-v3-no-reply.sse");
    expect(record.disposition).toBe("no_reply");

    const doc = await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });

    expect(deliveries()).toHaveLength(0);
    expect(doc.mayPresent).toBe(false);
    expect(doc.relayedAt).toBeUndefined();
  });

  it("marks a refused final receipt as never to be relayed, and deletes its tracking doc", async () => {
    const o = student().offering("315");
    const { deps, replyId } = await answered(o);
    await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });
    stub.script("delivery", { json: "probes/refusal-400-context.json", status: 400 });

    const final = await receipt(o, deps, { sourceMessageId: replyId, status: "rendered" }, `${replyId}-final`);

    expect(deliveries()).toHaveLength(2);
    expect(final.relayFailedAt).toBeDefined();
    expect(final.relayedAt).toBeUndefined();
    expect((await receiptTrackRef(o.messagesCol.doc(`${replyId}-final`)).get()).exists).toBe(false);
  });

  it("leaves a final receipt held for a later receipt once its invocation is past its window", async () => {
    const o = student().offering("316");
    const { replyId } = await answered(o);
    const { deps } = depsFor({ deadRelayWindowMs: -1 });
    const reservationRef = o.messagesCol.doc(`${replyId}-reserved`);
    await reservationRef.set({
      ...o.owner, kind: "receipt", createdAt: admin.firestore.Timestamp.now(), component: "message", stepId: "",
      activityId: 14384, pageId: 164319, pageVisitId: "pv-receipt", sourceMessageId: replyId, status: "reserved",
    });
    await receipt(o, deps, { sourceMessageId: replyId, status: "stale" }, `${replyId}-final`);

    await handleMessageCreate(await reservationRef.get(), o.conversation, deps);

    expect((await reservationRef.get()).get("mayPresent")).toBe(true);
    expect(deliveries().map(r => bodyOf(r).status)).toEqual(["reserved"]);
    const final = o.messagesCol.doc(`${replyId}-final`);
    expect((await final.get()).get("relayingAt")).toBeUndefined();
    expect((await receiptTrackRef(final).get()).exists).toBe(true);
    await receiptTrackRef(final).delete();
  });

  it("makes a timed-out delivery call again identically, and refuses the reservation when every call fails", async () => {
    const o = student().offering("313");
    const { replyId } = await answered(o);
    const { deps } = depsFor({ requestTimeoutMs: 200 });
    stub.script("delivery", { hang: true }, { hang: true }, { hang: true });

    const doc = await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });

    expect(doc.mayPresent).toBe(false);
    expect(doc.relayedAt).toBeUndefined();
    expect(deliveries()).toHaveLength(3);
    expect(new Set(deliveries().map(r => r.body)).size).toBe(1);
  });

  it("presents a reservation whose repeated call answers true", async () => {
    const o = student().offering("315");
    const { deps, replyId } = await answered(o);
    stub.script("delivery", { json: "synthetic/refusal-503-unavailable.json", status: 503 });

    const doc = await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });

    expect(doc.mayPresent).toBe(true);
    expect(doc.relayedAt).toBeDefined();
    expect(deliveries()).toHaveLength(2);
    expect(deliveries()[1].body).toBe(deliveries()[0].body);
  });

  it("closes a reservation as unavailable when its repeated call answers false", async () => {
    const o = student().offering("316");
    const { deps, replyId, record } = await answered(o);
    stub.script("delivery", { json: "synthetic/refusal-503-unavailable.json", status: 503 },
      { json: "probes/delivery-reserved-after-rendered.json" }, { json: "probes/delivery-rendered.json" });

    const doc = await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });

    expect(doc.mayPresent).toBe(false);
    expect(doc.relayedAt).toBeDefined();
    expect(deliveries().map(r => bodyOf(r).status)).toEqual(["reserved", "reserved", "unavailable"]);
    expect(bodyOf(deliveries()[2])).toEqual({ ...bodyOf(deliveries()[0]), status: "unavailable" });
    expect(bodyOf(deliveries()[2]).request_id).toBe(record.requestId);
  });

  it.each([[400, "probes/refusal-400-context.json"], [422, "synthetic/refusal-422-idempotency-key-reused.json"]] as
    Array<[number, string]>)(
    "makes a delivery call ForeverLearning refuses with %i once", async (status, json) => {
      const o = student().offering(`317-${status}`);
      const { deps, replyId } = await answered(o);
      stub.script("delivery", { json, status });

      const doc = await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });

      expect(doc.mayPresent).toBe(false);
      expect(deliveries()).toHaveLength(1);
    });

  it("relays while the conversation's lock and the class's lease are held", async () => {
    const { classRef, offering } = student();
    const o = offering("312");
    const { deps, replyId } = await answered(o);
    await o.parentRef.update({ status: "generating", lockedAt: admin.firestore.FieldValue.serverTimestamp() });
    await classRef.update("providerState.foreverlearning.lease", { holder: "other", expiresAt: Date.now() + 120_000 });

    const started = Date.now();
    const doc = await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });

    expect(doc.mayPresent).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
  describe("finishing the receipt relays an invocation left unfinished, at the conversation's next receipt", () => {
    const longAgo = () => admin.firestore.Timestamp.fromMillis(Date.now() - STALE_LOCK_MS - 1000);
    // A receipt as a relay that died would leave it: written, with a tracking doc from before the window.
    const leftBehind = async (o: Offering, id: string, fields: Record<string, unknown>) => {
      const ref = o.messagesCol.doc(id);
      await ref.set({
        ...o.owner, kind: "receipt", createdAt: admin.firestore.Timestamp.now(), component: "message", stepId: "",
        activityId: 14384, pageId: 164319, pageVisitId: "pv-receipt", ...fields,
      });
      await receiptTrackRef(ref).set({ receiptId: ref.id, relaySince: longAgo() });
      return ref;
    };
    // A later receipt that relays nothing itself: a final receipt for a reply with no reservation.
    const nextReceipt = (o: Offering, deps: ReturnType<typeof depsFor>["deps"]) =>
      receipt(o, deps, { sourceMessageId: "no-such-reply", status: "rendered" });

    it("repeats a dead relay's reservation call and closes it as unavailable when it had landed", async () => {
      const o = student().offering("330");
      const { deps, replyId } = await answered(o);
      stub.script("delivery", { json: "probes/delivery-reserved-after-rendered.json" },
        { json: "probes/delivery-rendered.json" });
      const ref = await leftBehind(o, `${replyId}-reserved`,
        { sourceMessageId: replyId, status: "reserved", relayingAt: longAgo() });

      await nextReceipt(o, deps);

      expect(deliveries().map(r => bodyOf(r).status)).toEqual(["reserved", "unavailable"]);
      expect((await ref.get()).get("mayPresent")).toBe(false);
      expect((await receiptTrackRef(ref).get()).exists).toBe(false);
    });

    it("relays a final receipt left held after its reservation was answered", async () => {
      const o = student().offering("331");
      const { deps, replyId } = await answered(o);
      await o.messagesCol.doc(`${replyId}-reserved`).set({
        ...o.owner, kind: "receipt", createdAt: admin.firestore.Timestamp.now(), component: "message", stepId: "",
        activityId: 14384, pageId: 164319, pageVisitId: "pv-receipt", sourceMessageId: replyId, status: "reserved",
        relayingAt: longAgo(), relayedAt: longAgo(), mayPresent: true,
      });
      const ref = await leftBehind(o, `${replyId}-final`, { sourceMessageId: replyId, status: "rendered" });

      await nextReceipt(o, deps);

      expect(deliveries().map(r => bodyOf(r).status)).toEqual(["rendered"]);
      expect((await ref.get()).get("relayedAt")).toBeDefined();
      expect((await receiptTrackRef(ref).get()).exists).toBe(false);
    });

    it("relays the receipt itself before a relay that died", async () => {
      const o = student().offering("333");
      const { deps } = await answered(o);
      stub.script("chat", { sse: "replays/hosted-new-http-1.sse" });
      await handleMessageCreate(await o.send("u-second"), o.conversation, deps);
      const [first, second] = (await replies(o.messagesCol)).map(r => r.id);
      await leftBehind(o, `${first}-reserved`,
        { sourceMessageId: first, status: "reserved", relayingAt: longAgo(), pageVisitId: "pv-dead" });

      await receipt(o, deps, { sourceMessageId: second, status: "reserved", pageVisitId: "pv-current" });

      expect(deliveries().map(r => bodyOf(r).binding.page_visit_id)).toEqual(["pv-current", "pv-dead"]);
    });

    it("starts no relay that died once the invocation is past its window", async () => {
      const o = student().offering("334");
      const { replyId } = await answered(o);
      const { deps } = depsFor({ deadRelayWindowMs: -1 });
      const ref = await leftBehind(o, `${replyId}-reserved`,
        { sourceMessageId: replyId, status: "reserved", relayingAt: longAgo() });

      await nextReceipt(o, deps);

      expect(deliveries()).toHaveLength(0);
      expect((await ref.get()).get("mayPresent")).toBeUndefined();
      await receiptTrackRef(ref).delete();
    });

    it("keeps a final receipt whose calls all go unanswered, and relays it at a receipt after the window", async () => {
      const o = student().offering("336-retry");
      const { replyId } = await answered(o);
      const { deps } = depsFor({ requestTimeoutMs: 200 });
      await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });
      stub.script("delivery", { hang: true }, { hang: true }, { hang: true });

      const failed = await receipt(o, deps, { sourceMessageId: replyId, status: "rendered" }, `${replyId}-final`);

      expect(deliveries().map(r => bodyOf(r).status)).toEqual(["reserved", "rendered", "rendered", "rendered"]);
      expect(failed.relayingAt).toBeDefined();
      expect(failed.relayedAt).toBeUndefined();
      expect(failed.relayFailedAt).toBeUndefined();
      const ref = o.messagesCol.doc(`${replyId}-final`);
      expect((await receiptTrackRef(ref).get()).get("relays")).toBe(1);
      await ref.update({ relayingAt: longAgo() });
      await receiptTrackRef(ref).update({ relaySince: longAgo() });

      await nextReceipt(o, deps);

      expect(deliveries().map(r => bodyOf(r).status)).toEqual(["reserved", "rendered", "rendered", "rendered", "rendered"]);
      expect((await ref.get()).get("relayedAt")).toBeDefined();
      expect((await receiptTrackRef(ref).get()).exists).toBe(false);
    });

    it("gives up a final receipt that has had its relays", async () => {
      const o = student().offering("337");
      const { deps, replyId } = await answered(o);
      await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });
      const ref = await leftBehind(o, `${replyId}-final`,
        { sourceMessageId: replyId, status: "rendered", relayingAt: longAgo() });
      await receiptTrackRef(ref).update({ relays: FL_RECEIPT_RELAYS });
      stub.requests.length = 0;

      await nextReceipt(o, deps);

      expect(deliveries()).toHaveLength(0);
      expect((await ref.get()).get("relayFailedAt")).toBeDefined();
      expect((await receiptTrackRef(ref).get()).exists).toBe(false);
    });

    it("deletes the tracking doc of a receipt already settled", async () => {
      const o = student().offering("335");
      const { deps, replyId } = await answered(o);
      const ref = await leftBehind(o, `${replyId}-reserved`, {
        sourceMessageId: replyId, status: "reserved", relayingAt: longAgo(), relayedAt: longAgo(), mayPresent: true,
      });

      await nextReceipt(o, deps);

      expect(deliveries()).toHaveLength(0);
      expect((await receiptTrackRef(ref).get()).exists).toBe(false);
    });

    it("starts no dead reservation for a held final once its invocation is past its window", async () => {
      const o = student().offering("339");
      const { replyId } = await answered(o);
      const { deps } = depsFor({ deadRelayWindowMs: 1_000 });
      const final = await leftBehind(o, `${replyId}-final`, { sourceMessageId: replyId, status: "rendered" });
      await receiptTrackRef(final).update({ relaySince: admin.firestore.Timestamp.fromMillis(Date.now() - STALE_LOCK_MS - 5000) });
      const r1 = await leftBehind(o, `${replyId}-r1`,
        { sourceMessageId: replyId, status: "reserved", relayingAt: longAgo(), pageVisitId: "pv-r1" });
      const r2 = await leftBehind(o, `${replyId}-r2`,
        { sourceMessageId: replyId, status: "reserved", relayingAt: longAgo(), pageVisitId: "pv-r2" });
      stub.script("delivery", { json: "probes/delivery-reserved.json", delayMs: 1_500 });

      await nextReceipt(o, deps);

      expect(deliveries().map(r => bodyOf(r).binding.page_visit_id)).toEqual(["pv-r1"]);
      expect((await r1.get()).get("mayPresent")).toBe(true);
      expect((await r2.get()).get("mayPresent")).toBeUndefined();
      expect((await final.get()).get("relayedAt")).toBeUndefined();
      expect((await receiptTrackRef(r2).get()).exists).toBe(true);
      expect((await receiptTrackRef(final).get()).exists).toBe(true);
      await receiptTrackRef(r2).delete();
      await receiptTrackRef(final).delete();
    });

    it("never claims a final receipt given up as not relayed", async () => {
      const o = student().offering("338");
      const { deps, replyId } = await answered(o);
      await receipt(o, deps, { sourceMessageId: replyId, status: "reserved" });
      const ref = await leftBehind(o, `${replyId}-final`,
        { sourceMessageId: replyId, status: "rendered", relayingAt: longAgo(), relayFailedAt: longAgo() });
      stub.requests.length = 0;

      await nextReceipt(o, deps);

      expect(deliveries()).toHaveLength(0);
      expect((await receiptTrackRef(ref).get()).exists).toBe(false);
    });

    it("leaves a claim made within the window to the relay that holds it", async () => {
      const o = student().offering("332");
      const { deps, replyId } = await answered(o);
      const ref = await leftBehind(o, `${replyId}-reserved`,
        { sourceMessageId: replyId, status: "reserved", relayingAt: admin.firestore.Timestamp.now() });

      await nextReceipt(o, deps);

      expect(deliveries()).toHaveLength(0);
      expect((await ref.get()).get("mayPresent")).toBeUndefined();
      await receiptTrackRef(ref).delete();
    });
  });
});
