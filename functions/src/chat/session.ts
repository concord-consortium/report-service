import * as admin from "firebase-admin";

import { ConversationType } from "./conversation";
import { ClassWrite } from "./provider";

type DocumentReference = admin.firestore.DocumentReference;
type WriteBatch = admin.firestore.WriteBatch;

// The server-only doc at {parent}/server/session: who the conversation belongs to, which assistant
// entry and provider it runs on, each provider's opaque state and the entry it belongs to, the
// provider that wrote the conversation's latest delivery record, and the message a retry resends.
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
  providerEntries?: Record<string, string | null>;
  // kept here rather than on the parent's delivery, which the student can read
  deliveryProvider?: DeliveryProvider;
  // set by an accepted retry: the message goes back through the provider that sent it
  resend?: Resend;
  // the run each interactive's last event turn was for, by interactive_id
  eventRuns?: Record<string, string>;
  // the activity the conversation last saw, kept outside providerState so a change of entry keeps it
  activityCurrent?: string;
}

export interface Resend {
  messageId: string;
  provider: string;
  noticeId?: string;
}

export interface DeliveryProvider {
  deliveryId: string;
  provider: string;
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

// The entry a provider's state belongs to, or undefined when the session has none for it. A session
// written before providerEntries knows only its last turn's entry.
export function providerEntryOf(session: Partial<SessionDoc>, providerId: string): string | null | undefined {
  return session.providerEntries && providerId in session.providerEntries
    ? session.providerEntries[providerId]
    : session.provider === providerId ? session.assistantId ?? null : undefined;
}

// The state a turn on this provider and entry continues: none when the provider's state belongs to
// another entry.
export function providerStateFor(session: Partial<SessionDoc>, providerId: string,
                                 entryId: string | null): Record<string, unknown> {
  return providerEntryOf(session, providerId) === entryId ? session.providerState?.[providerId] ?? {} : {};
}

// Adds the session write to a batch: the identity and routing fields are merged beside the provider's
// state and the entry that state belongs to.
export function addSessionWrite(batch: WriteBatch, ref: DocumentReference,
                                fields: Omit<SessionDoc, "providerState" | "providerEntries">,
                                providerId: string, state: Record<string, unknown>): void {
  // An undefined value is rejected by the Admin SDK, and a mergeFields path missing from the data
  // throws, so absent fields are dropped before both are built.
  const present = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  const { data, options } = providerStateWrite(providerId, state);
  batch.set(ref, { ...present, ...data, providerEntries: { [providerId]: fields.assistantId } }, {
    mergeFields: [
      ...Object.keys(present).map(k => new admin.firestore.FieldPath(k)),
      ...options.mergeFields,
      new admin.firestore.FieldPath("providerEntries", providerId),
    ],
  });
}

// A WriteBatch or a Transaction.
interface DocWriter {
  set(ref: DocumentReference, data: Record<string, unknown>): unknown;
  delete(ref: DocumentReference): unknown;
}

// Writes a provider's server-only docs under {parent}/server/: a map sets the doc whole, null deletes it.
export function addServerDocWrites(writer: DocWriter, parentRef: DocumentReference,
                                   docs: Record<string, Record<string, unknown> | null> | undefined): void {
  for (const [id, data] of Object.entries(docs ?? {})) {
    const ref = parentRef.collection("server").doc(id);
    if (data) {
      writer.set(ref, data);
    } else {
      writer.delete(ref);
    }
  }
}

export function addClassWrites(batch: WriteBatch, classRef: DocumentReference | undefined,
                               writes: ClassWrite[] | undefined): void {
  if (!classRef) {
    return;
  }
  for (const { path, data, mergeFields } of writes ?? []) {
    const ref = path === "" ? classRef : classRef.firestore.doc(`${classRef.path}/${path}`);
    if (data === null) {
      batch.delete(ref);
    } else if (mergeFields) {
      batch.set(ref, data, { mergeFields });
    } else {
      batch.set(ref, data);
    }
  }
}

// Sets the provider that wrote a delivery record, or deletes the field when the writer is not known,
// so a recovery for that delivery is routed by the session's provider.
export function addDeliveryProviderWrite(batch: WriteBatch, ref: DocumentReference, deliveryId: string,
                                         providerId: string | undefined): void {
  const deliveryProvider: DeliveryProvider | admin.firestore.FieldValue = providerId
    ? { deliveryId, provider: providerId }
    : admin.firestore.FieldValue.delete();
  batch.set(ref, { deliveryProvider }, { mergeFields: ["deliveryProvider"] });
}
