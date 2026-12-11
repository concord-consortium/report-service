import * as admin from "firebase-admin";

import { ConversationType } from "./conversation";

type DocumentReference = admin.firestore.DocumentReference;
type WriteBatch = admin.firestore.WriteBatch;

// The server-only doc at {parent}/server/session: who the conversation belongs to, which assistant
// entry and provider it runs on, and each provider's opaque state.
export interface SessionDoc {
  conversationType: ConversationType;
  uid?: string;
  offeringId?: string;
  activityId?: number | string;
  pageId?: number | string;
  owner: Record<string, any>;
  assistantId: string | null;
  provider: string;
  providerState?: Record<string, Record<string, unknown>>;
}

export const sessionRef = (parentRef: DocumentReference) => parentRef.collection("server").doc("session");

export async function readSession(ref: DocumentReference): Promise<Partial<SessionDoc>> {
  return ((await ref.get()).data() ?? {}) as Partial<SessionDoc>;
}

// Adds the session write to a batch: the identity and routing fields are merged, and the
// provider's state replaces providerState.<id> whole (mergeFields), so a provider can drop keys.
export function addSessionWrite(batch: WriteBatch, ref: DocumentReference, fields: Omit<SessionDoc, "providerState">,
                                providerId: string, state: Record<string, unknown>): void {
  // An undefined value is rejected by the Admin SDK, and a mergeFields path missing from the data
  // throws, so absent fields are dropped before both are built.
  const present = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  const data = {
    ...present,
    providerState: { [providerId]: state },
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  const paths = [...Object.keys(present), "updatedAt"].map(k => new admin.firestore.FieldPath(k));
  batch.set(ref, data, { mergeFields: [...paths, new admin.firestore.FieldPath("providerState", providerId)] });
}
