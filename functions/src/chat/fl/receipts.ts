// Relays a learner's delivery receipts (the Activity Player's receipt docs) to ForeverLearning, bound
// to the reply they name through that reply's server-only record. Takes neither the conversation lock
// nor the class lease, so a receipt never waits behind a turn.
import * as admin from "firebase-admin";
import { setTimeout as sleep } from "timers/promises";

import { Conversation } from "../conversation";
import { learnerRef } from "../learner";
import { pickOwnerFields, sameOwner } from "../owner";
import { ApDeliveryRequest, FlClient, isRefusal } from "./client";
import {
  DEAD_RELAY_WINDOW_MS, FL_DELIVERY_ATTEMPTS, FL_DELIVERY_RETRY_DELAY_MS, FL_RECEIPT_RELAYS, STALE_LOCK_MS,
} from "./constants";

// Dead relays one receipt finishes; any left wait for the conversation's next receipt.
const DEAD_RELAY_LIMIT = 20;

type Snap = admin.firestore.DocumentSnapshot;

const pastDeadline = (deadline?: number) => deadline !== undefined && Date.now() > deadline;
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
    return { interactive_id: record.deliveryInteractiveId ?? null, basis: null };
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
// takeoverBefore: a claim made before this time belongs to an invocation that died, and is taken over.
// deadline: no relay nested in this one starts after it.
type RelayOne = (snap: Snap, conversation: Conversation,
                 opts?: { takeoverBefore?: number; deadline?: number }) => Promise<void>;

// One server-only doc, {parent}/server/relay-<receipt id>, per receipt whose relay is under way, held or
// to be tried again, deleted once the receipt is settled, so the conversation's next receipt can finish
// a relay that died or failed. `relays` counts the receipt's claims.
export const receiptTrackRef = (receipt: admin.firestore.DocumentReference) =>
  (receipt.parent.parent as admin.firestore.DocumentReference).collection("server").doc(`relay-${receipt.id}`);

const tracked = (receipt: admin.firestore.DocumentReference) =>
  ({ receiptId: receipt.id, relaySince: admin.firestore.FieldValue.serverTimestamp() });

// relayFailedAt marks a final receipt that will never be relayed.
const settled = (receipt: Record<string, any> | undefined) =>
  receipt?.relayedAt !== undefined || receipt?.mayPresent !== undefined || receipt?.relayFailedAt !== undefined;

// Claims a receipt for one relay: a create event delivered again carries the doc as first created, so
// the claim reads the doc as it is now. "taken" is an earlier claim taken over, and "exhausted" one
// taken over from FL_RECEIPT_RELAYS relays, which is not relayed again.
async function claim(snap: Snap, takeoverBefore?: number): Promise<"claimed" | "taken" | "exhausted" | false> {
  return snap.ref.firestore.runTransaction(async tx => {
    const now = (await tx.get(snap.ref)).data();
    const relays = Number((await tx.get(receiptTrackRef(snap.ref))).get("relays") ?? 0);
    if (!now || settled(now)) {
      return false;
    }
    const stale = now.relayingAt !== undefined && takeoverBefore !== undefined
      && typeof now.relayingAt?.toMillis === "function" && now.relayingAt.toMillis() < takeoverBefore;
    if (now.relayingAt !== undefined && !stale) {
      return false;
    }
    tx.update(snap.ref, { relayingAt: admin.firestore.FieldValue.serverTimestamp() });
    if (stale && relays >= FL_RECEIPT_RELAYS) {
      return "exhausted";
    }
    tx.set(receiptTrackRef(snap.ref), { ...tracked(snap.ref), relays: relays + 1 });
    return stale ? "taken" : "claimed";
  });
}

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

// On a reserved receipt ForeverLearning's may_present is written back as mayPresent, and a reserved
// receipt that cannot be relayed gets mayPresent false, so the Activity Player never waits on it. A
// final receipt waits for its reservation's mayPresent, since ForeverLearning refuses a final receipt
// that reaches it first; once that is written, the final receipts held for it are relayed, and one
// with no reservation never is. Each receipt doc is relayed once, unless its relay dies or, for a
// final receipt, its calls all go unanswered: the conversation's next receipt after the stale-lock
// window then takes the claim over and makes the call again, up to FL_RECEIPT_RELAYS relays. A final
// receipt that is refused, cannot be bound or runs out of relays gets relayFailedAt. Within a relay, a
// delivery call that errors or times out is made again identically, since the first may have landed;
// a refusal is not, since none was created. A reservation whose repeated call answers false had
// landed on an earlier call, so the reply is not presented and the backend closes it as unavailable:
// the Activity Player writes nothing more for a reply it may not present. A claim taken over counts as
// a repeated call.
export function createReceiptRelay(client: FlClient, db: admin.firestore.Firestore,
                                   opts: { retryDelayMs?: number; deadRelayWindowMs?: number } = {}): ReceiptRelay {
  const retryDelayMs = opts.retryDelayMs ?? FL_DELIVERY_RETRY_DELAY_MS;
  const deadRelayWindowMs = opts.deadRelayWindowMs ?? DEAD_RELAY_WINDOW_MS;
  const deliver = async (learnerId: string, sessionId: string, request: ApDeliveryRequest, earlier: boolean) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return { ...await client.delivery(learnerId, sessionId, request), repeated: earlier || attempt > 1 };
      } catch (e) {
        if (attempt >= FL_DELIVERY_ATTEMPTS || isRefusal(e)) {
          throw e;
        }
        await sleep(retryDelayMs);
      }
    }
  };

  const relay: RelayOne = async (snap, conversation, relayOpts = {}) => {
    const receipt = snap.data();
    if (!receipt) {
      return;
    }
    const parentRef = db.doc(conversation.parentPath);
    const parent = (await parentRef.get()).data();
    if (!parent || !sameOwner(pickOwnerFields(parent), receipt)) {
      console.warn(`[fl] receipt ${snap.id} is not owned by ${parentRef.path}; ignored`);
      await receiptTrackRef(snap.ref).delete();
      return;
    }
    const reserved = receipt.status === "reserved";
    if (!reserved) {
      const reservations = (await replyReceipts(snap, receipt.sourceMessageId)).filter(r => governs(r.data(), receipt));
      if (reservations.length === 0) {
        console.warn(`[fl] receipt ${snap.id} on ${parentRef.path} not relayed: it has no reservation`);
        await receiptTrackRef(snap.ref).delete();
        return;
      }
      if (!reservations.some(r => typeof r.get("mayPresent") === "boolean")) {
        console.warn(`[fl] receipt ${snap.id} on ${parentRef.path} held: its reservation is not answered`);
        await receiptTrackRef(snap.ref).set(tracked(snap.ref));
        if (relayOpts.takeoverBefore !== undefined) {
          for (const reservation of reservations) {
            if (pastDeadline(relayOpts.deadline)) {
              return;
            }
            await relay(reservation, conversation, relayOpts);
          }
        }
        return;
      }
    }
    const claimed = await claim(snap, relayOpts.takeoverBefore);
    if (!claimed) {
      return;
    }
    const settle = async (fields: Record<string, unknown>) => {
      await snap.ref.update(fields);
      await receiptTrackRef(snap.ref).delete();
    };
    const answered = async (mayPresent: boolean, fields: Record<string, unknown> = {}) => {
      await settle({ mayPresent, ...fields });
      const held = (await replyReceipts(snap, receipt.sourceMessageId)).filter(d => governs(receipt, d.data()));
      for (const final of held) {
        if (pastDeadline(relayOpts.deadline)) {
          console.warn(`[fl] held receipts on ${parentRef.path} left for a later receipt: no time is left`);
          return;
        }
        await relay(final, conversation, { deadline: relayOpts.deadline }).catch(e => {
          console.warn(`[fl] held receipt ${final.id} on ${parentRef.path} not relayed: ${e?.message ?? e}`);
        });
      }
    };
    const notRelayed = async (why: string) => {
      console.warn(`[fl] receipt ${snap.id} on ${parentRef.path} not relayed: ${why}`);
      if (reserved) {
        await answered(false);
      } else {
        await settle({ relayFailedAt: admin.firestore.FieldValue.serverTimestamp() });
      }
    };
    if (claimed === "exhausted") {
      await notRelayed(`its relay failed ${FL_RECEIPT_RELAYS} times`);
      return;
    }
    // Only a failure before ForeverLearning answers means the receipt was not relayed; once it has
    // answered, its answer is written whatever fails afterwards.
    let granted: boolean;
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
      const answer = await deliver(learnerId, record.sessionId, request, claimed === "taken");
      granted = answer.mayPresent;
      if (reserved && answer.repeated && !granted) {
        await deliver(learnerId, record.sessionId, { ...request, status: "unavailable" }, false);
      }
    } catch (e: any) {
      // A final receipt whose calls got no answer keeps its claim and tracking doc, so a later
      // receipt takes it over once the claim is stale.
      if (!reserved && !isRefusal(e)) {
        console.warn(`[fl] receipt ${snap.id} on ${parentRef.path} left for a later relay: ${e?.message ?? e}`);
        return;
      }
      await notRelayed(e?.message ?? String(e));
      return;
    }
    const relayed = { relayedAt: admin.firestore.FieldValue.serverTimestamp() };
    if (reserved) {
      await answered(granted, relayed);
    } else {
      await settle(relayed);
    }
  };
  // After each receipt, the relays in its conversation that died or failed since before the stale-lock
  // window are finished while the invocation has time for another: a stale claim is taken over and its
  // call made again as a repeated call, a final receipt left held after its reservation was answered
  // is relayed, and the tracking doc of a receipt already settled or gone is deleted.
  const finishDeadRelays = async (receiptRef: admin.firestore.DocumentReference, conversation: Conversation,
                                  deadline: number) => {
    const takeoverBefore = Date.now() - STALE_LOCK_MS;
    const server = (receiptRef.parent.parent as admin.firestore.DocumentReference).collection("server");
    const dead = await server.where("relaySince", "<", admin.firestore.Timestamp.fromMillis(takeoverBefore))
      .orderBy("relaySince").limit(DEAD_RELAY_LIMIT).get();
    for (const track of dead.docs) {
      const receipt = await receiptRef.parent.doc(String(track.get("receiptId"))).get();
      if (!receipt.exists || settled(receipt.data())) {
        await track.ref.delete();
        continue;
      }
      if (pastDeadline(deadline)) {
        return;
      }
      await relay(receipt, conversation, { takeoverBefore, deadline });
    }
  };

  return async (snap, conversation) => {
    const deadline = Date.now() + deadRelayWindowMs;
    try {
      await relay(snap, conversation, { deadline });
    } finally {
      await finishDeadRelays(snap.ref, conversation, deadline).catch(e => {
        console.warn(`[fl] finishing dead receipt relays on ${conversation.parentPath} failed: ${e?.message ?? e}`);
      });
    }
  };
}
