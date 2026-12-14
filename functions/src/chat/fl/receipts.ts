// Relays a learner's delivery receipts (the Activity Player's receipt docs) to ForeverLearning, bound
// to the reply they name through that reply's server-only record. Takes neither the conversation lock
// nor the class lease, so a receipt never waits behind a turn.
import * as admin from "firebase-admin";

import { Conversation } from "../conversation";
import { learnerRef } from "../learner";
import { pickOwnerFields, sameOwner } from "../owner";
import { ApDeliveryRequest, FlClient } from "./client";

type Snap = admin.firestore.DocumentSnapshot;
type Binding = Pick<ApDeliveryRequest["binding"], "interactive_id" | "basis">;

// A receipt's component and step id are the learner's: only the record's own keys may match them.
const own = (map: Record<string, any> | undefined, key: string) =>
  map && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;

// The binding a receipt's component and step name in the reply record: "unsupported" for a whole-tour
// receipt other than a dismissal, which ForeverLearning does not accept, and null when the record has
// no such directive or step.
function bindingOf(record: Record<string, any>, component: string, stepId: string,
                   status: string): Binding | "unsupported" | null {
  if (component === "message") {
    return { interactive_id: null, basis: null };
  }
  const directive = own(record.directives, component);
  if (!directive) {
    return null;
  }
  const basis = directive.basis ?? null;
  if (directive.op !== "tour") {
    return { interactive_id: directive.interactive_id ?? null, basis };
  }
  if (stepId === "") {
    return status === "dismissed" ? { interactive_id: directive.interactive_id ?? null, basis } : "unsupported";
  }
  const step = own(directive.steps, stepId);
  return step ? { interactive_id: step.interactive_id ?? null, basis } : null;
}

export type ReceiptRelay = (snap: Snap, conversation: Conversation) => Promise<void>;

// Claims a receipt for one relay: a create event delivered again carries the doc as first created, so
// the claim reads the doc as it is now.
async function claim(snap: Snap): Promise<boolean> {
  return snap.ref.firestore.runTransaction(async tx => {
    const now = (await tx.get(snap.ref)).data();
    if (!now || now.relayingAt !== undefined || now.relayedAt !== undefined) {
      return false;
    }
    tx.update(snap.ref, { relayingAt: admin.firestore.FieldValue.serverTimestamp() });
    return true;
  });
}

// On a reserved receipt ForeverLearning's may_present is written back as mayPresent, and a reserved
// receipt that cannot be relayed gets mayPresent false, so the Activity Player never waits on it. Each
// receipt is relayed at most once, whatever happens to the attempt.
export function createReceiptRelay(client: FlClient, db: admin.firestore.Firestore): ReceiptRelay {
  return async (snap, conversation) => {
    const receipt = snap.data();
    if (!receipt) {
      return;
    }
    const parentRef = db.doc(conversation.parentPath);
    const parent = (await parentRef.get()).data();
    if (!parent || !sameOwner(pickOwnerFields(parent), receipt)) {
      console.warn(`[fl] receipt ${snap.id} is not owned by ${parentRef.path}; ignored`);
      return;
    }
    if (!await claim(snap)) {
      return;
    }
    const reserved = receipt.status === "reserved";
    const notRelayed = async (why: string) => {
      console.warn(`[fl] receipt ${snap.id} on ${parentRef.path} not relayed: ${why}`);
      if (reserved) {
        await snap.ref.update({ mayPresent: false });
      }
    };
    try {
      const record = (await parentRef.collection("server").doc(`reply-${receipt.sourceMessageId}`).get()).data();
      if (!record) {
        await notRelayed(`no reply record for ${receipt.sourceMessageId}`);
        return;
      }
      if (record.disposition === "no_reply") {
        await notRelayed(`${receipt.sourceMessageId} is a no_reply, which takes no receipts`);
        return;
      }
      const component = String(receipt.component);
      const stepId = String(receipt.stepId ?? "");
      const binding = bindingOf(record, component, stepId, receipt.status);
      if (binding === "unsupported") {
        await notRelayed(`a whole-tour ${receipt.status} with an empty step id is not supported`);
        return;
      }
      if (!binding) {
        await notRelayed(`the reply has no ${component}${stepId ? ` step ${stepId}` : ""}`);
        return;
      }
      const classRef = learnerRef(db, conversation, pickOwnerFields(parent));
      const learnerId = classRef && (await classRef.get()).get("learnerId");
      if (typeof learnerId !== "string") {
        await notRelayed("no learner class doc");
        return;
      }
      const { mayPresent } = await client.delivery(learnerId, record.sessionId, {
        request_id: record.requestId, component, step_id: stepId, status: receipt.status,
        binding: { page_visit_id: receipt.pageVisitId, ...binding },
      });
      await snap.ref.update({
        relayedAt: admin.firestore.FieldValue.serverTimestamp(),
        ...(reserved ? { mayPresent } : {}),
      });
    } catch (e: any) {
      await notRelayed(e?.message ?? String(e));
    }
  };
}
