/**
 * @jest-environment node
 */
// Self-skips without FIRESTORE_EMULATOR_HOST; run under
//   firebase emulators:exec --only firestore --project report-service-dev "npx jest --runInBand src/chat"
import * as admin from "firebase-admin";

import { indexAssistants } from "./assistants";
import { learnerConversation, legacyConversation } from "./conversation";
import { WAKE_COLLECTION } from "./drain";
import { HandlerDeps, handleMessageCreate, handleWake } from "./handle-create";
import { PermanentUnitError } from "./permanent-error";
import { ChatTurn, TutorProvider, createProviderRegistry, noDeliveryRecovery } from "./provider";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

// The first emulator round trip of a run can take several seconds.
jest.setTimeout(20000);

const RUN_KEY = "turn-cap-run-0123456789";
const ts = (ms: number) => admin.firestore.Timestamp.fromMillis(ms);
const BASE = 1_700_000_000_000;

const stubProvider = (maxTurnsPerDrain?: number, failOn?: string) => {
  const calls: string[][] = [];
  const provider: TutorProvider = {
    maxTurnsPerDrain,
    recover: noDeliveryRecovery,
    processTurn: async (turn: ChatTurn) => {
      calls.push(turn.unit.docs.map(d => d.id));
      if (turn.unit.docs[0].id === failOn) {
        throw new PermanentUnitError(`stub refuses ${failOn}`);
      }
      return { reply: turn.unit.kind === "user" ? { userText: `re ${turn.unit.docs[0].id}` } : null, state: {} };
    },
  };
  return { provider, calls };
};

describeEmu("per-provider turn cap and the wake trigger [emulator]", () => {
  let db: admin.firestore.Firestore;
  let n = 0;

  beforeAll(() => {
    if (!admin.apps.length) {
      admin.initializeApp({ projectId: "report-service-dev" });
    }
    db = admin.firestore();
  });

  const setup = async (docs: Array<[string, string]>) => {
    const i = n++;
    const conversation = legacyConversation(
      { source: "turn-cap", key: RUN_KEY, activityId: `act-${i}`, pageId: `page-${i}` }, { run_key: RUN_KEY });
    const parentRef = db.doc(conversation.parentPath);
    const messagesCol = parentRef.collection("messages");
    let at = BASE;
    for (const [id, kind] of docs) {
      at += 1;
      await messagesCol.doc(id).set(kind === "user"
        ? { kind, text: id, createdAt: ts(at), run_key: RUN_KEY }
        : { kind, action: "change", createdAt: ts(at), run_key: RUN_KEY });
    }
    return { conversation, parentRef, messagesCol };
  };
  const depsFor = (provider: TutorProvider): HandlerDeps => ({
    providers: () => createProviderRegistry({ openai: () => provider }),
    loadAssistants: async () => indexAssistants(undefined),
  });
  const wakesFor = async (parentPath: string) => (await db.collection(WAKE_COLLECTION).get()).docs
    .filter(d => d.get("conversation.key") === RUN_KEY && parentPath.includes(`/${d.get("conversation.activityId")}/`));
  const replies = async (messagesCol: admin.firestore.CollectionReference) =>
    (await messagesCol.where("kind", "==", "assistant").orderBy("createdAt").get()).docs.map(d => d.get("sourceMessageId"));

  it("answers one user turn per invocation and hands the rest to a wake", async () => {
    const { conversation, parentRef, messagesCol } = await setup([["u1", "user"], ["u2", "user"]]);
    const stub = stubProvider(1);
    const deps = depsFor(stub.provider);

    await handleMessageCreate(await messagesCol.doc("u1").get(), conversation, deps);

    expect(await replies(messagesCol)).toEqual(["u1"]);
    const handedOff = (await parentRef.get()).data() as any;
    expect(handedOff.status).toBe("generating");
    expect(handedOff.lockedAt).toBeUndefined();
    const wakes = await wakesFor(conversation.parentPath);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].get("conversation.parentPath")).toBeUndefined();

    await handleWake(wakes[0], deps);

    expect(await replies(messagesCol)).toEqual(["u1", "u2"]);
    expect((await parentRef.get()).get("status")).toBe("idle");
    expect(await wakesFor(conversation.parentPath)).toHaveLength(0);
    expect(stub.calls).toEqual([["u1"], ["u2"]]);
  });

  it("answers every turn in one invocation for a provider with no cap", async () => {
    const { conversation, messagesCol } = await setup([["u1", "user"], ["u2", "user"]]);
    const stub = stubProvider();

    await handleMessageCreate(await messagesCol.doc("u1").get(), conversation, depsFor(stub.provider));

    expect(await replies(messagesCol)).toEqual(["u1", "u2"]);
    expect(await wakesFor(conversation.parentPath)).toHaveLength(0);
  });

  it("runs a log queued behind the last allowed turn in the same invocation", async () => {
    const { conversation, parentRef, messagesCol } = await setup([["u1", "user"], ["l1", "log"], ["u2", "user"]]);
    const stub = stubProvider(1);
    const deps = depsFor(stub.provider);

    await handleMessageCreate(await messagesCol.doc("u1").get(), conversation, deps);

    expect(stub.calls).toEqual([["u1"], ["l1"]]);
    expect(await replies(messagesCol)).toEqual(["u1"]);
    expect((await parentRef.get()).get("lastProcessedMessageId")).toBe("l1");
    const wakes = await wakesFor(conversation.parentPath);
    expect(wakes).toHaveLength(1);

    await handleWake(wakes[0], deps);

    expect(stub.calls).toEqual([["u1"], ["l1"], ["u2"]]);
    expect(await replies(messagesCol)).toEqual(["u1", "u2"]);
  });

  it("does not count a log toward the cap", async () => {
    const { conversation, messagesCol } = await setup([["u1", "user"], ["l1", "log"], ["u2", "user"]]);
    const stub = stubProvider(2);

    await handleMessageCreate(await messagesCol.doc("u1").get(), conversation, depsFor(stub.provider));

    expect(stub.calls).toEqual([["u1"], ["l1"], ["u2"]]);
    expect(await replies(messagesCol)).toEqual(["u1", "u2"]);
    expect(await wakesFor(conversation.parentPath)).toHaveLength(0);
  });

  it("counts a user turn the provider stepped over", async () => {
    const { conversation, messagesCol } = await setup([["u1", "user"], ["u2", "user"]]);
    const stub = stubProvider(1, "u1");
    const deps = depsFor(stub.provider);

    await handleMessageCreate(await messagesCol.doc("u1").get(), conversation, deps);

    expect(stub.calls).toEqual([["u1"]]);
    expect(await replies(messagesCol)).toEqual([]);
    const wakes = await wakesFor(conversation.parentPath);
    expect(wakes).toHaveLength(1);

    await handleWake(wakes[0], deps);

    expect(await replies(messagesCol)).toEqual(["u2"]);
  });

  it("wakes a learner conversation and answers its next turn", async () => {
    const conversation = learnerConversation({ source: "turn-cap", uid: `turn-cap-uid-${n++}`, offeringId: "77" });
    const messagesCol = db.doc(conversation.parentPath).collection("messages");
    const owner = { platform_id: "https://portal.concord.org", platform_user_id: "1", context_id: "class-a",
      resource_link_id: "77" };
    for (const [id, at] of [["u1", 1], ["u2", 2]] as const) {
      await messagesCol.doc(id).set({ ...owner, kind: "user", text: id, createdAt: ts(BASE + at), activityId: 5,
        pageId: 1, pageVisitId: "pv", activityUrl: "https://authoring.concord.org/activities/5" });
    }
    const stub = stubProvider(1);
    const deps = depsFor(stub.provider);

    await handleMessageCreate(await messagesCol.doc("u1").get(), conversation, deps);
    const wakes = (await db.collection(WAKE_COLLECTION).get()).docs
      .filter(d => d.get("conversation.uid") === conversation.uid);
    expect(wakes).toHaveLength(1);

    await handleWake(wakes[0], deps);

    expect(stub.calls).toEqual([["u1"], ["u2"]]);
    expect(await replies(messagesCol)).toEqual(["u1", "u2"]);
  });

  it("drops a wake whose conversation has no parent", async () => {
    const { conversation, parentRef } = await setup([["u1", "user"]]);
    const wakeRef = db.collection(WAKE_COLLECTION).doc();
    await wakeRef.set({ conversation: { ...conversation }, createdAt: ts(BASE) });
    const stub = stubProvider(1);

    await handleWake(await wakeRef.get(), depsFor(stub.provider));

    expect(stub.calls).toEqual([]);
    expect((await parentRef.get()).exists).toBe(false);
    expect((await wakeRef.get()).exists).toBe(false);
  });

  it("keeps the wake doc until its drain has run", async () => {
    const { conversation, parentRef } = await setup([["u1", "user"]]);
    await parentRef.set({ run_key: RUN_KEY, status: "generating" });
    const wakeRef = db.collection(WAKE_COLLECTION).doc();
    await wakeRef.set({ conversation: { ...conversation }, createdAt: ts(BASE) });
    const seen: boolean[] = [];
    const stub = stubProvider(1);
    const provider: TutorProvider = { ...stub.provider, processTurn: async (turn) => {
      seen.push((await wakeRef.get()).exists);
      return stub.provider.processTurn(turn);
    } };

    await handleWake(await wakeRef.get(), depsFor(provider));

    expect(seen).toEqual([true]);
    expect((await wakeRef.get()).exists).toBe(false);
  });

  it("records a failed wake drain on the parent without throwing, and deletes the wake doc", async () => {
    const { conversation, parentRef } = await setup([["u1", "user"]]);
    await parentRef.set({ run_key: RUN_KEY, status: "generating" });
    const wakeRef = db.collection(WAKE_COLLECTION).doc();
    await wakeRef.set({ conversation: { ...conversation }, createdAt: ts(BASE) });
    const stub = stubProvider(1);
    const provider: TutorProvider = { ...stub.provider, processTurn: async () => {
      throw new Error("provider down");
    } };

    await expect(handleWake(await wakeRef.get(), depsFor(provider))).resolves.toBeNull();

    expect((await parentRef.get()).get("status")).toBe("error");
    expect((await parentRef.get()).get("error")).toBe("provider down");
    expect((await wakeRef.get()).exists).toBe(false);
  });

  it("throws and keeps the wake doc while another invocation holds the lock, so the wake is retried", async () => {
    const { conversation, parentRef } = await setup([["u1", "user"]]);
    const lockedAt = admin.firestore.Timestamp.now();
    await parentRef.set({ run_key: RUN_KEY, status: "generating", lockedAt });
    const before = (await parentRef.get()).data();
    const wakeRef = db.collection(WAKE_COLLECTION).doc();
    await wakeRef.set({ conversation: { ...conversation }, createdAt: ts(BASE) });
    const stub = stubProvider(1);

    await expect(handleWake(await wakeRef.get(), depsFor(stub.provider))).rejects.toThrow("is locked");

    expect(stub.calls).toEqual([]);
    expect((await parentRef.get()).data()).toEqual(before);
    expect((await wakeRef.get()).exists).toBe(true);
  });

  it("deletes a wake without throwing when the lock refuses its parent", async () => {
    const { conversation, parentRef } = await setup([["u1", "user"]]);
    await parentRef.set({ status: "idle" });
    const wakeRef = db.collection(WAKE_COLLECTION).doc();
    await wakeRef.set({ conversation: { ...conversation }, createdAt: ts(BASE) });
    const stub = stubProvider(1);

    await expect(handleWake(await wakeRef.get(), depsFor(stub.provider))).resolves.toBeNull();

    expect(stub.calls).toEqual([]);
    expect((await wakeRef.get()).exists).toBe(false);
  });
});
