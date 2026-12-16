import { createHash, randomUUID } from "crypto";
import * as admin from "firebase-admin";

import { DeliveryFailure } from "./errors";
import { updateTutorMarks } from "./session";

type DocumentReference = admin.firestore.DocumentReference;

// One per conversation at {parentPath}/server/request: a recorded delivery holds the queue, so at
// most one ForeverLearning request is outstanding per conversation. Its key is never sent without it.
export interface Reservation {
  version: 1;
  // the unit's doc ids, in order
  sourceIds: string[];
  sessionId: string;
  // the class doc's record the session belongs to
  recordKey?: string;
  // the Idempotency-Key
  key: string;
  // the exact request body, exempt from indexing
  bodyJson: string;
  // sha256 of bodyJson
  bodyHash: string;
  // ForeverLearning's req_..., once the metadata event names it
  requestId?: string;
  // set by recovery: resend the saved body under its own key, or under a new one
  resend?: "same_key" | "new_key";
}

export type ReservationInput = Omit<Reservation, "version" | "sourceIds" | "bodyHash">;

export const reservationRef = (parentRef: DocumentReference) => parentRef.collection("server").doc("request");

export const bodyHash = (bodyJson: string) => createHash("sha256").update(bodyJson).digest("hex");

const damaged = () => new DeliveryFailure("blocked", "DELIVERY_UNCONFIRMED");

const sameIds = (a: unknown, b: string[]) =>
  Array.isArray(a) && a.length === b.length && a.every((id, i) => id === b[i]);

// The saved reservation for this unit, or a new one from build(), in a transaction. A saved
// reservation for other docs, or whose body no longer matches its hash, is damaged: blocked, never
// resent. A new reservation's key is marked as a tutor request on its session's record in the class
// doc in the same transaction, so no request is sent before its mark.
export async function reserve(ref: DocumentReference, sourceIds: string[], build: () => ReservationInput,
                              classRef?: DocumentReference): Promise<Reservation> {
  return ref.firestore.runTransaction(async tx => {
    const saved = (await tx.get(ref)).data() as Reservation | undefined;
    if (saved) {
      if (saved.version !== 1 || !sameIds(saved.sourceIds, sourceIds) || typeof saved.bodyJson !== "string"
          || bodyHash(saved.bodyJson) !== saved.bodyHash) {
        throw damaged();
      }
      return saved;
    }
    return writeReservation(tx, ref, sourceIds, build(), classRef);
  });
}

// Replaces the unit's reservation with a new request under a new key, marked as reserve marks one.
export async function replaceReservation(ref: DocumentReference, sourceIds: string[], input: ReservationInput,
                                         classRef: DocumentReference): Promise<Reservation> {
  return ref.firestore.runTransaction(async tx => writeReservation(tx, ref, sourceIds, input, classRef));
}

async function writeReservation(tx: admin.firestore.Transaction, ref: DocumentReference, sourceIds: string[],
                                input: ReservationInput, classRef?: DocumentReference): Promise<Reservation> {
  const classSnap = classRef && input.recordKey ? await tx.get(classRef) : undefined;
  if (classRef && classSnap && input.recordKey) {
    updateTutorMarks(tx, classRef, classSnap, input.recordKey, input.sessionId, { add: input.key });
  }
  const defined = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as ReservationInput;
  const reservation: Reservation = { ...defined, version: 1, sourceIds, bodyHash: bodyHash(input.bodyJson) };
  tx.set(ref, reservation);
  return reservation;
}

// Deletes a saved reservation for other docs when the conversation has no delivery. A send records a
// delivery first, and a delivery is cleared only with its reservation or by a retry that leaves its
// unit at the head of the queue; so this one's unit has left the queue unanswered, and nothing will
// send it again.
export async function discardUnsent(ref: DocumentReference, sourceIds: string[]): Promise<void> {
  const parentRef = ref.parent.parent;
  if (!parentRef) {
    return;
  }
  await ref.firestore.runTransaction(async tx => {
    const saved = await tx.get(ref);
    const parent = await tx.get(parentRef);
    if (saved.exists && !sameIds(saved.get("sourceIds"), sourceIds) && !parent.get("delivery")) {
      tx.delete(ref);
    }
  });
}

export async function noteRequestId(ref: DocumentReference, requestId: string): Promise<void> {
  await ref.update({ requestId });
}

// A new key for a resend that must not reuse the old one. The reservation then resends under that
// key, still marked as a recovery, and the new key replaces the old one among its session's marks.
export async function renewKey(ref: DocumentReference, classRef?: DocumentReference): Promise<Reservation> {
  const key = randomUUID();
  return ref.firestore.runTransaction(async tx => {
    const saved = (await tx.get(ref)).data() as Reservation | undefined;
    if (!saved) {
      throw damaged();
    }
    if (classRef && saved.recordKey) {
      updateTutorMarks(tx, classRef, await tx.get(classRef), saved.recordKey, saved.sessionId,
        { add: key, remove: saved.key });
    }
    tx.update(ref, { key, resend: "same_key", requestId: admin.firestore.FieldValue.delete() });
    const { requestId, ...rest } = saved;
    return { ...rest, key, resend: "same_key" };
  });
}
