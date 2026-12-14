// Relays a learner's delivery receipts (the Activity Player's receipt docs) to ForeverLearning, bound
// to the reply they name through that reply's server-only record. Takes neither the conversation lock
// nor the class lease, so a receipt never waits behind a turn.
import * as admin from "firebase-admin";

import { Conversation } from "../conversation";
import { learnerRef } from "../learner";
import { pickOwnerFields, sameOwner } from "../owner";
import { ApDeliveryRequest, FlClient, isRefusal } from "./client";
import { FL_DELIVERY_ATTEMPTS, FL_DELIVERY_RETRY_DELAY_MS } from "./constants";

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

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Of two receipts about the same reply, a reservation governs a final receipt about the same component,
// and the same step unless the final receipt names none (a message's, a directive's, or a whole-tour
// dismissal).
const governs = (reservation: admin.firestore.DocumentData, final: admin.firestore.DocumentData) =>
  reservation.status === "reserved" && final.status !== "reserved" && reservation.component === final.component
  && (String(final.stepId ?? "") === "" || String(reservation.stepId ?? "") === String(final.stepId));

// The receipt docs about the same reply.
async function replyReceipts(snap: Snap, sourceMessageId: unknown) {
  return (await snap.ref.parent.where("kind", "==", "receipt").where("sourceMessageId", "==", sourceMessageId).get()).docs;
}

// ForeverLearning refuses a final receipt that reaches it before its reservation, so a final receipt
// is relayed only once a reservation governing it has mayPresent; one with no reservation never is.
async function reservationAnswered(snap: Snap, receipt: admin.firestore.DocumentData): Promise<boolean> {
  return (await replyReceipts(snap, receipt.sourceMessageId))
    .some(r => governs(r.data(), receipt) && typeof r.get("mayPresent") === "boolean");
}

// On a reserved receipt ForeverLearning's may_present is written back as mayPresent, and a reserved
// receipt that cannot be relayed gets mayPresent false, so the Activity Player never waits on it. A
// final receipt waits for its reservation's mayPresent (reservationAnswered); once that is written,
// the final receipts held for it are relayed. Each receipt doc is relayed at most once. Within that
// relay, a delivery call that errors or times out is made again identically, since the first may have
// landed; a refusal is not, since none was created. A reservation whose repeated call answers false
// had landed on an earlier call, so the reply is not presented and the backend closes it as
// unavailable: the Activity Player writes nothing more for a reply it may not present.
export function createReceiptRelay(client: FlClient, db: admin.firestore.Firestore,
                                   opts: { retryDelayMs?: number } = {}): ReceiptRelay {
  const retryDelayMs = opts.retryDelayMs ?? FL_DELIVERY_RETRY_DELAY_MS;
  const deliver = async (learnerId: string, sessionId: string, request: ApDeliveryRequest) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return { ...await client.delivery(learnerId, sessionId, request), repeated: attempt > 1 };
      } catch (e) {
        if (attempt >= FL_DELIVERY_ATTEMPTS || isRefusal(e)) {
          throw e;
        }
        await sleep(retryDelayMs);
      }
    }
  };

  const relay: ReceiptRelay = async (snap, conversation) => {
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
    const reserved = receipt.status === "reserved";
    if (!reserved && !await reservationAnswered(snap, receipt)) {
      console.warn(`[fl] receipt ${snap.id} on ${parentRef.path} held: its reservation is not answered`);
      return;
    }
    if (!await claim(snap)) {
      return;
    }
    const answered = async (mayPresent: boolean) => {
      await snap.ref.update({ mayPresent });
      const held = (await replyReceipts(snap, receipt.sourceMessageId)).filter(d => governs(receipt, d.data()));
      for (const final of held) {
        await relay(final, conversation).catch(e => {
          console.warn(`[fl] held receipt ${final.id} on ${parentRef.path} not relayed: ${e?.message ?? e}`);
        });
      }
    };
    const notRelayed = async (why: string) => {
      console.warn(`[fl] receipt ${snap.id} on ${parentRef.path} not relayed: ${why}`);
      if (reserved) {
        await answered(false);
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
      const request: ApDeliveryRequest = {
        request_id: record.requestId, component, step_id: stepId, status: receipt.status,
        binding: { page_visit_id: receipt.pageVisitId, ...binding },
      };
      const { mayPresent, repeated } = await deliver(learnerId, record.sessionId, request);
      await snap.ref.update({ relayedAt: admin.firestore.FieldValue.serverTimestamp() });
      if (reserved && repeated && !mayPresent) {
        await deliver(learnerId, record.sessionId, { ...request, status: "unavailable" });
      }
      if (reserved) {
        await answered(mayPresent);
      }
    } catch (e: any) {
      await notRelayed(e?.message ?? String(e));
    }
  };
  return relay;
}
