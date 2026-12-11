// Per-page AI chat tutor trigger.
//
// A 1st-gen Firestore onWrite trigger (matching auto-importer.ts's runWith/firestore.document style;
// registered in index.ts's module.exports object) on the per-page messages subcollection:
//
//   /sources/{source}/chats/{key}/activities/{activityId}/pages/{pageId}/messages/{messageId}
//
//   - self-trigger guard: act only on kind:"user" (student message) or kind:"log" (telemetry);
//     ignore our own kind:"assistant" writes and deletes.
//   - per-conversation single-in-flight lock (acquireLock) + drain (processAndDrain), both in
//     ./chat/drain.ts (firebase-admin only, so that logic is emulator-testable without firebase-functions).
//
// This file is deliberately thin: it owns only the trigger registration + params/secret + path parsing,
// and delegates every Firestore/OpenAI step to ./chat/drain.
import * as functions from "firebase-functions";
import { defineSecret, defineString } from "firebase-functions/params";
import * as admin from "firebase-admin";

import { AssistantIndex, createAssistantLoader, firestoreAssistantReader } from "./chat/assistants";
import { errorCodeOf } from "./chat/codes";
import { legacyConversation } from "./chat/conversation";
import { CHAT_GENERIC_PROMPT } from "./chat/generic-prompt";
import { createOpenAIClient } from "./chat/openai";
import { createOpenAIProvider } from "./chat/openai-provider";
import { DrainContext, acquireLock, processAndDrain } from "./chat/drain";
import { pickOwnerFields, sameOwner } from "./chat/owner";
import { createProviderRegistry } from "./chat/provider";

// Only the API key is a true secret (defineSecret). OPENAI_MODEL stays a defineString
// param (server-side config, re-confirm the flagship as it advances). The generic tutor prompt is a
// SOURCE CONSTANT (./chat/generic-prompt), not a param: it is server-side either way (the function never
// ships to the browser), so a param bought no secrecy — only a split source-of-truth and awkward
// multi-line .env escaping. See the note in generic-prompt.ts.
const openaiKey = defineSecret("OPENAI_API_KEY");
const openaiModel = defineString("OPENAI_MODEL");
// Per-project authoring host for the log-first path (no client activityUrl to validate). Set in
// .env.report-service-dev / .env.report-service-pro; an unset or non-allowlisted value falls back to
// the allowlist default inside defaultActivityUrl.
const authoringHost = defineString("AUTHORING_HOST");

// Built on first use, so the module loads without a Firestore client.
let assistantLoader: (() => Promise<AssistantIndex>) | undefined;
const loadAssistants = () => {
  if (!assistantLoader) {
    assistantLoader = createAssistantLoader(firestoreAssistantReader(admin.firestore()));
  }
  return assistantLoader();
};

const MESSAGES =
  "sources/{source}/chats/{key}/activities/{activityId}/pages/{pageId}/messages/{messageId}";

export const chatTutorOnWrite = functions
  .runWith({ secrets: [openaiKey] })
  .firestore.document(MESSAGES)
  .onWrite(async (change, context) => {
    const doc = change.after.data();
    if (!doc) return null; // delete → ignore
    const kind = doc.kind;
    // self-trigger guard: only user messages + logs start/continue a turn; ignore our own
    // assistant writes (and any other kind).
    if (kind !== "user" && kind !== "log") return null;

    const db = admin.firestore();
    const { source, key, activityId, pageId } = context.params as Record<string, string>;
    const conversation = legacyConversation({ source, key, activityId, pageId }, doc);
    const parentRef = db.doc(conversation.parentPath);
    const messagesCol = parentRef.collection("messages");
    const ownerFields = pickOwnerFields(doc);

    // acquire the per-conversation lock (compare-and-set idle→generating) with stale reclaim; a parent
    // owned by someone else is refused.
    const acquired = await acquireLock(parentRef, ownerFields, p => {
      const same = sameOwner(pickOwnerFields(p), doc);
      if (!same) {
        console.warn(`[chat] doc ${change.after.id} is not owned by the conversation ${parentRef.path}; ignored`);
      }
      return same;
    });
    if (!acquired) return null;

    const providers = createProviderRegistry({
      openai: () => createOpenAIProvider({
        openai: createOpenAIClient(openaiKey.value()),
        model: openaiModel.value(),
        genericText: CHAT_GENERIC_PROMPT,
        defaultAuthoringHost: authoringHost.value() || undefined,
      }),
    });
    const ctx: DrainContext = { conversation, parentRef, messagesCol, providers, loadAssistants };

    try {
      await processAndDrain(ctx);
    } catch (e: any) {
      // Record the error (status:"error" self-heals — acquire proceeds on anything != "generating") and
      // re-throw only to surface it in the function logs. This trigger must run with the
      // DEFAULT no-retry policy: with retries enabled, a deterministic failure (e.g. a bad activityUrl)
      // would re-acquire and re-drain forever, burning fetch/OpenAI. Do not enable failurePolicy/retries.
      // Accepted risk: the cursor only advances past a unit on success, so a queue-HEAD message that
      // fails deterministically (removed page / bad client activityUrl) re-fails each trigger and blocks
      // later messages in THAT one conversation — bounded, and it does surface status:"error" (not a silent
      // stall). Transient failures self-heal on the next message; a poison-pill skip is a future item.
      await parentRef.set({ status: "error", error: String(e?.message || e), errorCode: errorCodeOf(e) },
        { merge: true });
      throw e;
    }
    return null;
  });
