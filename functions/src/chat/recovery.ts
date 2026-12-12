import * as admin from "firebase-admin";

import { asProviderError } from "./codes";
import type { DrainContext } from "./drain";
import { LearnerDoc } from "./learner";
import { pickOwnerFields } from "./owner";
import { RecoveryDisposition, RecoveryResult } from "./provider";
import { DEFAULT_PROVIDER_ID } from "./provider-ids";
import { SessionDoc, providerStateWrite, sessionRef } from "./session";

type DocumentReference = admin.firestore.DocumentReference;
type Snap = admin.firestore.DocumentSnapshot;

// A recovery control is consumed once: processedAt and disposition are set in a transaction that
// first checks processedAt is absent. Runs under the conversation lock, in the drain's order with
// every turn, and the drain takes only unconsumed controls, so a redelivered event changes nothing.
export async function runRecovery(ctx: DrainContext, control: admin.firestore.QueryDocumentSnapshot,
                                  parent: Record<string, any>, session: Partial<SessionDoc>,
                                  learner: { ref: DocumentReference; doc: LearnerDoc } | null
): Promise<RecoveryDisposition> {
  const providerId = session.provider ?? DEFAULT_PROVIDER_ID;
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
    result.learnerState && learner?.ref, result.learnerState);
  return result.disposition;
}

export async function consumeControl(control: Snap, disposition: RecoveryDisposition,
                                     providerId?: string,
                                     sessionDoc?: DocumentReference, state?: Record<string, unknown>,
                                     learnerDoc?: DocumentReference, learnerState?: Record<string, unknown>
): Promise<boolean> {
  return admin.firestore().runTransaction(async tx => {
    const fresh = await tx.get(control.ref);
    if (fresh.get("processedAt") !== undefined) {
      return false;
    }
    tx.update(control.ref, { processedAt: admin.firestore.FieldValue.serverTimestamp(), disposition });
    for (const [ref, value] of [[sessionDoc, state], [learnerDoc, learnerState]] as const) {
      if (ref && value && providerId) {
        const { data, options } = providerStateWrite(providerId, value);
        tx.set(ref, data, options);
      }
    }
    return true;
  });
}
