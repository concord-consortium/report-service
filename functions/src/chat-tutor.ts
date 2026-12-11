// AI chat tutor triggers, registered in index.ts's module.exports object:
//
//   chatTutorOnWrite   anonymous runs and older Activity Player builds, one conversation per page
//   chatTutorLearner   a learner's conversation for an offering, across its activities and pages
//   chatTutorWake      drains a conversation handed off at its provider's turn cap (chatWakes/{wakeId})
//
// All three act only on a doc's creation and hand it to ./chat/handle-create.ts, which takes the
// per-conversation lock and runs the drain in ./chat/drain.ts (firebase-admin only, so that logic is
// emulator-testable without firebase-functions). This file owns only the trigger registration, the
// params and secret, and the provider registry.
import * as functions from "firebase-functions";
import { defineSecret, defineString } from "firebase-functions/params";
import * as admin from "firebase-admin";

import { AssistantIndex, createAssistantLoader, firestoreAssistantReader } from "./chat/assistants";
import { learnerConversation, legacyConversation } from "./chat/conversation";
import { CHAT_GENERIC_PROMPT } from "./chat/generic-prompt";
import { WAKE_COLLECTION } from "./chat/drain";
import { HandlerDeps, handleMessageCreate, handleWake } from "./chat/handle-create";
import { createOpenAIClient } from "./chat/openai";
import { createOpenAIProvider } from "./chat/openai-provider";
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

const deps: HandlerDeps = {
  providers: () => createProviderRegistry({
    openai: () => createOpenAIProvider({
      openai: createOpenAIClient(openaiKey.value()),
      model: openaiModel.value(),
      genericText: CHAT_GENERIC_PROMPT,
      defaultAuthoringHost: authoringHost.value() || undefined,
    }),
  }),
  loadAssistants,
};

const LEGACY_MESSAGES = "sources/{source}/chats/{key}/activities/{activityId}/pages/{pageId}/messages/{messageId}";
const LEARNER_MESSAGES = "sources/{source}/chats/{uid}/offerings/{offeringId}/messages/{messageId}";

// Must stay no-retry (no failurePolicy): a deterministic failure, such as a bad activityUrl, would
// re-acquire and re-drain forever, burning fetch and provider calls.
const tutorFunction = () => functions.runWith({ secrets: [openaiKey] }).firestore;

// onWrite because a deployed function's trigger type cannot be changed in place; it acts only on a
// creation, like chatTutorLearner.
export const chatTutorOnWrite = tutorFunction().document(LEGACY_MESSAGES).onWrite((change, context) => {
  if (change.before.exists || !change.after.exists) {
    return null;
  }
  const params = context.params as { source: string; key: string; activityId: string; pageId: string };
  return handleMessageCreate(change.after, legacyConversation(params, change.after.data()), deps);
});

export const chatTutorLearner = tutorFunction().document(LEARNER_MESSAGES).onCreate((snap, context) =>
  handleMessageCreate(snap, learnerConversation(context.params as { source: string; uid: string; offeringId: string }),
    deps));

export const chatTutorWake = tutorFunction().document(`${WAKE_COLLECTION}/{wakeId}`)
  .onCreate((snap) => handleWake(snap, deps));
