// A conversation's delivery record (the parent's `delivery` map) and its transcript notices: written
// when a provider's turn is dispatched and when its outcome must be recorded instead of stepped over.
import { randomUUID } from "crypto";
import * as admin from "firebase-admin";

import type { DrainContext } from "./drain";
import { DeliveryFailure } from "./fl/errors";
import { reservationRef } from "./fl/reservation";
import { pickOwnerFields } from "./owner";
import { ChatUnit } from "./provider";
import { SessionDoc, addSessionWrite, sessionRef } from "./session";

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

// Written at dispatch so the session names the provider a recovery control goes to.
export interface DeliverySession {
  fields: Omit<SessionDoc, "providerState">;
  providerId: string;
  state: Record<string, unknown>;
}

export async function recordPending(ctx: DrainContext, unit: ChatUnit, turnSession: DeliverySession,
                                    requestId?: string): Promise<void> {
  const batch = admin.firestore().batch();
  batch.set(ctx.parentRef, { delivery: newDelivery(sourceOf(unit).id, "unknown", "REQUEST_PENDING", requestId) },
    { merge: true });
  addSessionWrite(batch, sessionRef(ctx.parentRef), turnSession.fields, turnSession.providerId, turnSession.state);
  await batch.commit();
}

// One batch: the delivery, status "error", the lock's release and a new notice keyed by the delivery's
// id, so a message that fails again gets a second notice and an earlier one is never rewritten.
async function writeFailure(ctx: DrainContext, messageId: string, message: Record<string, any>,
                            f: DeliveryFailure): Promise<void> {
  const delivery = newDelivery(messageId, f.state, f.code, f.requestId);
  const batch = admin.firestore().batch();
  batch.set(ctx.parentRef, { delivery, status: "error", lockedAt: FieldValue.delete() }, { merge: true });
  batch.set(ctx.messagesCol.doc(`delivery-${delivery.id}`), {
    kind: "delivery", notice: f.state, sourceMessageId: messageId, code: f.code, resolved: false,
    activityId: message.activityId, pageId: message.pageId, createdAt: FieldValue.serverTimestamp(),
    ...pickOwnerFields(message),
  });
  await batch.commit();
}

export async function recordFailure(ctx: DrainContext, unit: ChatUnit, f: DeliveryFailure): Promise<void> {
  const source = sourceOf(unit);
  await writeFailure(ctx, source.id, source.data(), f);
}

// Whether the queue may drain. A delivery left at REQUEST_PENDING belongs to a drain that died after
// dispatch, so it becomes an unconfirmed failure the student can recover from, naming the request id
// the saved request recorded if the delivery has none, unless its message is gone and there is
// nothing to recover; any other delivery holds the queue until a recovery control
// clears it.
export async function deliveryFence(ctx: DrainContext, parent: Record<string, any>): Promise<"drain" | "held"> {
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
    const requestId = delivery.requestId ?? (await reservationRef(ctx.parentRef).get()).get("requestId");
    await writeFailure(ctx, delivery.messageId, message,
      new DeliveryFailure("unknown", "DELIVERY_UNCONFIRMED", requestId));
    return "held";
  }
  await ctx.parentRef.set({ status: "error", lockedAt: FieldValue.delete() }, { merge: true });
  return "held";
}
