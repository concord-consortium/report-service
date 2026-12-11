/**
 * @jest-environment node
 */
// Self-skips without FIRESTORE_EMULATOR_HOST; run under
//   firebase emulators:exec --only firestore --project report-service-dev "npx jest --runInBand src/chat"
import * as admin from "firebase-admin";

import { indexAssistants } from "./assistants";
import { learnerConversation } from "./conversation";
import { HandlerDeps, handleMessageCreate } from "./handle-create";
import {
  ChatTurn, RecoveryDisposition, RecoveryRequest, RecoveryResult, TutorProvider, createProviderRegistry,
} from "./provider";
import { PermanentUnitError } from "./permanent-error";
import { consumeControl } from "./recovery";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

// The first emulator round trip of a run can take several seconds.
jest.setTimeout(20000);

const owner = {
  platform_id: "https://portal.concord.org", platform_user_id: "1234", context_id: "class-a", resource_link_id: "77",
};
const ts = (ms: number) => admin.firestore.Timestamp.fromMillis(ms);
const BASE = 1_700_000_000_000;

// A provider that counts its calls, and lists them in order as `order`; `recover` decides the recovery result.
const countingProvider = (recover: () => RecoveryResult = () => ({ disposition: "stale_or_invalid" })) => {
  const calls = { turns: [] as ChatTurn[], recoveries: [] as RecoveryRequest[], order: [] as string[][] };
  const provider: TutorProvider = {
    processTurn: async (turn) => {
      calls.turns.push(turn);
      calls.order.push(["turn", turn.unit.docs[0].id]);
      return { reply: { userText: "answer" }, state: {} };
    },
    recover: async (req) => {
      calls.recoveries.push(req);
      calls.order.push(["recover", req.control.id]);
      return recover();
    },
  };
  return { provider, calls };
};

describeEmu("recovery controls [emulator]", () => {
  let db: admin.firestore.Firestore;
  let n = 0;

  beforeAll(() => {
    if (!admin.apps.length) {
      admin.initializeApp({ projectId: "report-service-dev" });
    }
    db = admin.firestore();
  });

  const setup = async (parentExtra: Record<string, any> = { status: "idle" }) => {
    const uid = `recovery-uid-${n++}`;
    const conversation = learnerConversation({ source: "s", uid, offeringId: "77" });
    const parentRef = db.doc(conversation.parentPath);
    await parentRef.set({ ...owner, lastProcessedMessageId: "none", ...parentExtra });
    return { uid, conversation, parentRef, messagesCol: parentRef.collection("messages") };
  };
  const depsFor = (providers: Record<string, () => TutorProvider>): HandlerDeps => ({
    providers: () => createProviderRegistry(providers),
    loadAssistants: async () => indexAssistants(undefined),
  });
  const control = (over: Record<string, any> = {}) => ({
    ...owner, kind: "recovery", action: "retry", recoveryId: "rec-1", createdAt: ts(BASE + 10),
    activityId: 1, pageId: 11, pageVisitId: "pv", ...over,
  });
  const create = async (messagesCol: admin.firestore.CollectionReference, id: string, data: any) => {
    await messagesCol.doc(id).set(data);
    return messagesCol.doc(id).get();
  };

  it("hands a control to the session's provider once and leaves the parent as it was", async () => {
    const { conversation, parentRef, messagesCol } = await setup();
    await parentRef.collection("server").doc("session").set({ provider: "openai" });
    const before = (await parentRef.get()).data() as any;
    const openai = countingProvider();
    const snap = await create(messagesCol, "c1", control());

    await handleMessageCreate(snap, conversation, depsFor({ openai: () => openai.provider }));

    const consumed = (await messagesCol.doc("c1").get()).data() as any;
    expect(consumed.disposition).toBe("stale_or_invalid");
    expect(consumed.processedAt).toBeDefined();
    expect(openai.calls.recoveries).toHaveLength(1);
    const after = (await parentRef.get()).data() as any;
    const { status: s0, lockedAt: l0, ...restBefore } = before;
    const { status: s1, lockedAt: l1, ...restAfter } = after;
    expect(restAfter).toEqual(restBefore);
    expect(after.status).toBe("idle");
    expect(after.lockedAt).toBeUndefined();
  });

  const recoveryOutcomes: Array<[string, RecoveryDisposition, "error" | "idle"]> = [
    ["keeps the parent's error when the provider rejects the control", "stale_or_invalid", "error"],
    ["clears the parent's error when the provider accepts the control", "accepted", "idle"],
  ];
  it.each(recoveryOutcomes)("%s", async (_label, disposition, status) => {
    const { conversation, parentRef, messagesCol } = await setup({
      status: "error", error: "provider failed", errorCode: "PROVIDER_ERROR",
    });
    await parentRef.collection("server").doc("session").set({ provider: "openai" });
    const openai = countingProvider(() => ({ disposition }));
    const snap = await create(messagesCol, "c1", control());

    await handleMessageCreate(snap, conversation, depsFor({ openai: () => openai.provider }));

    expect(openai.calls.recoveries).toHaveLength(1);
    const after = (await parentRef.get()).data() as any;
    expect(after.status).toBe(status);
    expect(after.errorCode).toBe(status === "error" ? "PROVIDER_ERROR" : undefined);
    expect(after.lockedAt).toBeUndefined();
  });

  it("drains a user doc queued before the control, then the control", async () => {
    const { conversation, messagesCol } = await setup({ status: "idle" });
    await messagesCol.doc("u1").set({
      ...owner, kind: "user", text: "q", createdAt: ts(BASE + 1), activityId: 1, pageId: 11, pageVisitId: "pv",
      activityUrl: "https://authoring.concord.org/api/v1/activities/1.json",
    });
    const openai = countingProvider();
    const snap = await create(messagesCol, "c1", control());

    await handleMessageCreate(snap, conversation, depsFor({ openai: () => openai.provider }));

    expect(openai.calls.order).toEqual([["turn", "u1"], ["recover", "c1"]]);
    const replies = await messagesCol.where("kind", "==", "assistant").get();
    expect(replies.docs.map(d => d.get("sourceMessageId"))).toEqual(["u1"]);
    expect((await messagesCol.doc("c1").get()).get("disposition")).toBe("stale_or_invalid");
  });

  it("calls recover once when the control's create event is delivered twice", async () => {
    const { conversation, messagesCol } = await setup();
    const openai = countingProvider(() => ({ disposition: "accepted" }));
    const snap = await create(messagesCol, "c1", control());

    await handleMessageCreate(snap, conversation, depsFor({ openai: () => openai.provider }));
    await handleMessageCreate(snap, conversation, depsFor({ openai: () => openai.provider }));

    expect(openai.calls.recoveries).toHaveLength(1);
    expect((await messagesCol.doc("c1").get()).get("disposition")).toBe("accepted");
  });

  it("consumes a control written during another doc's turn, in the drain that holds the lock", async () => {
    const { conversation, messagesCol } = await setup();
    const openai = countingProvider();
    const inner = openai.provider.processTurn;
    openai.provider.processTurn = async (turn) => {
      await messagesCol.doc("c1").set(control({ createdAt: ts(BASE + 20) }));
      return inner(turn);
    };
    const user = await create(messagesCol, "u1", {
      ...owner, kind: "user", text: "q", createdAt: ts(BASE + 1), activityId: 1, pageId: 11, pageVisitId: "pv",
      activityUrl: "https://authoring.concord.org/api/v1/activities/1.json",
    });

    await handleMessageCreate(user, conversation, depsFor({ openai: () => openai.provider }));

    expect(openai.calls.recoveries.map(r => r.control.id)).toEqual(["c1"]);
    expect((await messagesCol.doc("c1").get()).get("processedAt")).toBeDefined();
  });

  it("consumes a control stale_or_invalid when recover fails permanently", async () => {
    const { conversation, parentRef, messagesCol } = await setup();
    const failing = countingProvider(() => { throw new PermanentUnitError("bad control", "INTERNAL_ERROR"); });
    const snap = await create(messagesCol, "c1", control());

    await handleMessageCreate(snap, conversation, depsFor({ openai: () => failing.provider }));

    expect((await messagesCol.doc("c1").get()).get("disposition")).toBe("stale_or_invalid");
    expect((await parentRef.get()).get("status")).toBe("idle");
  });

  it("consumes a control only once", async () => {
    const { messagesCol } = await setup();
    const snap = await create(messagesCol, "c1", control());
    expect(await consumeControl(snap, "accepted")).toBe(true);
    const first = (await messagesCol.doc("c1").get()).get("processedAt");
    expect(await consumeControl(snap, "stale_or_invalid")).toBe(false);
    const after = (await messagesCol.doc("c1").get()).data() as any;
    expect(after.processedAt.isEqual(first)).toBe(true);
    expect(after.disposition).toBe("accepted");
  });

  it("consumes another owner's control stale_or_invalid without the lock or a provider", async () => {
    const { conversation, parentRef, messagesCol } = await setup({ status: "error", lockedAt: ts(BASE) });
    const openai = countingProvider();
    const snap = await create(messagesCol, "c1", control({ platform_user_id: "9999" }));

    await handleMessageCreate(snap, conversation, depsFor({ openai: () => openai.provider }));

    expect((await messagesCol.doc("c1").get()).get("disposition")).toBe("stale_or_invalid");
    expect(openai.calls.recoveries).toHaveLength(0);
    const after = (await parentRef.get()).data() as any;
    expect(after.status).toBe("error");
    expect(after.lockedAt.isEqual(ts(BASE))).toBe(true);
  });

  it("saves an accepting provider's session and learner state, keeping other providers' state", async () => {
    const { uid, conversation, parentRef, messagesCol } = await setup();
    await parentRef.collection("server").doc("session").set({ provider: "fake", providerState: { openai: { x: 1 } } });
    const fake = countingProvider(() => ({ disposition: "accepted", state: { n: 1 }, learnerState: { s: 2 } }));
    const snap = await create(messagesCol, "c1", control());

    await handleMessageCreate(snap, conversation, depsFor({ fake: () => fake.provider }));

    expect((await messagesCol.doc("c1").get()).get("disposition")).toBe("accepted");
    const session = (await parentRef.collection("server").doc("session").get()).data() as any;
    expect(session.providerState).toEqual({ openai: { x: 1 }, fake: { n: 1 } });
    const classDoc = (await db.doc(`sources/s/chats/${uid}/classes/class-a`).get()).data() as any;
    expect(classDoc.providerState.fake).toEqual({ s: 2 });
    expect(fake.calls.recoveries[0].learner?.learnerId).toBe(classDoc.learnerId);
  });

  it("starts no work on a control while another invocation holds the lock", async () => {
    const lockedAt = admin.firestore.Timestamp.now();
    const { conversation, parentRef, messagesCol } = await setup({ status: "generating", lockedAt });
    const openai = countingProvider();
    const snap = await create(messagesCol, "c1", control());

    await handleMessageCreate(snap, conversation, depsFor({ openai: () => openai.provider }));

    const after = (await messagesCol.doc("c1").get()).data() as any;
    expect(after.processedAt).toBeUndefined();
    expect(after.disposition).toBeUndefined();
    expect(openai.calls.recoveries).toHaveLength(0);
    const parent = (await parentRef.get()).data() as any;
    expect(parent.status).toBe("generating");
    expect(parent.lockedAt.isEqual(lockedAt)).toBe(true);
  });

  it("records a throw from recover as PROVIDER_ERROR and leaves the control for the next trigger", async () => {
    const { conversation, parentRef, messagesCol } = await setup();
    const failing = countingProvider(() => { throw new Error("boom"); });
    const snap = await create(messagesCol, "c1", control());

    await expect(handleMessageCreate(snap, conversation, depsFor({ openai: () => failing.provider })))
      .rejects.toThrow("boom");

    expect((await parentRef.get()).data()).toMatchObject({ status: "error", errorCode: "PROVIDER_ERROR" });
    expect((await messagesCol.doc("c1").get()).get("processedAt")).toBeUndefined();
  });

  it("consumes a control stale_or_invalid when the session's provider is not registered", async () => {
    const { conversation, parentRef, messagesCol } = await setup();
    await parentRef.collection("server").doc("session").set({ provider: "foreverlearning" });
    const openai = countingProvider();
    const snap = await create(messagesCol, "c1", control());

    await handleMessageCreate(snap, conversation, depsFor({ openai: () => openai.provider }));

    expect((await messagesCol.doc("c1").get()).get("disposition")).toBe("stale_or_invalid");
    expect(openai.calls.recoveries).toHaveLength(0);
  });

  it("ignores a learner doc naming another offering, before the lock", async () => {
    const uid = `recovery-uid-${n++}`;
    const conversation = learnerConversation({ source: "s", uid, offeringId: "77" });
    const messagesCol = db.doc(conversation.parentPath).collection("messages");
    const openai = countingProvider();
    const snap = await create(messagesCol, "u1", {
      ...owner, resource_link_id: "78", kind: "user", text: "q", createdAt: ts(BASE), activityId: 1, pageId: 11,
      pageVisitId: "pv", activityUrl: "https://authoring.concord.org/api/v1/activities/1.json",
    });

    expect(await handleMessageCreate(snap, conversation, depsFor({ openai: () => openai.provider }))).toBeNull();
    expect((await db.doc(conversation.parentPath).get()).exists).toBe(false);
    expect(openai.calls.turns).toHaveLength(0);
    expect(openai.calls.recoveries).toHaveLength(0);
  });

  it("starts no work for a receipt", async () => {
    const uid = `recovery-uid-${n++}`;
    const conversation = learnerConversation({ source: "s", uid, offeringId: "77" });
    const messagesCol = db.doc(conversation.parentPath).collection("messages");
    const openai = countingProvider();
    const snap = await create(messagesCol, "r1", {
      ...owner, kind: "receipt", createdAt: ts(BASE), sourceMessageId: "m1", component: "message", stepId: "",
      status: "rendered", activityId: 1, pageId: 11, pageVisitId: "pv",
    });

    expect(await handleMessageCreate(snap, conversation, depsFor({ openai: () => openai.provider }))).toBeNull();
    expect((await db.doc(conversation.parentPath).get()).exists).toBe(false);
    expect(openai.calls.turns).toHaveLength(0);
    expect(openai.calls.recoveries).toHaveLength(0);
  });
});
