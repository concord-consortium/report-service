// Runs under `npm run test:emulator`; self-skips without FIRESTORE_EMULATOR_HOST.
import * as admin from "firebase-admin";

import { FlClient, FlRequestError } from "./client";
import { newLeaseBudget } from "./lease";
import { SESSION_SETUP, classSessionOf, markClassSessionClosed, openClassSession } from "./session";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(20000);

// A client whose prepare answers one session per key, as ForeverLearning does, after throwing each of
// `failures` in turn.
const fakeClient = (delayMs = 0, failures: Error[] = []) => {
  const keys: string[] = [];
  const sessions = new Map<string, string>();
  const client = {
    prepare: async (_: string, key: string, setup: object) => {
      keys.push(key);
      expect(setup).toBe(SESSION_SETUP);
      await new Promise(resolve => setTimeout(resolve, delayMs));
      const failure = failures.shift();
      if (failure) {
        throw failure;
      }
      if (!sessions.has(key)) {
        sessions.set(key, `session-${sessions.size + 1}`);
      }
      return { sessionId: sessions.get(key) as string };
    },
  } as unknown as FlClient;
  return { client, keys };
};

describeEmu("the class's ForeverLearning session [emulator]", () => {
  let db: admin.firestore.Firestore;
  let n = 0;

  beforeAll(() => {
    if (!admin.apps.length) {
      admin.initializeApp({ projectId: "report-service-dev" });
    }
    db = admin.firestore();
  });

  const classDoc = async (fl?: Record<string, unknown>) => {
    const ref = db.doc(`sources/s/chats/session-${n++}/classes/class-a`);
    await ref.set({ learnerId: "ap-1", ...(fl ? { providerState: { foreverlearning: fl } } : {}) });
    return ref;
  };
  const stateOf = async (ref: admin.firestore.DocumentReference) => classSessionOf(await ref.get());

  it("returns the open session without preparing", async () => {
    const ref = await classDoc({ sessionId: "open-1" });
    const fake = fakeClient();
    expect(await openClassSession(ref, fake.client, "ap-1", newLeaseBudget())).toBe("open-1");
    expect(fake.keys).toEqual([]);
  });

  it("prepares under a new key after a refused prepare", async () => {
    const ref = await classDoc();
    const fake = fakeClient(0, [new FlRequestError("refused", 402)]);
    await expect(openClassSession(ref, fake.client, "ap-1", newLeaseBudget())).rejects.toThrow("refused");
    expect((await stateOf(ref)).prepareKey).toBeUndefined();
    expect(await openClassSession(ref, fake.client, "ap-1", newLeaseBudget())).toBe("session-1");
    expect(fake.keys).toHaveLength(2);
    expect(fake.keys[1]).not.toBe(fake.keys[0]);
  });

  it("prepares under the same key after a prepare that timed out", async () => {
    const ref = await classDoc();
    const fake = fakeClient(0, [new FlRequestError("timed out")]);
    await expect(openClassSession(ref, fake.client, "ap-1", newLeaseBudget())).rejects.toThrow("timed out");
    expect(await openClassSession(ref, fake.client, "ap-1", newLeaseBudget())).toBe("session-1");
    expect(fake.keys).toHaveLength(2);
    expect(fake.keys[1]).toBe(fake.keys[0]);
  });

  it("stores the session a waiting prepare gets after another's prepare is refused", async () => {
    const ref = await classDoc();
    const fake = fakeClient(1000, [new FlRequestError("refused", 403)]);
    const outcomes = await Promise.allSettled([
      openClassSession(ref, fake.client, "ap-1", newLeaseBudget()),
      openClassSession(ref, fake.client, "ap-2", newLeaseBudget()),
    ]);
    expect(outcomes.map(o => o.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(outcomes.find(o => o.status === "fulfilled")).toMatchObject({ value: "session-1" });
    expect(await stateOf(ref)).toEqual({ sessionId: "session-1" });
    expect(fake.keys[1]).not.toBe(fake.keys[0]);
  });

  it("prepares a session for a class with none and stores it", async () => {
    const ref = await classDoc();
    const fake = fakeClient();
    expect(await openClassSession(ref, fake.client, "ap-1", newLeaseBudget())).toBe("session-1");
    expect(fake.keys).toHaveLength(1);
    expect(await stateOf(ref)).toEqual({ sessionId: "session-1" });
  });

  it("prepares one session when two conversations start at once", async () => {
    const ref = await classDoc();
    const fake = fakeClient(100);
    const [a, b] = await Promise.all([
      openClassSession(ref, fake.client, "ap-1", newLeaseBudget()),
      openClassSession(ref, fake.client, "ap-1", newLeaseBudget()),
    ]);
    expect(a).toBe(b);
    expect(new Set(fake.keys).size).toBe(1);
    expect((await stateOf(ref)).sessionId).toBe(a);
  });

  it("reuses a saved preparation key", async () => {
    const ref = await classDoc({ prepareKey: "saved-key" });
    const fake = fakeClient();
    await openClassSession(ref, fake.client, "ap-1", newLeaseBudget());
    expect(fake.keys).toEqual(["saved-key"]);
  });

  it("prepares a new session after the class's session closed, clearing closed", async () => {
    const ref = await classDoc({ sessionId: "old", closed: true });
    const fake = fakeClient();
    expect(await openClassSession(ref, fake.client, "ap-1", newLeaseBudget())).toBe("session-1");
    expect(await stateOf(ref)).toEqual({ sessionId: "session-1" });
  });

  it("marks only the named session closed", async () => {
    const ref = await classDoc({ sessionId: "current" });
    await markClassSessionClosed(ref, "earlier");
    expect((await stateOf(ref)).closed).toBeUndefined();
    await markClassSessionClosed(ref, "current");
    expect((await stateOf(ref)).closed).toBe(true);
  });
});
