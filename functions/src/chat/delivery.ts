// A conversation's delivery record (the parent's `delivery` map) and its transcript notices: written
// when a provider's turn is dispatched and when its outcome must be recorded instead of stepped over.
import { randomUUID } from "crypto";
import * as admin from "firebase-admin";

import type { DrainContext } from "./drain";
import { DeliveryFailure } from "./fl/errors";
import { reservationRef } from "./fl/reservation";
import { pickOwnerFields } from "./owner";
import { ChatUnit } from "./provider";
import { SessionDoc, addDeliveryProviderWrite, addSessionWrite, sessionRef } from "./session";

const FieldValue = admin.firestore.FieldValue;

// Thrown once a failure is recorded: the conversation's status is already written and its lock
// released, so nothing above the drain may write either.
export class RecordedDelivery extends Error {
  constructor(public readonly failure: DeliveryFailure) {
    super(failure.message);
    this.name = "RecordedDelivery";
    Object.setPrototypeOf(this, RecordedDelivery.prototype);
  }
}

// A turn's last doc: the message a delivery and its notice name.
const sourceOf = (unit: ChatUnit) => unit.docs[unit.docs.length - 1];

const newDelivery = (messageId: string, state: string, code: string, requestId?: string) => ({
  id: randomUUID(), messageId, state, code, ...(requestId ? { requestId } : {}),
});

// The session write a turn's pending delivery commits with.
export interface DeliverySession {
  fields: Omit<SessionDoc, "providerState" | "providerEntries">;
  providerId: string;
  state: Record<string, unknown>;
}

export async function recordPending(ctx: DrainContext, unit: ChatUnit, turnSession: DeliverySession,
                                    requestId?: string): Promise<void> {
  const batch = admin.firestore().batch();
  const delivery = newDelivery(sourceOf(unit).id, "unknown", "REQUEST_PENDING", requestId);
  batch.set(ctx.parentRef, { delivery }, { mergeFields: ["delivery"] });
  addSessionWrite(batch, sessionRef(ctx.parentRef), turnSession.fields, turnSession.providerId, turnSession.state);
  addDeliveryProviderWrite(batch, sessionRef(ctx.parentRef), delivery.id, turnSession.providerId);
  await batch.commit();
}

// The drain's idle work, run while it still holds the lock, before a write that releases it.
export type BeforeRelease = () => Promise<void>;

// One batch: the delivery, the provider that wrote it, status "error", the lock's release and a new
// notice keyed by the delivery's id, so a message that fails again gets a second notice and an earlier
// one is never rewritten.
async function writeFailure(ctx: DrainContext, messageId: string, message: Record<string, any>,
                            f: DeliveryFailure, providerId: string | undefined, beforeRelease: BeforeRelease): Promise<void> {
  await beforeRelease();
  const delivery = newDelivery(messageId, f.state, f.code, f.requestId);
  const batch = admin.firestore().batch();
  addDeliveryProviderWrite(batch, sessionRef(ctx.parentRef), delivery.id, providerId);
  batch.set(ctx.parentRef, { delivery, status: "error", lockedAt: FieldValue.delete() },
    { mergeFields: ["delivery", "status", "lockedAt"] });
  batch.set(ctx.messagesCol.doc(`delivery-${delivery.id}`), {
    kind: "delivery", notice: f.state, sourceMessageId: messageId, code: f.code, resolved: false,
    activityId: message.activityId, pageId: message.pageId, createdAt: FieldValue.serverTimestamp(),
    ...pickOwnerFields(message),
  });
  await batch.commit();
}

export async function recordFailure(ctx: DrainContext, unit: ChatUnit, f: DeliveryFailure,
                                    providerId: string | undefined, beforeRelease: BeforeRelease): Promise<void> {
  const source = sourceOf(unit);
  await writeFailure(ctx, source.id, source.data(), f, providerId, beforeRelease);
}

// A turn recorded as pending may have reached the provider, whatever failed after: its outcome is
// unknown, so the student checks the same request rather than sending a new one. The request id is
// the pending delivery's, else the saved request's.
export async function unconfirmedPending(ctx: DrainContext, requestId?: string): Promise<DeliveryFailure> {
  const id = requestId ?? (await reservationRef(ctx.parentRef).get()).get("requestId");
  return new DeliveryFailure("unknown", "DELIVERY_UNCONFIRMED", id);
}

// A delivery left at REQUEST_PENDING is a dead drain's: it becomes an unknown failure the student
// can recover, naming the saved request's id if it has none and keeping the provider recorded for it,
// or is cleared if its message is gone. Any other delivery holds the queue.
export async function deliveryFence(ctx: DrainContext, parent: Record<string, any>, session: Partial<SessionDoc>,
                                    beforeRelease: BeforeRelease): Promise<"drain" | "held"> {
  const delivery = parent.delivery;
  if (!delivery) {
    return "drain";
  }
  if (delivery.code === "REQUEST_PENDING") {
    const message = (await ctx.messagesCol.doc(delivery.messageId).get()).data();
    if (!message) {
      await ctx.parentRef.set({ delivery: FieldValue.delete() }, { merge: true });
      return "drain";
    }
    const recorded = session.deliveryProvider;
    const providerId = recorded && recorded.deliveryId === delivery.id ? recorded.provider : undefined;
    await writeFailure(ctx, delivery.messageId, message, await unconfirmedPending(ctx, delivery.requestId), providerId,
      beforeRelease);
    return "held";
  }
  await beforeRelease();
  await ctx.parentRef.set({ status: "error", lockedAt: FieldValue.delete() }, { merge: true });
  return "held";
}
