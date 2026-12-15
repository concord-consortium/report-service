// The drain's delivery seam with a fake provider. Runs under `npm run test:emulator`; self-skips without
// FIRESTORE_EMULATOR_HOST.
import * as admin from "firebase-admin";

import { AssistantConfigDoc, indexAssistants } from "./assistants";
import { learnerConversation } from "./conversation";
import { WAKE_COLLECTION } from "./drain";
import { DeliveryFailure } from "./fl/errors";
import { HandlerDeps, handleMessageCreate } from "./handle-create";
import { PermanentUnitError } from "./permanent-error";
import {
  ChatTurn, RecoveryRequest, TurnResult, TutorProvider, createProviderRegistry, noDeliveryRecovery,
} from "./provider";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(20000);

const ts = (ms: number) => admin.firestore.Timestamp.fromMillis(ms);
const BASE = 1_700_000_000_000;
const AUTHORING = "https://authoring.concord.org";
const FAKE_ACTIVITY = 5;
const OTHER_ACTIVITY = 6;
const SECOND_FAKE_ACTIVITY = 7;

const owner = (offering: string) => ({
  platform_id: "https://portal.concord.org", platform_user_id: "1234", context_id: "class-a", resource_link_id: offering,
});

const entry = (id: string) => ({
  id, enabled: true, provider: "fake", intro: null, view: "page" as const, studentCanChooseView: false,
  forwardLogsWhileClosed: true,
});
const entryDoc: AssistantConfigDoc = {
  assistants: [entry("entry-fake"), entry("entry-fake-2")],
  resources: [
    { key: `authoring.concord.org/activities/${FAKE_ACTIVITY}`, assistantId: "entry-fake" },
    { key: `authoring.concord.org/activities/${SECOND_FAKE_ACTIVITY}`, assistantId: "entry-fake-2" },
  ],
};

type Respond = (turn: ChatTurn) => Promise<TurnResult>;
const fakeProvider = (respond: Respond = async () => ({ reply: { userText: "fake" }, state: {} })) => {
  const turns: ChatTurn[] = [];
  const provider: TutorProvider = {
    recover: noDeliveryRecovery,
    processTurn: async turn => {
      turns.push(turn);
      return respond(turn);
    },
  };
  return { provider, turns };
};

// Accepts every recovery control, clearing the delivery; while `failNext` is set, its next turn fails
// with a delivery failure.
const recoveringProvider = () => {
  const recoveries: RecoveryRequest[] = [];
  const state = { failNext: false };
  const provider: TutorProvider = {
    recover: async req => {
      recoveries.push(req);
      return { disposition: "accepted", effects: { clearDelivery: true, resendMessageId: req.parent.delivery?.messageId } };
    },
    processTurn: async () => {
      if (state.failNext) {
        state.failNext = false;
        throw new DeliveryFailure("retryable", "REQUEST_FAILED", "req_1");
      }
      return { reply: { userText: "ok" }, state: {} };
    },
  };
  return { provider, recoveries, state };
};

describeEmu("the drain's delivery seam [emulator]", () => {
  let db: admin.firestore.Firestore;
  let n = 0;

  beforeAll(() => {
    if (!admin.apps.length) {
      admin.initializeApp({ projectId: "report-service-dev" });
    }
    db = admin.firestore();
  });

  const setup = async () => {
    const offering = `9${n++}`;
    const conversation = learnerConversation({ source: "s", uid: `delivery-uid-${n}`, offeringId: offering });
    const parentRef = db.doc(conversation.parentPath);
    const messagesCol = parentRef.collection("messages");
    const ownerFields = owner(offering);
    let at = BASE;
    const send = async (id: string, activityId = FAKE_ACTIVITY) => {
      at += 1;
      await messagesCol.doc(id).set({
        ...ownerFields, kind: "user", text: id, createdAt: ts(at), activityId, pageId: 51, pageVisitId: "pv-1",
        activityUrl: `${AUTHORING}/api/v1/activities/${activityId}.json`,
      });
      return messagesCol.doc(id).get();
    };
    const recoverDelivery = async (id: string, recoveryId: string) => {
      at += 1;
      await messagesCol.doc(id).set({
        ...ownerFields, kind: "recovery", action: "retry", recoveryId, createdAt: ts(at),
        activityId: FAKE_ACTIVITY, pageId: 51, pageVisitId: "pv-1",
      });
      return messagesCol.doc(id).get();
    };
    return { conversation, parentRef, messagesCol, ownerFields, send, recoverDelivery };
  };

  const depsFor = (providers: Record<string, TutorProvider>): HandlerDeps => ({
    providers: () => createProviderRegistry(Object.fromEntries(Object.entries(providers).map(([id, p]) => [id, () => p]))),
    loadAssistants: async () => indexAssistants(entryDoc),
  });

  const docsOfKind = async (messagesCol: admin.firestore.CollectionReference, kind: string) =>
    (await messagesCol.where("kind", "==", kind).get()).docs;

  it("writes a reply's reservation flag, highlights and server record in its commit", async () => {
    const { conversation, parentRef, messagesCol, send } = await setup();
    const fake = fakeProvider(async () => ({
      reply: { userText: "look here", highlights: [{ label: "terrain-button", op: "focus" }], needsReservation: true },
      state: { turn: 1 },
      replyRecord: { requestId: "req_1" },
      serverDocs: { request: { body: "saved" } },
    }));

    await handleMessageCreate(await send("u1"), conversation, depsFor({ fake: fake.provider }));

    const replies = await docsOfKind(messagesCol, "assistant");
    expect(replies).toHaveLength(1);
    expect(replies[0].data()).toMatchObject({
      userText: "look here", needsReservation: true, highlights: [{ label: "terrain-button", op: "focus" }],
      sourceMessageId: "u1",
    });
    expect(replies[0].get("historyOnly")).toBeUndefined();
    expect((await parentRef.collection("server").doc(`reply-${replies[0].id}`).get()).data())
      .toEqual({ requestId: "req_1" });
    expect((await parentRef.collection("server").doc("request").get()).data()).toEqual({ body: "saved" });
    expect((await parentRef.get()).get("status")).toBe("idle");
  });

  it("deletes a server doc returned as null and marks a history-only reply", async () => {
    const { conversation, parentRef, send } = await setup();
    await parentRef.collection("server").doc("request").set({ body: "old" });
    const fake = fakeProvider(async () => ({
      reply: { userText: "earlier", historyOnly: true }, state: {}, serverDocs: { request: null },
    }));

    await handleMessageCreate(await send("u1"), conversation, depsFor({ fake: fake.provider }));

    expect((await parentRef.collection("server").doc("request").get()).exists).toBe(false);
    const replies = await docsOfKind(parentRef.collection("messages"), "assistant");
    expect(replies[0].get("historyOnly")).toBe(true);
  });

  it("marks the turn pending while it runs and clears the delivery in the reply's commit", async () => {
    const { conversation, parentRef, send } = await setup();
    let during: any;
    const fake = fakeProvider(async turn => {
      await turn.markPending("req_9");
      during = (await parentRef.get()).data();
      return { reply: { userText: "done" }, state: {} };
    });

    await handleMessageCreate(await send("u1"), conversation, depsFor({ fake: fake.provider }));

    expect(during.delivery).toMatchObject({ messageId: "u1", state: "unknown", code: "REQUEST_PENDING", requestId: "req_9" });
    expect(typeof during.delivery.id).toBe("string");
    const after = (await parentRef.get()).data() as any;
    expect(after.delivery).toBeUndefined();
    expect(after.status).toBe("idle");
  });

  it.each([
    ["an uncoded error", () => new Error("write failed")],
    ["a permanent error", () => new PermanentUnitError("bad unit", "INTERNAL_ERROR")],
  ] as Array<[string, () => Error]>)("records %s after the turn was sent as unknown, never as a plain error", async (_, error) => {
    const { conversation, parentRef, messagesCol, send } = await setup();
    const fake = fakeProvider(async turn => {
      await turn.markPending("req_9");
      throw error();
    });

    await handleMessageCreate(await send("u1"), conversation, depsFor({ fake: fake.provider }));

    const parent = (await parentRef.get()).data() as any;
    expect(parent.delivery).toMatchObject({ messageId: "u1", state: "unknown", code: "DELIVERY_UNCONFIRMED", requestId: "req_9" });
    expect(parent.status).toBe("error");
    expect(parent.errorCode).toBeUndefined();
    expect(parent.lastProcessedMessageId).toBeUndefined();
    const notices = await docsOfKind(messagesCol, "delivery");
    expect(notices.map(d => d.get("code"))).toEqual(["DELIVERY_UNCONFIRMED"]);
  });

  it("leaves an error before the turn was sent a plain PROVIDER_ERROR with no delivery", async () => {
    const { conversation, parentRef, messagesCol, send } = await setup();
    const fake = fakeProvider(async () => {
      throw new Error("activity fetch failed");
    });

    await expect(handleMessageCreate(await send("u1"), conversation, depsFor({ fake: fake.provider })))
      .rejects.toMatchObject({ code: "PROVIDER_ERROR" });

    const parent = (await parentRef.get()).data() as any;
    expect(parent).toMatchObject({ status: "error", errorCode: "PROVIDER_ERROR" });
    expect(parent.delivery).toBeUndefined();
    expect(await docsOfKind(messagesCol, "delivery")).toHaveLength(0);
  });

  it("records a delivery failure, holds the queue behind it and keeps the status error", async () => {
    const { conversation, parentRef, messagesCol, send } = await setup();
    const fake = fakeProvider(async () => {
      throw new DeliveryFailure("retryable", "REQUEST_FAILED", "req_1");
    });
    const deps = depsFor({ fake: fake.provider });

    await handleMessageCreate(await send("u1"), conversation, deps);

    const parent = (await parentRef.get()).data() as any;
    expect(parent.delivery).toMatchObject({ messageId: "u1", state: "retryable", code: "REQUEST_FAILED", requestId: "req_1" });
    expect(parent.status).toBe("error");
    expect(parent.errorCode).toBeUndefined();
    expect(parent.lockedAt).toBeUndefined();
    expect(parent.lastProcessedMessageId).toBeUndefined();
    const notices = await docsOfKind(messagesCol, "delivery");
    expect(notices.map(d => d.id)).toEqual([`delivery-${parent.delivery.id}`]);
    expect(notices[0].data()).toMatchObject({
      notice: "retryable", sourceMessageId: "u1", code: "REQUEST_FAILED", resolved: false,
      activityId: FAKE_ACTIVITY, pageId: 51, resource_link_id: conversation.offeringId,
    });
    expect(fake.turns).toHaveLength(1);

    await handleMessageCreate(await send("u2"), conversation, deps);

    expect(fake.turns).toHaveLength(1);
    expect(await docsOfKind(messagesCol, "assistant")).toHaveLength(0);
    const held = (await parentRef.get()).data() as any;
    expect(held.status).toBe("error");
    expect(held.lockedAt).toBeUndefined();
    expect(held.delivery.id).toBe(parent.delivery.id);
    expect(await docsOfKind(messagesCol, "delivery")).toHaveLength(1);
  });

  it("turns a delivery a dead drain left pending into an unconfirmed failure without calling the provider", async () => {
    const { conversation, parentRef, messagesCol, ownerFields, send } = await setup();
    const u1 = await send("u1");
    await parentRef.set({
      ...ownerFields, status: "generating", lockedAt: ts(Date.now() - 10 * 60 * 1000),
      delivery: { id: "d-old", messageId: "u1", state: "unknown", code: "REQUEST_PENDING", requestId: "req_7" },
    });
    const fake = fakeProvider();

    await handleMessageCreate(u1, conversation, depsFor({ fake: fake.provider }));

    expect(fake.turns).toHaveLength(0);
    const parent = (await parentRef.get()).data() as any;
    expect(parent.delivery).toMatchObject({ messageId: "u1", state: "unknown", code: "DELIVERY_UNCONFIRMED", requestId: "req_7" });
    expect(parent.delivery.id).not.toBe("d-old");
    expect(parent.status).toBe("error");
    expect(parent.lockedAt).toBeUndefined();
    const notices = await docsOfKind(messagesCol, "delivery");
    expect(notices).toHaveLength(1);
    expect(notices[0].data()).toMatchObject({ notice: "unknown", code: "DELIVERY_UNCONFIRMED", sourceMessageId: "u1" });
  });

  it("names the saved request's id on the unconfirmed failure when the pending delivery has none", async () => {
    const { conversation, parentRef, ownerFields, send } = await setup();
    const u1 = await send("u1");
    await parentRef.set({
      ...ownerFields, status: "generating", lockedAt: ts(Date.now() - 10 * 60 * 1000),
      delivery: { id: "d-old", messageId: "u1", state: "unknown", code: "REQUEST_PENDING" },
    });
    await parentRef.collection("server").doc("request").set({ requestId: "req_saved" });

    await handleMessageCreate(u1, conversation, depsFor({ fake: fakeProvider().provider }));

    const parent = (await parentRef.get()).data() as any;
    expect(parent.delivery).toMatchObject({ code: "DELIVERY_UNCONFIRMED", requestId: "req_saved" });
  });

  it("clears a pending delivery whose message is gone and drains the queue", async () => {
    const { conversation, parentRef, messagesCol, ownerFields, send } = await setup();
    const u2 = await send("u2");
    await parentRef.set({
      ...ownerFields, status: "generating", lockedAt: ts(Date.now() - 10 * 60 * 1000),
      delivery: { id: "d-old", messageId: "gone", state: "unknown", code: "REQUEST_PENDING" },
    });
    const fake = fakeProvider();

    await handleMessageCreate(u2, conversation, depsFor({ fake: fake.provider }));

    expect(fake.turns).toHaveLength(1);
    const parent = (await parentRef.get()).data() as any;
    expect(parent.delivery).toBeUndefined();
    expect(parent.status).toBe("idle");
    expect(await docsOfKind(messagesCol, "delivery")).toHaveLength(0);
  });

  it("resolves the notice a recovered turn names", async () => {
    const { conversation, messagesCol, send } = await setup();
    await messagesCol.doc("delivery-d1").set({ kind: "delivery", notice: "retryable", resolved: false });
    const fake = fakeProvider(async () => ({
      reply: { userText: "recovered" }, state: {}, resolvesNotice: { noticeId: "delivery-d1", resolution: "recovered" },
    }));

    await handleMessageCreate(await send("u1"), conversation, depsFor({ fake: fake.provider }));

    expect((await messagesCol.doc("delivery-d1").get()).data())
      .toMatchObject({ notice: "retryable", resolved: true, resolution: "recovered" });
  });

  it("still commits the reply when the notice it resolves does not exist", async () => {
    const { conversation, messagesCol, send } = await setup();
    const fake = fakeProvider(async () => ({
      reply: { userText: "recovered" }, state: {}, resolvesNotice: { noticeId: "delivery-missing", resolution: "recovered" },
    }));

    await handleMessageCreate(await send("u1"), conversation, depsFor({ fake: fake.provider }));

    expect(await docsOfKind(messagesCol, "assistant")).toHaveLength(1);
    expect((await messagesCol.doc("delivery-missing").get()).exists).toBe(false);
  });

  it("keeps each provider's state across a switch to another provider and back", async () => {
    const { conversation, parentRef, send } = await setup();
    const fake = fakeProvider(async () => ({ reply: { userText: "fl" }, state: { fl: fake.turns.length } }));
    const openai = fakeProvider(async () => ({ reply: { userText: "oa" }, state: { oa: openai.turns.length } }));
    const deps = depsFor({ fake: fake.provider, openai: openai.provider });

    await handleMessageCreate(await send("u1", OTHER_ACTIVITY), conversation, deps);
    await handleMessageCreate(await send("u2", FAKE_ACTIVITY), conversation, deps);
    await handleMessageCreate(await send("u3", OTHER_ACTIVITY), conversation, deps);
    await handleMessageCreate(await send("u4", FAKE_ACTIVITY), conversation, deps);

    expect(openai.turns.map(t => t.state)).toEqual([{}, { oa: 1 }]);
    expect(fake.turns.map(t => t.state)).toEqual([{}, { fl: 1 }]);
    const session = (await parentRef.collection("server").doc("session").get()).data() as any;
    expect(session).toMatchObject({ provider: "fake", assistantId: "entry-fake" });
    expect(session.providerEntries).toEqual({ openai: null, fake: "entry-fake" });
  });

  it("continues only the last turn's provider state on a session with no providerEntries", async () => {
    const { conversation, parentRef, send } = await setup();
    await parentRef.collection("server").doc("session").set({
      provider: "openai", assistantId: null, providerState: { openai: { earlier: true }, fake: { earlier: true } },
    });
    const fake = fakeProvider(async () => ({ reply: { userText: "fl" }, state: { fl: 1 } }));
    const openai = fakeProvider(async () => ({ reply: { userText: "oa" }, state: { oa: 1 } }));
    const deps = depsFor({ fake: fake.provider, openai: openai.provider });

    await handleMessageCreate(await send("u1", OTHER_ACTIVITY), conversation, deps);
    await handleMessageCreate(await send("u2", FAKE_ACTIVITY), conversation, deps);

    expect(openai.turns.map(t => t.state)).toEqual([{ earlier: true }]);
    expect(fake.turns.map(t => t.state)).toEqual([{}]);
  });

  it("starts a new provider conversation when the entry changes on the same provider", async () => {
    const { conversation, parentRef, send } = await setup();
    let calls = 0;
    const fake = fakeProvider(async () => ({ reply: { userText: "fl" }, state: { n: ++calls } }));
    const deps = depsFor({ fake: fake.provider });

    await handleMessageCreate(await send("u1", FAKE_ACTIVITY), conversation, deps);
    await handleMessageCreate(await send("u2", FAKE_ACTIVITY), conversation, deps);
    await handleMessageCreate(await send("u3", SECOND_FAKE_ACTIVITY), conversation, deps);

    expect(fake.turns.map(t => t.state)).toEqual([{}, { n: 1 }, {}]);
    expect((await parentRef.collection("server").doc("session").get()).get("assistantId")).toBe("entry-fake-2");
  });

  describe("routes a recovery control to the provider that wrote the delivery it names", () => {
    it.each([
      ["an OpenAI page's reply, then a failed turn on a fake-provider page", OTHER_ACTIVITY, FAKE_ACTIVITY, "fake"],
      ["a fake-provider page's reply, then a failed turn on an OpenAI page", FAKE_ACTIVITY, OTHER_ACTIVITY, "openai"],
    ] as Array<[string, number, number, "fake" | "openai"]>)("after %s", async (_, firstActivity, failedActivity, failedProvider) => {
      const { conversation, parentRef, send, recoverDelivery } = await setup();
      const providers = { fake: recoveringProvider(), openai: recoveringProvider() };
      const deps = depsFor({ fake: providers.fake.provider, openai: providers.openai.provider });

      await handleMessageCreate(await send("u1", firstActivity), conversation, deps);
      providers[failedProvider].state.failNext = true;
      await handleMessageCreate(await send("u2", failedActivity), conversation, deps);

      const parent = (await parentRef.get()).data() as any;
      expect(parent.delivery).toMatchObject({ messageId: "u2", state: "retryable" });
      expect(Object.keys(parent.delivery).sort()).toEqual(["code", "id", "messageId", "requestId", "state"]);
      expect(parent.deliveryProvider).toBeUndefined();
      const session = (await parentRef.collection("server").doc("session").get()).data() as any;
      expect(session.provider).not.toBe(failedProvider);
      expect(session.deliveryProvider).toEqual({ deliveryId: parent.delivery.id, provider: failedProvider });

      const control = await recoverDelivery("r1", parent.delivery.id);
      await handleMessageCreate(control, conversation, deps);

      const other = failedProvider === "fake" ? "openai" : "fake";
      expect(providers[failedProvider].recoveries.map(r => r.control.id)).toEqual(["r1"]);
      expect(providers[other].recoveries).toHaveLength(0);
      expect((await control.ref.get()).get("disposition")).toBe("accepted");
    });

    it("keeps the recorded provider when a dead drain's pending delivery becomes unconfirmed", async () => {
      const { conversation, parentRef, ownerFields, send, recoverDelivery } = await setup();
      const u1 = await send("u1");
      await parentRef.set({
        ...ownerFields, status: "generating", lockedAt: ts(Date.now() - 10 * 60 * 1000),
        delivery: { id: "d-old", messageId: "u1", state: "unknown", code: "REQUEST_PENDING", requestId: "req_7" },
      });
      await parentRef.collection("server").doc("session").set({
        provider: "openai", deliveryProvider: { deliveryId: "d-old", provider: "fake" },
      });
      const providers = { fake: recoveringProvider(), openai: recoveringProvider() };
      const deps = depsFor({ fake: providers.fake.provider, openai: providers.openai.provider });

      await handleMessageCreate(u1, conversation, deps);
      const delivery = (await parentRef.get()).get("delivery");
      expect(delivery).toMatchObject({ code: "DELIVERY_UNCONFIRMED" });
      expect((await parentRef.collection("server").doc("session").get()).get("deliveryProvider"))
        .toEqual({ deliveryId: delivery.id, provider: "fake" });

      await handleMessageCreate(await recoverDelivery("r1", delivery.id), conversation, deps);

      expect(providers.fake.recoveries).toHaveLength(1);
      expect(providers.openai.recoveries).toHaveLength(0);
    });

    it("consumes a control naming a delivery other than the recorded one, calling no provider", async () => {
      const { conversation, parentRef, ownerFields, recoverDelivery } = await setup();
      await parentRef.set({
        ...ownerFields, status: "error",
        delivery: { id: "d-new", messageId: "u1", state: "retryable", code: "REQUEST_FAILED" },
      });
      await parentRef.collection("server").doc("session").set({
        provider: "fake", deliveryProvider: { deliveryId: "d-new", provider: "fake" },
      });
      const fake = recoveringProvider();

      const control = await recoverDelivery("r1", "d-other");
      await handleMessageCreate(control, conversation, depsFor({ fake: fake.provider }));

      expect(fake.recoveries).toHaveLength(0);
      expect((await control.ref.get()).get("disposition")).toBe("stale_or_invalid");
      expect((await parentRef.get()).get("delivery")).toMatchObject({ id: "d-new" });
    });

    it("sends a control for a delivery with no recorded provider to the session's provider", async () => {
      const { conversation, parentRef, ownerFields, recoverDelivery } = await setup();
      await parentRef.set({
        ...ownerFields, status: "error",
        delivery: { id: "d-legacy", messageId: "u1", state: "retryable", code: "REQUEST_FAILED" },
      });
      await parentRef.collection("server").doc("session").set({ provider: "fake" });
      const providers = { fake: recoveringProvider(), openai: recoveringProvider() };

      await handleMessageCreate(await recoverDelivery("r1", "d-legacy"), conversation,
        depsFor({ fake: providers.fake.provider, openai: providers.openai.provider }));

      expect(providers.fake.recoveries).toHaveLength(1);
      expect(providers.openai.recoveries).toHaveLength(0);
      expect((await parentRef.get()).get("delivery")).toBeUndefined();
    });
  });
  it("gives each entry its own state within one drain", async () => {
    const { conversation, parentRef, send } = await setup();
    let calls = 0;
    const fake = fakeProvider(async () => ({ reply: { userText: "fl" }, state: { n: ++calls } }));
    const deps = depsFor({ fake: fake.provider });
    await handleMessageCreate(await send("u0", FAKE_ACTIVITY), conversation, deps);

    const u1 = await send("u1", SECOND_FAKE_ACTIVITY);
    await send("u2", FAKE_ACTIVITY);
    await handleMessageCreate(u1, conversation, deps);

    expect(fake.turns.map(t => t.state)).toEqual([{}, {}, {}]);
    expect((await parentRef.collection("server").doc("session").get()).get("providerEntries"))
      .toEqual({ fake: "entry-fake" });
  });

  it("records a pending turn whose reply cannot be saved as unconfirmed", async () => {
    const { conversation, parentRef, messagesCol, send } = await setup();
    const fake = fakeProvider(async turn => {
      await turn.markPending("req_9");
      return { reply: { userText: "lost" }, state: {}, replyRecord: { unsaveable: undefined } };
    });

    await handleMessageCreate(await send("u1"), conversation, depsFor({ fake: fake.provider }));

    const parent = (await parentRef.get()).data() as any;
    expect(parent.delivery).toMatchObject({ messageId: "u1", state: "unknown", code: "DELIVERY_UNCONFIRMED", requestId: "req_9" });
    expect(await docsOfKind(messagesCol, "delivery")).toHaveLength(1);
    expect(await docsOfKind(messagesCol, "assistant")).toHaveLength(0);
  });

  it("hands a long run of log units to a wake instead of failing the conversation", async () => {
    const { conversation, parentRef, messagesCol, ownerFields, send } = await setup();
    const fake = fakeProvider(async turn => ({ reply: turn.unit.kind === "log" ? null : { userText: "ok" }, state: {} }));
    const batch = db.batch();
    for (let i = 0; i < 101; i++) {
      batch.set(messagesCol.doc(`l${String(i).padStart(3, "0")}`), {
        ...ownerFields, kind: "log", event: "e", createdAt: ts(BASE - 1000 + i), activityId: FAKE_ACTIVITY,
        pageId: 51 + (i % 2), pageVisitId: "pv-1", activityUrl: `${AUTHORING}/api/v1/activities/${FAKE_ACTIVITY}.json`,
      });
    }
    await batch.commit();
    await send("u1");

    await handleMessageCreate(await messagesCol.doc("l000").get(), conversation, depsFor({ fake: fake.provider }));

    expect(fake.turns).toHaveLength(100);
    expect((await parentRef.get()).get("status")).not.toBe("error");
    const wakes = (await db.collection(WAKE_COLLECTION).get()).docs
      .filter(w => w.get("conversation.uid") === conversation.uid);
    expect(wakes).toHaveLength(1);
  });

  it("leaves a wake for a recovery doc that finds the conversation locked", async () => {
    const { conversation, parentRef, ownerFields, recoverDelivery } = await setup();
    await parentRef.set({ ...ownerFields, status: "generating", lockedAt: ts(Date.now()) });
    const fake = fakeProvider();

    await handleMessageCreate(await recoverDelivery("r1", "d1"), conversation, depsFor({ fake: fake.provider }));

    const wakes = (await db.collection(WAKE_COLLECTION).get()).docs
      .filter(w => w.get("conversation.uid") === conversation.uid);
    expect(wakes).toHaveLength(1);
    expect(fake.turns).toHaveLength(0);
  });
  it("resends a retried message through the provider that sent it after its entry is removed", async () => {
    const { conversation, parentRef, send, recoverDelivery } = await setup();
    const providers = { fake: recoveringProvider(), openai: fakeProvider() };
    const deps = depsFor({ fake: providers.fake.provider, openai: providers.openai.provider });
    providers.fake.state.failNext = true;
    await handleMessageCreate(await send("u1"), conversation, deps);
    const failed = (await parentRef.get()).get("delivery");
    expect(failed).toMatchObject({ messageId: "u1", state: "retryable" });

    const removed = { ...deps, loadAssistants: async () => indexAssistants(undefined) };
    await handleMessageCreate(await recoverDelivery("r1", failed.id), conversation, removed);

    expect(providers.fake.recoveries).toHaveLength(1);
    expect(providers.openai.turns).toHaveLength(0);
    expect((await parentRef.get()).get("lastProcessedMessageId")).toBe("u1");
    expect((await parentRef.collection("server").doc("session").get()).get("resend")).toBeUndefined();
  });

  it("keeps a null entry id, and the state saved under it, when a retried message's entry is removed", async () => {
    const { conversation, parentRef, send, recoverDelivery } = await setup();
    const states: Array<Record<string, unknown>> = [];
    const fake = recoveringProvider();
    const process = fake.provider.processTurn;
    fake.provider.processTurn = async turn => {
      states.push(turn.state);
      return process(turn);
    };
    const deps = depsFor({ fake: fake.provider, openai: fakeProvider().provider });
    fake.state.failNext = true;
    await handleMessageCreate(await send("u1"), conversation, deps);
    const failed = (await parentRef.get()).get("delivery");
    const sessionDoc = parentRef.collection("server").doc("session");
    await sessionDoc.set({ providerEntries: { fake: null }, providerState: { fake: { marker: "kept" } } }, { merge: true });

    const removed = { ...deps, loadAssistants: async () => indexAssistants(undefined) };
    await handleMessageCreate(await recoverDelivery("r1", failed.id), conversation, removed);

    expect(states).toHaveLength(2);
    expect(states[1]).toEqual({ marker: "kept" });
    const session = (await sessionDoc.get()).data() as any;
    expect(session.assistantId).toBeNull();
    expect(session.providerEntries.fake).toBeNull();
  });
});
