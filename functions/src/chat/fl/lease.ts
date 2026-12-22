import { randomUUID } from "crypto";
import * as admin from "firebase-admin";
import { setTimeout as sleep } from "timers/promises";

import { ChatTurnError } from "../codes";
import { FL_LEASE_MARGIN_MS, FL_LEASE_WAIT_MS } from "./constants";

type DocumentReference = admin.firestore.DocumentReference;

// One ForeverLearning call at a time per class and lease field: a lease under the learner class doc's
// providerState.foreverlearning.<field>, taken in a transaction before each call and released after it.
export type LeaseField = "lease" | "uploadLease";
const leaseField = (field: LeaseField) => `providerState.foreverlearning.${field}`;
const LEASE_POLL_MS = 500;

// One per turn, from the turn's start: every wait for the lease ends by its deadline.
export interface LeaseBudget {
  deadline: number;
}

export const newLeaseBudget = (now = Date.now()): LeaseBudget => ({ deadline: now + FL_LEASE_WAIT_MS });

// `budget`, or one that still allows a single try at the lease once `budget` has run out.
export const oneMoreTry = (budget: LeaseBudget): LeaseBudget =>
  ({ deadline: Math.max(budget.deadline, Date.now() + LEASE_POLL_MS) });

// Deletes the lease only while `holder` still holds it.
async function releaseClassLease(classRef: DocumentReference, field: LeaseField, holder: string): Promise<void> {
  await classRef.firestore.runTransaction(async tx => {
    if ((await tx.get(classRef)).get(`${leaseField(field)}.holder`) === holder) {
      tx.update(classRef, leaseField(field), admin.firestore.FieldValue.delete());
    }
  });
}

// Throws ChatTurnError("SESSION_BUSY") without calling `call` when the lease cannot be had by the
// budget's deadline, checked in the transaction that takes it, so no lease is taken after it. A lease
// past its expiresAt belongs to a holder that died and is taken over. `call` is given when its time
// under the lease ends, callTimeoutMs after the lease was taken, which a retry inside it must keep to.
export async function withClassLease<T>(classRef: DocumentReference, field: LeaseField, callTimeoutMs: number,
                                        budget: LeaseBudget, call: (endBy: number) => Promise<T>): Promise<T> {
  const holder = randomUUID();
  let takenAt = 0;
  for (;;) {
    const taken = await classRef.firestore.runTransaction(async tx => {
      const lease = (await tx.get(classRef)).get(leaseField(field));
      if (lease && lease.expiresAt > Date.now()) {
        return "held";
      }
      if (Date.now() > budget.deadline) {
        return "late";
      }
      takenAt = Date.now();
      tx.update(classRef, leaseField(field), { holder, expiresAt: takenAt + callTimeoutMs + FL_LEASE_MARGIN_MS });
      return "taken";
    });
    if (taken === "taken") {
      break;
    }
    if (taken === "late" || Date.now() + LEASE_POLL_MS > budget.deadline) {
      throw new ChatTurnError("SESSION_BUSY", "the class's ForeverLearning session is busy");
    }
    await sleep(LEASE_POLL_MS);
  }
  try {
    return await call(takenAt + callTimeoutMs);
  } finally {
    // A lease left behind expires on its own, so a failed release never costs the call its result.
    await releaseClassLease(classRef, field, holder).catch(e => {
      console.warn(`[fl] lease release on ${classRef.path} failed: ${e?.message ?? e}`);
    });
  }
}
