import * as admin from "firebase-admin";
import { randomUUID } from "crypto";

import { Conversation } from "./conversation";

type DocumentReference = admin.firestore.DocumentReference;
type WriteBatch = admin.firestore.WriteBatch;

export interface LearnerDoc {
  owner: Record<string, any>;
  learnerId: string;
  providerState?: Record<string, Record<string, unknown>>;
}

const CLASS_FIELDS = ["platform_id", "platform_user_id", "context_id"];
const GRPC_ALREADY_EXISTS = 6;

// The student's server-only doc for one class, shared by their conversations in every offering of
// the class. Null for anything but a learner conversation with a usable class id.
export function learnerRef(
  db: admin.firestore.Firestore, c: Conversation, owner: Record<string, any>
): DocumentReference | null {
  if (c.type !== "learner" || owner.run_key !== undefined || !owner.platform_id) {
    return null;
  }
  const ctx = String(owner.context_id ?? "");
  if (ctx === "" || ctx.includes("/")) {
    return null;
  }
  return db.doc(`sources/${c.source}/chats/${c.uid}/classes/${ctx}`);
}

// Reads the class doc, creating it with a fresh pseudonym the first time. create() fails when
// another drain created it first, and the re-read returns that drain's id, so a class has one.
export async function ensureLearner(ref: DocumentReference, owner: Record<string, any>): Promise<LearnerDoc> {
  const snap = await ref.get();
  if (snap.exists) {
    return snap.data() as LearnerDoc;
  }
  const doc: LearnerDoc = {
    owner: Object.fromEntries(CLASS_FIELDS.filter(f => owner[f] !== undefined).map(f => [f, owner[f]])),
    learnerId: `ap-${randomUUID()}`,
  };
  try {
    await ref.create({
      ...doc,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return doc;
  } catch (e: any) {
    if (e?.code !== GRPC_ALREADY_EXISTS) {
      throw e;
    }
    return (await ref.get()).data() as LearnerDoc;
  }
}

// Replaces one provider's state on a session or class doc, leaving the other providers' state alone.
export function providerStateWrite(providerId: string, state: Record<string, unknown>) {
  return {
    data: { providerState: { [providerId]: state }, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
    options: { mergeFields: [new admin.firestore.FieldPath("providerState", providerId), "updatedAt"] },
  };
}

export function addLearnerStateWrite(batch: WriteBatch, ref: DocumentReference, providerId: string,
                                     state: Record<string, unknown>): void {
  const { data, options } = providerStateWrite(providerId, state);
  batch.set(ref, data, options);
}
