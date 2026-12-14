// Runs under `npm run test:emulator`; self-skips without FIRESTORE_EMULATOR_HOST.
import * as admin from "firebase-admin";

import { DeliveryFailure } from "./errors";
import { bodyHash, discardUnsent, noteRequestId, renewKey, reservationRef, reserve } from "./reservation";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(20000);

describeEmu("the request reservation [emulator]", () => {
  let db: admin.firestore.Firestore;
  let n = 0;

  beforeAll(() => {
    if (!admin.apps.length) {
      admin.initializeApp({ projectId: "report-service-dev" });
    }
    db = admin.firestore();
  });

  const freshRef = () => reservationRef(db.doc(`sources/s/chats/reservation-${n++}/offerings/1`));
  const input = (body = "{\"prompt\":\"hi\"}") => ({ sessionId: "s1", key: "k1", bodyJson: body });

  const blocked = async (p: Promise<unknown>) => {
    let error: unknown;
    try {
      await p;
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(DeliveryFailure);
    expect(error).toMatchObject({ state: "blocked", code: "DELIVERY_UNCONFIRMED" });
  };

  it("saves the body, its hash and the unit's ids, and returns the saved record after that", async () => {
    const ref = freshRef();
    const build = jest.fn(() => input());

    const first = await reserve(ref, ["u1"], build);
    const rebuild = jest.fn(() => input("{\"prompt\":\"rebuilt\"}"));
    const second = await reserve(ref, ["u1"], rebuild);

    expect(first).toEqual({ version: 1, sourceIds: ["u1"], sessionId: "s1", key: "k1",
      bodyJson: "{\"prompt\":\"hi\"}", bodyHash: bodyHash("{\"prompt\":\"hi\"}") });
    expect(second).toEqual(first);
    expect(build).toHaveBeenCalledTimes(1);
    expect(rebuild).not.toHaveBeenCalled();
    expect((await ref.get()).data()).toEqual(first);
  });

  it("refuses a saved reservation for other docs", async () => {
    const ref = freshRef();
    await reserve(ref, ["u1"], () => input());
    await blocked(reserve(ref, ["u2"], () => input()));
    await blocked(reserve(ref, ["u1", "u2"], () => input()));
  });

  it("refuses a saved reservation whose body no longer matches its hash", async () => {
    const ref = freshRef();
    await reserve(ref, ["u1"], () => input());
    await ref.update({ bodyJson: "{\"prompt\":\"altered\"}" });
    await blocked(reserve(ref, ["u1"], () => input()));
  });

  it("discards a saved reservation for other docs only while the conversation has no delivery", async () => {
    const unsent = freshRef();
    await reserve(unsent, ["u1"], () => input());
    await discardUnsent(unsent, ["u1"]);
    expect((await unsent.get()).exists).toBe(true);
    await discardUnsent(unsent, ["u2"]);
    expect((await unsent.get()).exists).toBe(false);

    const sent = freshRef();
    await reserve(sent, ["u1"], () => input());
    await sent.parent.parent!.set({ delivery: { id: "d1", messageId: "u1", state: "unknown", code: "REQUEST_PENDING" } });
    await discardUnsent(sent, ["u2"]);
    expect((await sent.get()).exists).toBe(true);
  });

  it("adds ForeverLearning's request id", async () => {
    const ref = freshRef();
    await reserve(ref, ["u1"], () => input());
    await noteRequestId(ref, "req_1");
    expect((await reserve(ref, ["u1"], () => input())).requestId).toBe("req_1");
  });

  it("persists one record when two reserves race", async () => {
    const ref = freshRef();
    const [a, b] = await Promise.all([
      reserve(ref, ["u1"], () => ({ ...input(), key: "key-a" })),
      reserve(ref, ["u1"], () => ({ ...input(), key: "key-b" })),
    ]);
    expect(a.key).toBe(b.key);
    expect((await ref.get()).get("key")).toBe(a.key);
  });

  it("renews the key for a resend, keeping the body and dropping the old request id", async () => {
    const ref = freshRef();
    await reserve(ref, ["u1"], () => input());
    await noteRequestId(ref, "req_1");
    await ref.update({ resend: "new_key", noticeId: "delivery-d1" });

    const renewed = await renewKey(ref);

    expect(renewed.key).not.toBe("k1");
    expect(renewed).toMatchObject({ bodyJson: "{\"prompt\":\"hi\"}", resend: "same_key", noticeId: "delivery-d1" });
    expect(renewed.requestId).toBeUndefined();
    const saved = (await ref.get()).data();
    expect(saved).toEqual(renewed);
  });
});
