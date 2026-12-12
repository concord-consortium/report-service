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

// Replaces one provider's state on a session or class doc whole (mergeFields), so a provider can drop
// keys, leaving the other providers' state alone.
export function providerStateWrite(providerId: string, state: Record<string, unknown>) {
  return {
    data: { providerState: { [providerId]: state }, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
    options: { mergeFields: [new admin.firestore.FieldPath("providerState", providerId), "updatedAt"] },
  };
}

// Adds the session write to a batch: the identity and routing fields are merged beside the provider's state.
export function addSessionWrite(batch: WriteBatch, ref: DocumentReference, fields: Omit<SessionDoc, "providerState">,
                                providerId: string, state: Record<string, unknown>): void {
  // An undefined value is rejected by the Admin SDK, and a mergeFields path missing from the data
  // throws, so absent fields are dropped before both are built.
  const present = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  const { data, options } = providerStateWrite(providerId, state);
  batch.set(ref, { ...present, ...data }, {
    mergeFields: [...Object.keys(present).map(k => new admin.firestore.FieldPath(k)), ...options.mergeFields],
  });
}
