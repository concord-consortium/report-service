import { randomUUID } from "crypto";
import * as admin from "firebase-admin";
import { setTimeout as sleep } from "timers/promises";

import { ChatTurnError } from "../codes";
import { FL_LEASE_MARGIN_MS, FL_LEASE_WAIT_MS } from "./constants";

type DocumentReference = admin.firestore.DocumentReference;

// One ForeverLearning call at a time per class session: a lease in the learner class doc's
// providerState.foreverlearning, taken in a transaction before each call and released after it.
const LEASE_FIELD = "providerState.foreverlearning.lease";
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
async function releaseClassLease(classRef: DocumentReference, holder: string): Promise<void> {
  await classRef.firestore.runTransaction(async tx => {
    if ((await tx.get(classRef)).get(`${LEASE_FIELD}.holder`) === holder) {
      tx.update(classRef, LEASE_FIELD, admin.firestore.FieldValue.delete());
    }
  });
}

// Throws ChatTurnError("SESSION_BUSY") without calling `call` when the lease cannot be had by the
// budget's deadline, checked in the transaction that takes it, so no lease is taken after it. A lease
// past its expiresAt belongs to a holder that died and is taken over.
export async function withClassLease<T>(classRef: DocumentReference, callTimeoutMs: number,
                                        budget: LeaseBudget, call: () => Promise<T>): Promise<T> {
  const holder = randomUUID();
  for (;;) {
    const taken = await classRef.firestore.runTransaction(async tx => {
      const lease = (await tx.get(classRef)).get(LEASE_FIELD);
      if (lease && lease.expiresAt > Date.now()) {
        return "held";
      }
      if (Date.now() > budget.deadline) {
        return "late";
      }
      tx.update(classRef, LEASE_FIELD, { holder, expiresAt: Date.now() + callTimeoutMs + FL_LEASE_MARGIN_MS });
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
    return await call();
  } finally {
    // A lease left behind expires on its own, so a failed release never costs the call its result.
    await releaseClassLease(classRef, holder).catch(e => {
      console.warn(`[fl] lease release on ${classRef.path} failed: ${e?.message ?? e}`);
    });
  }
}
