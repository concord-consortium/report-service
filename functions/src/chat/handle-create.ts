// The body of every chat message trigger, kept out of ../chat-tutor.ts so jest can load it: this module
// imports firebase-admin and the chat modules, never firebase-functions.
import * as admin from "firebase-admin";

import { AssistantIndex } from "./assistants";
import { errorCodeOf } from "./codes";
import { Conversation, inOffering, isLearnerConversation, wakeConversation } from "./conversation";
import { RecordedDelivery } from "./delivery";
import { DrainContext, acquireLock, processAndDrain, requestWake } from "./drain";
import { ReceiptRelay } from "./fl/receipts";
import { pickOwnerFields, sameOwner } from "./owner";
import { ProviderRegistry } from "./provider";
import { consumeControl } from "./recovery";

type Snap = admin.firestore.DocumentSnapshot;

export interface HandlerDeps {
  providers: () => ProviderRegistry;
  loadAssistants: () => Promise<AssistantIndex>;
  // relays a learner's receipt docs; without it, receipts start no work
  relayReceipt?: ReceiptRelay;
}

type LockOutcome = "drained" | "busy" | "refused";

// Takes the conversation lock (refusing a parent owned by someone else) and drains the queue, recording a
// failure on the parent. `trigger` names the doc that started the work, for the logs.
async function lockAndDrain(
  conversation: Conversation, ownerFields: Record<string, any>, deps: HandlerDeps, trigger: string, rethrow: boolean
): Promise<LockOutcome> {
  const parentRef = admin.firestore().doc(conversation.parentPath);
  let refused = false;
  const acquired = await acquireLock(parentRef, ownerFields, p => {
    refused = !sameOwner(pickOwnerFields(p), ownerFields);
    if (refused) {
      console.warn(`[chat] ${trigger} is not owned by the conversation ${parentRef.path}; ignored`);
    }
    return !refused;
  });
  if (!acquired) {
    return refused ? "refused" : "busy";
  }

  const ctx: DrainContext = {
    conversation,
    parentRef,
    messagesCol: parentRef.collection("messages"),
    providers: deps.providers(),
    loadAssistants: deps.loadAssistants,
  };
  try {
    await processAndDrain(ctx);
  } catch (e: any) {
    if (e instanceof RecordedDelivery) {
      console.warn(`[chat] ${parentRef.path}: ${e.message}`);
      return "drained";
    }
    // status:"error" self-heals: acquireLock proceeds on anything but "generating".
    await parentRef.set({ status: "error", error: String(e?.message || e), errorCode: errorCodeOf(e) },
      { merge: true });
    if (rethrow) {
      throw e;
    }
    console.error(`[chat] ${trigger} drain failed on ${parentRef.path}`, e);
  }
  return "drained";
}

// Handles one created message doc. user, log, interactive, answer and recovery docs drain the queue, which takes each in
// order; a learner's receipt is relayed without the lock; anything else (assistant docs) starts no work.
export async function handleMessageCreate(snap: Snap, conversation: Conversation, deps: HandlerDeps): Promise<null> {
  const doc = snap.data();
  if (!doc) {
    return null;
  }
  if (!inOffering(conversation, doc)) {
    console.warn(`[chat] doc ${snap.id} names offering ${doc.resource_link_id}, not ${conversation.offeringId}; ignored`);
    return null;
  }
  if (doc.kind === "receipt") {
    if (isLearnerConversation(conversation) && deps.relayReceipt) {
      await deps.relayReceipt(snap, conversation);
    }
    return null;
  }
  if (doc.kind === "recovery") {
    const parent = await admin.firestore().doc(conversation.parentPath).get();
    if (!parent.exists || !sameOwner(pickOwnerFields(parent.data()), doc)) {
      await consumeControl(snap, "stale_or_invalid");
      return null;
    }
  }
  if (["user", "log", "interactive", "answer", "recovery"].includes(doc.kind)) {
    const outcome = await lockAndDrain(conversation, pickOwnerFields(doc), deps, `doc ${snap.id}`, true);
    // A drain held by a delivery failure may have looked for recovery docs before this one was
    // written, so a recovery that finds the lock taken leaves a wake behind it.
    if (outcome === "busy" && doc.kind === "recovery") {
      await requestWake(conversation);
    }
  }
  return null;
}

// Drains a conversation an earlier invocation handed off at its provider's turn cap. chatTutorWake retries a
// throw, since nothing else drains a handed-off queue: a drain failure is recorded rather than thrown, a busy
// lock (whose holder may have died) throws so the wake is retried, and the wake doc goes last.
export async function handleWake(snap: Snap, deps: HandlerDeps): Promise<null> {
  const conversation = wakeConversation(snap.get("conversation"));
  if (conversation) {
    const parent = await admin.firestore().doc(conversation.parentPath).get();
    if (parent.exists) {
      const outcome = await lockAndDrain(conversation, pickOwnerFields(parent.data()), deps, `wake ${snap.id}`, false);
      if (outcome === "busy") {
        throw new Error(`[chat] wake ${snap.id}: ${conversation.parentPath} is locked; retrying`);
      }
    }
  }
  await snap.ref.delete();
  return null;
}
