// AI chat tutor triggers, registered in index.ts's module.exports object:
//
//   chatTutorOnWrite   anonymous runs and older Activity Player builds, one conversation per page
//   chatTutorLearner   a learner's conversation for an offering, across its activities and pages
//   chatTutorWake      drains a conversation handed off at its provider's turn cap (chatWakes/{wakeId})
//
// All three act only on a doc's creation and hand it to ./chat/handle-create.ts, which takes the
// per-conversation lock and runs the drain in ./chat/drain.ts (firebase-admin only, so that logic is
// emulator-testable without firebase-functions). This file owns only the trigger registration, the
// params and secrets, and the provider registry.
import * as admin from "firebase-admin";
import * as functions from "firebase-functions";
import { defineSecret, defineString } from "firebase-functions/params";
import { Agent } from "undici";

import { defaultAssistantLoader } from "./chat/assistants";
import { learnerConversation, legacyConversation } from "./chat/conversation";
import { CHAT_GENERIC_PROMPT } from "./chat/generic-prompt";
import { WAKE_COLLECTION } from "./chat/drain";
import { createFlClient } from "./chat/fl/client";
import { CHAT_FUNCTION_TIMEOUT_S } from "./chat/fl/constants";
import { createForeverLearningProvider } from "./chat/fl/provider";
import { createReceiptRelay } from "./chat/fl/receipts";
import { defaultStagingMapLoader } from "./chat/fl/staging-map";
import { HandlerDeps, handleMessageCreate, handleWake } from "./chat/handle-create";
import { createOpenAIClient } from "./chat/openai";
import { createOpenAIProvider } from "./chat/openai-provider";
import { createProviderRegistry } from "./chat/provider";
import { DEFAULT_PROVIDER_ID, FOREVERLEARNING_PROVIDER_ID } from "./chat/provider-ids";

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
// ForeverLearning's API (scopes chat and sessions:read) and the Activity Player assignment it answers for.
const flApiKey = defineSecret("FL_API_KEY");
const flBaseUrl = defineString("FL_BASE_URL");
const flAssignmentId = defineString("FL_ASSIGNMENT_ID");
// Attention uploads go on the Memory key; retention is the days ForeverLearning keeps raw signals.
const flMemoryKey = defineSecret("FL_MEMORY_KEY");
const flMemoryAssignmentId = defineString("FL_MEMORY_ASSIGNMENT_ID");
const flAttentionRetentionDays = defineString("FL_ATTENTION_RETENTION_DAYS");

const loadAssistants = defaultAssistantLoader();
const loadStagingMap = defaultStagingMapLoader();

const flClient = () => createFlClient({
  baseUrl: flBaseUrl.value(), assignmentId: flAssignmentId.value(), apiKey: flApiKey.value(),
  memory: { apiKey: flMemoryKey.value(), assignmentId: flMemoryAssignmentId.value() },
  freshDispatcher: () => new Agent(),
});
const retentionDays = () => Number(flAttentionRetentionDays.value()) || undefined;

const deps: HandlerDeps = {
  providers: () => createProviderRegistry({
    [DEFAULT_PROVIDER_ID]: () => createOpenAIProvider({
      openai: createOpenAIClient(openaiKey.value()),
      model: openaiModel.value(),
      genericText: CHAT_GENERIC_PROMPT,
      defaultAuthoringHost: authoringHost.value() || undefined,
    }),
    [FOREVERLEARNING_PROVIDER_ID]: () => createForeverLearningProvider({
      client: flClient(), db: admin.firestore(), loadStagingMap, retentionDays: retentionDays(),
      memoryKeySet: flMemoryKey.value() !== "", loadAssistants,
    }),
  }),
  loadAssistants,
  relayReceipt: (snap, conversation) => createReceiptRelay(flClient(), admin.firestore())(snap, conversation),
};

const LEGACY_MESSAGES = "sources/{source}/chats/{key}/activities/{activityId}/pages/{pageId}/messages/{messageId}";
const LEARNER_MESSAGES = "sources/{source}/chats/{uid}/offerings/{offeringId}/messages/{messageId}";

// The message triggers must stay no-retry: a deterministic failure, such as a bad activityUrl, would
// re-acquire and re-drain forever, burning fetch and provider calls. chatTutorWake retries: handleWake
// records a drain failure instead of throwing it. The timeout bounds a ForeverLearning turn
// (fl/constants.ts orders it against the turn and the stale-lock window).
const tutorFunction = (failurePolicy = false) => functions
  .runWith({ secrets: [openaiKey, flApiKey, flMemoryKey], timeoutSeconds: CHAT_FUNCTION_TIMEOUT_S, failurePolicy })
  .firestore;

// onWrite rather than onCreate: changing a deployed function's event type in place is untested. Acts
// only on a creation, like chatTutorLearner.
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

export const chatTutorWake = tutorFunction(true).document(`${WAKE_COLLECTION}/{wakeId}`)
  .onCreate((snap) => handleWake(snap, deps));
