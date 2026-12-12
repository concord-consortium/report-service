/**
 * @jest-environment node
 */
// Self-skips without FIRESTORE_EMULATOR_HOST; run under
//   firebase emulators:exec --only firestore --project report-service-dev "npx jest --runInBand src/chat"
import * as admin from "firebase-admin";

import { learnerConversation, legacyConversation } from "./conversation";
import { addLearnerStateWrite, ensureLearner, learnerRef } from "./learner";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

// The first emulator round trip of a run can take several seconds.
jest.setTimeout(20000);

const owner = {
  platform_id: "https://portal.concord.org", platform_user_id: "98765", context_id: "class-a", resource_link_id: "77",
};

describeEmu("learner class doc [emulator]", () => {
  let db: admin.firestore.Firestore;
  let n = 0;
  const conv = () => learnerConversation({ source: "s", uid: `learner-uid-${n++}`, offeringId: "77" });

  beforeAll(() => {
    if (!admin.apps.length) {
      admin.initializeApp({ projectId: "report-service-dev" });
    }
    db = admin.firestore();
  });

  it("learnerRef is null for anything but a learner conversation with a usable class id", () => {
    const legacy = { source: "s", key: "k", activityId: "1", pageId: "1" };
    expect(learnerRef(db, legacyConversation(legacy, { run_key: "rk" }), { run_key: "rk" })).toBeNull();
    expect(learnerRef(db, legacyConversation(legacy, owner), owner)).toBeNull();
    expect(learnerRef(db, conv(), { ...owner, run_key: "rk" })).toBeNull();
    expect(learnerRef(db, conv(), { ...owner, context_id: "" })).toBeNull();
    expect(learnerRef(db, conv(), { ...owner, context_id: "a/b" })).toBeNull();
    expect(learnerRef(db, conv(), owner)?.path).toMatch(/^sources\/s\/chats\/learner-uid-\d+\/classes\/class-a$/);
  });

  it("creates a pseudonym once and returns it again", async () => {
    const c = conv();
    const ref = learnerRef(db, c, owner)!;
    const first = await ensureLearner(ref, owner);
    expect(first.learnerId).toMatch(/^ap-[0-9a-f-]{36}$/);
    expect(first.learnerId).not.toContain(owner.platform_user_id);
    expect(first.learnerId).not.toContain(c.uid);
    expect(first.owner).toEqual({
      platform_id: owner.platform_id, platform_user_id: owner.platform_user_id, context_id: owner.context_id,
    });
    expect((await ensureLearner(ref, owner)).learnerId).toBe(first.learnerId);
  });

  it("gives a second class another id", async () => {
    const c = conv();
    const a = await ensureLearner(learnerRef(db, c, owner)!, owner);
    const other = { ...owner, context_id: "class-b" };
    const b = await ensureLearner(learnerRef(db, c, other)!, other);
    expect(b.learnerId).not.toBe(a.learnerId);
  });

  it("gives two concurrent first calls one id", async () => {
    const ref = learnerRef(db, conv(), owner)!;
    const [a, b] = await Promise.all([ensureLearner(ref, owner), ensureLearner(ref, owner)]);
    expect(a.learnerId).toBe(b.learnerId);
    expect((await ref.get()).get("learnerId")).toBe(a.learnerId);
  });

  it("replaces one provider's state and keeps another's", async () => {
    const ref = learnerRef(db, conv(), owner)!;
    await ensureLearner(ref, owner);
    await ref.set({ providerState: { a: { keep: 1, drop: 2 }, b: { other: true } } }, { merge: true });
    const batch = db.batch();
    addLearnerStateWrite(batch, ref, "a", { keep: 3 });
    await batch.commit();
    const data = (await ref.get()).data() as any;
    expect(data.providerState).toEqual({ a: { keep: 3 }, b: { other: true } });
    expect(data.learnerId).toMatch(/^ap-/);
  });
});
