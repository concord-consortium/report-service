// The body of every chat message trigger, kept out of ../chat-tutor.ts so jest can load it: this module
// imports firebase-admin and the chat modules, never firebase-functions.
import * as admin from "firebase-admin";

import { AssistantIndex } from "./assistants";
import { errorCodeOf } from "./codes";
import { Conversation, inOffering, wakeConversation } from "./conversation";
import { DrainContext, acquireLock, processAndDrain } from "./drain";
import { pickOwnerFields, sameOwner } from "./owner";
import { ProviderRegistry } from "./provider";
import { consumeControl } from "./recovery";

type Snap = admin.firestore.DocumentSnapshot;

export interface HandlerDeps {
  providers: () => ProviderRegistry;
  loadAssistants: () => Promise<AssistantIndex>;
}

// Takes the conversation lock (refusing a parent owned by someone else) and drains the queue, recording a
// failure on the parent. `trigger` names the doc that started the work, for the logs.
async function lockAndDrain(
  conversation: Conversation, ownerFields: Record<string, any>, deps: HandlerDeps, trigger: string, rethrow: boolean
): Promise<null> {
  const parentRef = admin.firestore().doc(conversation.parentPath);
  const acquired = await acquireLock(parentRef, ownerFields, p => {
    const same = sameOwner(pickOwnerFields(p), ownerFields);
    if (!same) {
      console.warn(`[chat] ${trigger} is not owned by the conversation ${parentRef.path}; ignored`);
    }
    return same;
  });
  if (!acquired) {
    return null;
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
    // status:"error" self-heals: acquireLock proceeds on anything but "generating".
    await parentRef.set({ status: "error", error: String(e?.message || e), errorCode: errorCodeOf(e) },
      { merge: true });
    if (rethrow) {
      throw e;
    }
    console.error(`[chat] ${trigger} drain failed on ${parentRef.path}`, e);
  }
  return null;
}

// Handles one created message doc. user, log and recovery docs drain the queue, which takes each in
// order; anything else (assistant docs, receipts) starts no work.
export async function handleMessageCreate(snap: Snap, conversation: Conversation, deps: HandlerDeps): Promise<null> {
  const doc = snap.data();
  if (!doc) {
    return null;
  }
  if (!inOffering(conversation, doc)) {
    console.warn(`[chat] doc ${snap.id} names offering ${doc.resource_link_id}, not ${conversation.offeringId}; ignored`);
    return null;
  }
  if (doc.kind === "recovery") {
    const parent = await admin.firestore().doc(conversation.parentPath).get();
    if (!parent.exists || !sameOwner(pickOwnerFields(parent.data()), doc)) {
      await consumeControl(snap, "stale_or_invalid");
      return null;
    }
  }
  if (doc.kind === "user" || doc.kind === "log" || doc.kind === "recovery") {
    return lockAndDrain(conversation, pickOwnerFields(doc), deps, `doc ${snap.id}`, true);
  }
  return null;
}

// Drains a conversation an earlier invocation handed off at its provider's turn cap. A false from the lock
// means another invocation holds it and will drain the queue. chatTutorWake retries a throw, since nothing else
// drains a handed-off queue, so a drain failure is recorded rather than thrown, and the wake doc goes last.
export async function handleWake(snap: Snap, deps: HandlerDeps): Promise<null> {
  const conversation = wakeConversation(snap.get("conversation"));
  if (conversation) {
    const parent = await admin.firestore().doc(conversation.parentPath).get();
    if (parent.exists) {
      await lockAndDrain(conversation, pickOwnerFields(parent.data()), deps, `wake ${snap.id}`, false);
    }
  }
  await snap.ref.delete();
  return null;
}
