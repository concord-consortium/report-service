import * as admin from "firebase-admin";

import { asProviderError } from "./codes";
import type { DrainContext } from "./drain";
import { LearnerDoc } from "./learner";
import { pickOwnerFields } from "./owner";
import { RecoveryDisposition, RecoveryEffects, RecoveryResult } from "./provider";
import { DEFAULT_PROVIDER_ID } from "./provider-ids";
import { SessionDoc, addServerDocWrites, providerStateWrite, sessionRef } from "./session";

type DocumentReference = admin.firestore.DocumentReference;
type Snap = admin.firestore.DocumentSnapshot;
type Transaction = admin.firestore.Transaction;
const FieldValue = admin.firestore.FieldValue;

// The provider recorded as writing the delivery a control's recoveryId names, or null when the record
// names another delivery. With no record, the control goes to the session's provider, whose own check
// of the control against the parent's delivery decides it.
export function recoveryProviderId(control: Snap, session: Partial<SessionDoc>): string | null {
  const recorded = session.deliveryProvider;
  if (!recorded) {
    return session.provider ?? DEFAULT_PROVIDER_ID;
  }
  return recorded.deliveryId === control.get("recoveryId") ? recorded.provider : null;
}

// A recovery control is consumed once: processedAt and disposition are set in a transaction that
// first checks processedAt is absent, so a redelivered event changes nothing.
export async function runRecovery(ctx: DrainContext, control: admin.firestore.QueryDocumentSnapshot,
                                  parent: Record<string, any>, session: Partial<SessionDoc>,
                                  learner: { ref: DocumentReference; doc: LearnerDoc } | null
): Promise<RecoveryDisposition> {
  const providerId = recoveryProviderId(control, session);
  if (providerId === null) {
    await consumeControl(control, "stale_or_invalid");
    return "stale_or_invalid";
  }
  const provider = ctx.providers.get(providerId);
  const result: RecoveryResult = provider
    ? await asProviderError(() => provider.recover({
        conversation: ctx.conversation,
        control,
        owner: pickOwnerFields(parent),
        parent,
        session,
        state: session.providerState?.[providerId] ?? {},
        learner: learner && {
          learnerId: learner.doc.learnerId,
          state: learner.doc.providerState?.[providerId] ?? {},
        },
      }))
    : { disposition: "stale_or_invalid" };
  await consumeControl(control, result.disposition, providerId,
    result.state && sessionRef(ctx.parentRef), result.state,
    result.learnerState && learner?.ref, result.learnerState,
    ctx.parentRef, result.disposition === "accepted" ? result.effects : undefined);
  return result.disposition;
}

function writeEffects(tx: Transaction, control: Snap, parentRef: DocumentReference, effects: RecoveryEffects,
                      past: Snap | undefined, notice: Snap | undefined): void {
  const messages = parentRef.collection("messages");
  const parentFields: Record<string, unknown> = {};
  if (effects.clearDelivery) {
    parentFields.delivery = FieldValue.delete();
  }
  if (past?.exists) {
    parentFields.lastProcessedCreatedAt = past.get("createdAt");
    parentFields.lastProcessedMessageId = past.id;
  }
  if (Object.keys(parentFields).length > 0) {
    tx.set(parentRef, parentFields, { merge: true });
  }
  addServerDocWrites(tx, parentRef, effects.serverDocs);
  if (effects.resolveNotice && notice?.exists) {
    tx.update(notice.ref, { resolved: true, resolution: effects.resolveNotice.resolution });
  }
  if (effects.newSessionNotice) {
    tx.set(messages.doc(`new-session-${control.id}`), {
      kind: "delivery", notice: "new_session", resolved: true,
      activityId: control.get("activityId"), pageId: control.get("pageId"),
      createdAt: FieldValue.serverTimestamp(), ...pickOwnerFields(control.data()),
    });
  }
}

export async function consumeControl(control: Snap, disposition: RecoveryDisposition,
                                     providerId?: string,
                                     sessionDoc?: DocumentReference, state?: Record<string, unknown>,
                                     learnerDoc?: DocumentReference, learnerState?: Record<string, unknown>,
                                     parentRef?: DocumentReference, effects?: RecoveryEffects
): Promise<boolean> {
  return admin.firestore().runTransaction(async tx => {
    const fresh = await tx.get(control.ref);
    if (fresh.get("processedAt") !== undefined) {
      return false;
    }
    const messages = parentRef?.collection("messages");
    const past = messages && effects?.advancePastMessageId
      ? await tx.get(messages.doc(effects.advancePastMessageId)) : undefined;
    const notice = messages && effects?.resolveNotice
      ? await tx.get(messages.doc(effects.resolveNotice.noticeId)) : undefined;
    tx.update(control.ref, { processedAt: FieldValue.serverTimestamp(), disposition });
    for (const [ref, value] of [[sessionDoc, state], [learnerDoc, learnerState]] as const) {
      if (ref && value && providerId) {
        const { data, options } = providerStateWrite(providerId, value);
        tx.set(ref, data, options);
      }
    }
    if (parentRef && effects) {
      writeEffects(tx, fresh, parentRef, effects, past, notice);
      if (effects.clearDelivery) {
        const resend = effects.resendMessageId && providerId
          ? {
            messageId: effects.resendMessageId, provider: providerId,
            ...(effects.resendNoticeId ? { noticeId: effects.resendNoticeId } : {}),
          }
          : FieldValue.delete();
        tx.set(sessionRef(parentRef), { resend }, { mergeFields: ["resend"] });
      }
    }
    return true;
  });
}
