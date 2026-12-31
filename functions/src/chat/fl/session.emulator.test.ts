// Runs under `npm run test:emulator`; self-skips without FIRESTORE_EMULATOR_HOST.
import * as admin from "firebase-admin";

import { CloseResult, FlClient, FlRequestError, Prepared } from "./client";
import { newLeaseBudget } from "./lease";
import {
  SESSION_SETUP, classFlStateOf, isStale, markActivitySessionClosed, openActivitySession, sendCloses,
  unmarkTutorRequest, updateTutorMarks,
} from "./session";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(20000);

const DAY = 86_400_000;
const OPEN = { current: true, retentionDays: 30 };

// A client whose prepare answers one session per key, as ForeverLearning does, after throwing each of
// `failures` in turn (a Prepared in the list is answered in place of the session).
const fakeClient = (delayMs = 0, failures: Array<Error | Partial<Prepared>> = [],
                    closes: CloseResult[] = []) => {
  const keys: string[] = [];
  const closed: Array<{ op: string; sessionId: string; operationId: string }> = [];
  const sessions = new Map<string, string>();
  const close = (op: string) => async (_: string, sessionId: string, operationId: string) => {
    closed.push({ op, sessionId, operationId });
    return closes.shift() ?? "completed";
  };
  const client = {
    prepare: async (_: string, key: string, setup: object) => {
      keys.push(key);
      expect(setup).toBe(SESSION_SETUP);
      await new Promise(resolve => setTimeout(resolve, delayMs));
      const failure = failures.shift();
      if (failure instanceof Error) {
        throw failure;
      }
      if (!sessions.has(key)) {
        sessions.set(key, `session-${sessions.size + 1}`);
      }
      return { sessionId: sessions.get(key) as string, status: "prepared", ...failure };
    },
    end: close("end"),
    discard: close("discard"),
  } as unknown as FlClient;
  return { client, keys, closed };
};

describeEmu("the learner's ForeverLearning sessions, one per activity [emulator]", () => {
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
  const stateOf = async (ref: admin.firestore.DocumentReference) => classFlStateOf(await ref.get());
  const open = (ref: admin.firestore.DocumentReference, client: FlClient, key = "201:1") =>
    openActivitySession(ref, client, "ap-1", key, newLeaseBudget(), OPEN);

  it("returns an activity's open session without preparing", async () => {
    const ref = await classDoc({ activities: { "201:1": { sessionId: "open-1", preparedAt: Date.now() } } });
    const fake = fakeClient();

    expect(await open(ref, fake.client)).toBe("open-1");
    expect(fake.keys).toEqual([]);
  });

  it("prepares a session for each activity, and for each offering of one activity", async () => {
    const ref = await classDoc();
    const fake = fakeClient();

    expect(await open(ref, fake.client, "201:1")).toBe("session-1");
    expect(await open(ref, fake.client, "201:2")).toBe("session-2");
    expect(await open(ref, fake.client, "202:1")).toBe("session-3");

    expect(new Set(fake.keys).size).toBe(3);
    const activities = (await stateOf(ref)).activities ?? {};
    expect(Object.fromEntries(Object.entries(activities).map(([k, r]) => [k, r.sessionId])))
      .toEqual({ "201:1": "session-1", "201:2": "session-2", "202:1": "session-3" });
    expect(activities["201:1"]).toMatchObject({ preparedAt: expect.any(Number) });
    expect(activities["201:1"].prepareKey).toBeUndefined();
  });

  it("keeps the content release and expiry the preparation answered", async () => {
    const ref = await classDoc();
    const fake = fakeClient(0, [{ contentRelease: "rel-1", expiresAt: "2099-01-01T00:00:00.000Z" }]);

    await open(ref, fake.client);

    expect((await stateOf(ref)).activities?.["201:1"])
      .toMatchObject({ contentRelease: "rel-1", expiresAt: "2099-01-01T00:00:00.000Z" });
  });

  it("prepares one session for two opens of one activity at once", async () => {
    const ref = await classDoc();
    const fake = fakeClient(200);

    const opened = await Promise.all([open(ref, fake.client), open(ref, fake.client)]);

    expect(opened).toEqual(["session-1", "session-1"]);
    expect(fake.keys).toHaveLength(1);
  });

  it("stores the session a waiting open of one activity gets after another's preparation is refused", async () => {
    const ref = await classDoc();
    const fake = fakeClient(1000, [new FlRequestError("refused", 400, "DEVELOPER_INVALID_REQUEST")]);

    const outcomes = await Promise.allSettled([open(ref, fake.client), open(ref, fake.client)]);

    expect(outcomes.map(o => o.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(outcomes.find(o => o.status === "fulfilled")).toMatchObject({ value: "session-1" });
    expect((await stateOf(ref)).activities?.["201:1"]).toMatchObject({ sessionId: "session-1" });
    expect((await stateOf(ref)).activities?.["201:1"]?.prepareKey).toBeUndefined();
    expect(fake.keys).toHaveLength(2);
    expect(fake.keys[1]).not.toBe(fake.keys[0]);
  });

  it("deletes a refused preparation's key, so the next uses a new one", async () => {
    const ref = await classDoc();
    const fake = fakeClient(0, [new FlRequestError("refused", 400, "DEVELOPER_INVALID_REQUEST")]);

    await expect(open(ref, fake.client)).rejects.toThrow("refused");
    expect((await stateOf(ref)).activities?.["201:1"]?.prepareKey).toBeUndefined();
    expect(await open(ref, fake.client)).toBe("session-1");
    expect(new Set(fake.keys).size).toBe(2);
  });

  it("keeps a timed-out preparation's key, so the next gets the same session", async () => {
    const ref = await classDoc();
    const fake = fakeClient(0, [new FlRequestError("timed out")]);

    await expect(open(ref, fake.client)).rejects.toThrow("timed out");
    expect(await open(ref, fake.client)).toBe("session-1");
    expect(new Set(fake.keys).size).toBe(1);
  });

  it.each([
    ["429 DEVELOPER_PREPARATION_LIMIT", new FlRequestError("limit", 429, "DEVELOPER_PREPARATION_LIMIT")],
    ["403 DEVELOPER_OPERATION_REFUSED", new FlRequestError("refused", 403, "DEVELOPER_OPERATION_REFUSED")],
  ] as Array<[string, Error]>)("discards the oldest unused session on a %s, then prepares once more under a new key", async (_label, failure) => {
    const now = Date.now();
    const ref = await classDoc({ activities: {
      "201:7": { sessionId: "old-unused", preparedAt: now - 2000 },
      "201:8": { sessionId: "newer-unused", preparedAt: now - 1000 },
      "201:9": { sessionId: "oldest-used", preparedAt: now - 3000, tutorRequests: ["k"] },
    } });
    const fake = fakeClient(0, [failure]);

    expect(await open(ref, fake.client)).toMatch(/^session-/);

    expect(fake.closed).toEqual([{ op: "discard", sessionId: "old-unused", operationId: expect.any(String) }]);
    const state = await stateOf(ref);
    expect(state.activities?.["201:7"]).toBeUndefined();
    expect(state.activities?.["201:8"]?.sessionId).toBe("newer-unused");
    expect(state.closes ?? {}).toEqual({});
    expect(new Set(fake.keys).size).toBe(2);
  });

  it("fails the preparation with PROVIDER_ERROR at the limit when no unused session can be discarded", async () => {
    const ref = await classDoc({ activities: { "201:9": { sessionId: "used", preparedAt: Date.now(), tutorRequests: ["k"] } } });
    const fake = fakeClient(0, [new FlRequestError("limit", 429, "DEVELOPER_PREPARATION_LIMIT")]);

    await expect(open(ref, fake.client)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(fake.closed).toEqual([]);
    expect(await open(ref, fake.client)).toMatch(/^session-/);
    expect(new Set(fake.keys).size).toBe(2);
  });

  it("fails the preparation when the discard does not complete, keeping its close", async () => {
    const ref = await classDoc({ activities: { "201:7": { sessionId: "unused", preparedAt: Date.now() } } });
    const fake = fakeClient(0, [new FlRequestError("limit", 429, "DEVELOPER_PREPARATION_LIMIT")], ["pending"]);

    await expect(open(ref, fake.client)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(Object.keys((await stateOf(ref)).closes ?? {})).toEqual(["unused"]);
    expect(fake.keys).toHaveLength(1);
  });

  it("prepares again under a new key when the preparation answers a closed session", async () => {
    const ref = await classDoc();
    const fake = fakeClient(0, [{ status: "closed" }]);

    expect(await open(ref, fake.client)).toBe("session-2");
    expect(new Set(fake.keys).size).toBe(2);
  });

  it("gives up when the preparation answers a closed session twice, keeping neither key", async () => {
    const ref = await classDoc();
    const fake = fakeClient(0, [{ status: "closed" }, { status: "closed" }]);

    await expect(open(ref, fake.client)).rejects.toThrow("prepared a closed session twice");
    expect(fake.keys).toHaveLength(2);
    expect(new Set(fake.keys).size).toBe(2);
    expect((await stateOf(ref)).activities?.["201:1"]?.prepareKey).toBeUndefined();
  });

  it("does not reuse an unused session past its expiry, and records no close for it", async () => {
    const ref = await classDoc({ activities: {
      "201:1": { sessionId: "expired", preparedAt: Date.now() - 1000, expiresAt: new Date(Date.now() - 1).toISOString() },
    } });
    const fake = fakeClient();

    expect(await open(ref, fake.client)).toBe("session-1");
    expect((await stateOf(ref)).closes).toBeUndefined();
  });

  it("replaces a session past its stored answers' limit when its activity is not current, closing it", async () => {
    const ref = await classDoc({ activities: { "201:1": { sessionId: "stale", preparedAt: Date.now() - 28 * DAY } } });
    const fake = fakeClient();

    expect(await openActivitySession(ref, fake.client, "ap-1", "201:1", newLeaseBudget(), { ...OPEN, current: true }))
      .toBe("stale");
    expect(await openActivitySession(ref, fake.client, "ap-1", "201:1", newLeaseBudget(), { ...OPEN, current: false }))
      .toBe("session-1");
    expect((await stateOf(ref)).closes?.stale).toMatchObject({ recordKey: "201:1", kind: "discard" });
  });

  it("counts the stored answers' limit, nine tenths of the retention, from the first upload or the preparation", () => {
    const now = Date.now();
    const limit = 27 * DAY;
    expect(isStale({ preparedAt: now - limit + 1000 }, now, 30)).toBe(false);
    expect(isStale({ preparedAt: now - limit - 1000 }, now, 30)).toBe(true);
    expect(isStale({ preparedAt: now - 40 * DAY, firstUploadAt: now - limit + 1000 }, now, 30)).toBe(false);
    expect(isStale({ preparedAt: now, firstUploadAt: now - limit - 1000 }, now, 30)).toBe(true);
  });

  it("marks only the session its record still names closed", async () => {
    const ref = await classDoc({ activities: { "201:1": { sessionId: "current" } } });

    await markActivitySessionClosed(ref, "201:1", "earlier");
    expect((await stateOf(ref)).activities?.["201:1"]?.closed).toBeUndefined();
    await markActivitySessionClosed(ref, "201:1", "current");
    expect((await stateOf(ref)).activities?.["201:1"]?.closed).toBe(true);
  });

  it("marks and unmarks tutor requests only on the record that names their session", async () => {
    const ref = await classDoc({ activities: { "201:1": { sessionId: "s1" } } });

    const mark = (sessionId: string, key: string) => ref.firestore.runTransaction(async tx => {
      updateTutorMarks(tx, ref, await tx.get(ref), "201:1", sessionId, { add: key });
    });
    await mark("s1", "k1");
    await mark("s1", "k2");
    await mark("other", "k3");
    expect((await stateOf(ref)).activities?.["201:1"]?.tutorRequests).toEqual(["k1", "k2"]);
    await unmarkTutorRequest(ref, "201:1", "s1", "k1");
    expect((await stateOf(ref)).activities?.["201:1"]?.tutorRequests).toEqual(["k2"]);
  });

  describe("sendCloses", () => {
    const close = (recordKey: string, kind: "end" | "discard", recordedAt: number, operationId = `op-${recordedAt}`) =>
      ({ recordKey, kind, operationId, recordedAt });

    it("sends each close oldest first, deciding end or discard from the session's marks when sent", async () => {
      const ref = await classDoc({
        activities: { "201:1": { sessionId: "a", tutorRequests: ["k"] }, "201:2": { sessionId: "b" } },
        closes: { a: close("201:1", "discard", 2), b: close("201:2", "end", 1), gone: close("201:3", "end", 3) },
      });
      const fake = fakeClient();

      await sendCloses(ref, fake.client);

      expect(fake.closed).toEqual([
        { op: "discard", sessionId: "b", operationId: "op-1" },
        { op: "end", sessionId: "a", operationId: "op-2" },
        { op: "end", sessionId: "gone", operationId: "op-3" },
      ]);
      const state = await stateOf(ref);
      expect(state.closes).toEqual({});
      expect(state.activities).toEqual({});
    });

    it("keeps a pending, in-progress or failed close with its operation id, and drops a refused one", async () => {
      const ref = await classDoc({
        activities: { "201:1": { sessionId: "a" } },
        closes: { a: close("201:1", "discard", 1), b: close("201:2", "end", 2), c: close("201:3", "end", 3),
          d: close("201:4", "end", 4) },
      });
      const fake = fakeClient(0, [], ["pending", "in_progress", "refused"]);
      (fake.client as any).end = async (_: string, sessionId: string, operationId: string) => {
        fake.closed.push({ op: "end", sessionId, operationId });
        if (sessionId === "d") {
          throw new FlRequestError("unavailable", 503);
        }
        return sessionId === "b" ? "in_progress" : "refused";
      };

      await sendCloses(ref, fake.client);

      const state = await stateOf(ref);
      expect(Object.keys(state.closes ?? {}).sort()).toEqual(["a", "b", "d"]);
      expect(state.closes?.a?.operationId).toBe("op-1");
      expect(state.activities?.["201:1"]?.sessionId).toBe("a");
    });

    it("gives only an end answered 409 REQUEST_FAILED a new operation id", async () => {
      const ref = await classDoc({
        activities: { "201:1": { sessionId: "a" } },
        closes: {
          a: close("201:1", "discard", 1), b: close("201:2", "end", 2), c: close("201:3", "end", 3),
          d: close("201:4", "end", 4),
        },
      });
      const fake = fakeClient();
      const refuse = async (_: string, sessionId: string) => {
        throw new FlRequestError("failed", sessionId === "d" ? 503 : 409,
          sessionId === "c" ? "DEVELOPER_REQUEST_IN_PROGRESS" : "REQUEST_FAILED");
      };
      Object.assign(fake.client, { end: refuse, discard: refuse });

      await sendCloses(ref, fake.client);

      const closes = (await stateOf(ref)).closes;
      expect(closes?.a).toEqual(close("201:1", "discard", 1));
      expect(closes?.b).toEqual({ ...close("201:2", "end", 2), operationId: expect.any(String) });
      expect(closes?.b?.operationId).not.toBe("op-2");
      expect(closes?.c).toEqual(close("201:3", "end", 3));
      expect(closes?.d).toEqual(close("201:4", "end", 4));
    });

    it("leaves deleted a close another drain settled while its end failed", async () => {
      const ref = await classDoc({ closes: { a: close("201:1", "end", 1) } });
      const fake = fakeClient();
      (fake.client as any).end = async () => {
        await ref.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "closes", "a"),
          admin.firestore.FieldValue.delete());
        throw new FlRequestError("failed", 409, "REQUEST_FAILED");
      };

      await sendCloses(ref, fake.client);

      expect((await stateOf(ref)).closes).toEqual({});
    });

    it("sends the operation id a close has now, not the one it had when listed", async () => {
      const ref = await classDoc({ closes: { a: close("201:1", "end", 1), b: close("201:2", "end", 2) } });
      const fake = fakeClient();
      const end = (fake.client as any).end;
      (fake.client as any).end = async (userId: string, sessionId: string, operationId: string) => {
        if (sessionId === "a") {
          await ref.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "closes", "b", "operationId"),
            "op-new");
        }
        return end(userId, sessionId, operationId);
      };

      await sendCloses(ref, fake.client);

      expect(fake.closed.map(c => c.operationId)).toEqual(["op-1", "op-new"]);
    });

    it("skips a close another drain settled after this one listed it", async () => {
      const ref = await classDoc({
        activities: { "201:1": { sessionId: "a" }, "201:2": { sessionId: "b" } },
        closes: { a: close("201:1", "discard", 1), b: close("201:2", "discard", 2) },
      });
      const fake = fakeClient();
      const discard = (fake.client as any).discard;
      (fake.client as any).discard = async (userId: string, sessionId: string, operationId: string) => {
        await ref.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "closes", "b"),
          admin.firestore.FieldValue.delete());
        return discard(userId, sessionId, operationId);
      };

      await sendCloses(ref, fake.client);

      expect(fake.closed.map(c => c.sessionId)).toEqual(["a"]);
    });

    it("starts no close once told to stop, keeping the rest for a later drain", async () => {
      const ref = await classDoc({
        closes: { a: close("201:1", "end", 1), b: close("201:2", "end", 2), c: close("201:3", "end", 3) },
      });
      const fake = fakeClient();

      await sendCloses(ref, fake.client, newLeaseBudget(), { stop: async () => fake.closed.length === 1 });

      expect(fake.closed.map(c => c.sessionId)).toEqual(["a"]);
      expect(Object.keys((await stateOf(ref)).closes ?? {}).sort()).toEqual(["b", "c"]);
    });

    it("starts no close after its last start time", async () => {
      const ref = await classDoc({ closes: { a: close("201:1", "end", 1), b: close("201:2", "end", 2) } });
      const fake = fakeClient();
      const end = (fake.client as any).end;
      (fake.client as any).end = async (...args: [string, string, string]) => {
        await new Promise(r => setTimeout(r, 300));
        return end(...args);
      };

      await sendCloses(ref, fake.client, newLeaseBudget(), { lastStart: Date.now() + 150 });

      expect(fake.closed.map(c => c.sessionId)).toEqual(["a"]);
      expect(Object.keys((await stateOf(ref)).closes ?? {})).toEqual(["b"]);
    });

    it("keeps a replaced session's record when its close completes", async () => {
      const ref = await classDoc({
        activities: { "201:1": { sessionId: "new" } },
        closes: { old: close("201:1", "end", 1) },
      });
      const fake = fakeClient();

      await sendCloses(ref, fake.client);

      expect(fake.closed).toEqual([{ op: "end", sessionId: "old", operationId: "op-1" }]);
      expect((await stateOf(ref)).activities?.["201:1"]?.sessionId).toBe("new");
    });
  });
});
