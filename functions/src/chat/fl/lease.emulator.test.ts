// Runs under `npm run test:emulator`; self-skips without FIRESTORE_EMULATOR_HOST.
import * as admin from "firebase-admin";
import { setTimeout as sleep } from "timers/promises";

import { ChatTurnError } from "../codes";
import { FL_LEASE_MARGIN_MS } from "./constants";
import { newLeaseBudget, oneMoreTry, withClassLease } from "./lease";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(20000);

describeEmu("the class lease [emulator]", () => {
  let db: admin.firestore.Firestore;
  let n = 0;

  beforeAll(() => {
    if (!admin.apps.length) {
      admin.initializeApp({ projectId: "report-service-dev" });
    }
    db = admin.firestore();
  });

  const seededClass = async (lease?: { holder: string; expiresAt: number }) => {
    const ref = db.doc(`sources/s/chats/lease-${n++}/classes/class-a`);
    await ref.set({ learnerId: "ap-1", providerState: { foreverlearning: { sessionId: "s1", ...(lease ? { lease } : {}) } } });
    return ref;
  };
  const leaseOf = async (ref: admin.firestore.DocumentReference) =>
    (await ref.get()).get("providerState.foreverlearning.lease");

  it("gives the call the end of its time under the lease, a margin before the lease expires", async () => {
    const ref = await seededClass();
    const before = Date.now();
    let held: { endBy: number; expiresAt: number } | undefined;

    await withClassLease(ref, "lease", 7_000, newLeaseBudget(), async endBy => {
      held = { endBy, expiresAt: (await leaseOf(ref))?.expiresAt };
    });

    expect(held?.endBy).toBeGreaterThanOrEqual(before + 7_000);
    expect(held?.endBy).toBeLessThanOrEqual(Date.now() + 7_000);
    expect(held?.expiresAt).toBe((held?.endBy as number) + FL_LEASE_MARGIN_MS);
  });

  it("runs two calls started together one after the other", async () => {
    const ref = await seededClass();
    const spans: Array<[number, number]> = [];
    const call = async () => {
      const start = Date.now();
      await sleep(200);
      spans.push([start, Date.now()]);
      return "done";
    };

    const results = await Promise.all([
      withClassLease(ref, "lease", 1000, newLeaseBudget(), call),
      withClassLease(ref, "lease", 1000, newLeaseBudget(), call),
    ]);

    expect(results).toEqual(["done", "done"]);
    expect(spans).toHaveLength(2);
    const [first, second] = [...spans].sort((a, b) => a[0] - b[0]);
    expect(second[0]).toBeGreaterThanOrEqual(first[1]);
    expect(await leaseOf(ref)).toBeUndefined();
    expect((await ref.get()).get("providerState.foreverlearning.sessionId")).toBe("s1");
  });

  it("keeps a lease under another field apart, so one does not wait for the other", async () => {
    const ref = await seededClass({ holder: "other", expiresAt: Date.now() + 60_000 });

    expect(await withClassLease(ref, "uploadLease", 1000, newLeaseBudget(), async () => "called")).toBe("called");
    expect((await ref.get()).get("providerState.foreverlearning.lease.holder")).toBe("other");
    expect((await ref.get()).get("providerState.foreverlearning.uploadLease")).toBeUndefined();
  });

  it("takes over a lease past its expiry at once", async () => {
    const ref = await seededClass({ holder: "dead", expiresAt: Date.now() - 1000 });
    const started = Date.now();
    let during: any;
    await withClassLease(ref, "lease", 1000, newLeaseBudget(), async () => {
      during = await leaseOf(ref);
    });
    expect(Date.now() - started).toBeLessThan(500);
    expect(during.holder).not.toBe("dead");
  });

  it("takes no free lease once the budget's deadline has passed", async () => {
    const ref = await seededClass();
    const call = jest.fn(async () => "never");

    await expect(withClassLease(ref, "lease", 1000, { deadline: Date.now() - 1 }, call)).rejects.toMatchObject({ code: "SESSION_BUSY" });

    expect(call).not.toHaveBeenCalled();
    expect(await leaseOf(ref)).toBeUndefined();
  });

  it("gives one more try at a free lease after the deadline", async () => {
    const ref = await seededClass();

    expect(await withClassLease(ref, "lease", 1000, oneMoreTry({ deadline: Date.now() - 1 }), async () => "called")).toBe("called");
  });

  it("gives up with SESSION_BUSY by the budget's deadline without calling", async () => {
    const ref = await seededClass({ holder: "busy", expiresAt: Date.now() + 60_000 });
    const call = jest.fn(async () => "never");
    const started = Date.now();
    let error: unknown;
    try {
      await withClassLease(ref, "lease", 1000, { deadline: Date.now() + 700 }, call);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ChatTurnError);
    expect((error as ChatTurnError).code).toBe("SESSION_BUSY");
    expect(call).not.toHaveBeenCalled();
    expect(Date.now() - started).toBeLessThan(1500);
    expect((await leaseOf(ref)).holder).toBe("busy");
  });

  it("releases the lease when the call throws", async () => {
    const ref = await seededClass();
    await expect(withClassLease(ref, "lease", 1000, newLeaseBudget(), async () => {
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect(await leaseOf(ref)).toBeUndefined();
  });

  it("leaves the lease of a holder that took over an expired one", async () => {
    const ref = await seededClass();
    let secondHolder: string | undefined;
    let finishSecond!: () => void;
    const secondMayFinish = new Promise<void>(resolve => {
      finishSecond = resolve;
    });
    let second: Promise<void> | undefined;

    await withClassLease(ref, "lease", 1000, newLeaseBudget(), async () => {
      await ref.update("providerState.foreverlearning.lease.expiresAt", Date.now() - 1);
      await new Promise<void>(taken => {
        second = withClassLease(ref, "lease", 60_000, newLeaseBudget(), async () => {
          secondHolder = (await leaseOf(ref)).holder;
          taken();
          await secondMayFinish;
        });
      });
    });

    expect(secondHolder).toEqual(expect.any(String));
    expect((await leaseOf(ref)).holder).toBe(secondHolder);
    finishSecond();
    await second;
    expect(await leaseOf(ref)).toBeUndefined();
  });
});
