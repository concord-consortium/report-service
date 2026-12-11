// Any signed-in caller may ask: the answer depends only on the URL.
import * as functions from "firebase-functions";

import {
  AssistantIndex, MatchAssistantResponse, assistantSettings, defaultAssistantLoader, matchResource,
} from "./chat/assistants";

const getIndex = defaultAssistantLoader();

export async function matchAssistantHandler(
  data: any, auth: unknown, loadIndex: () => Promise<AssistantIndex>
): Promise<MatchAssistantResponse | null> {
  if (!auth) {
    throw new functions.https.HttpsError("unauthenticated", "matchAssistant requires a signed-in user");
  }
  const entry = matchResource(await loadIndex(), data?.resourceUrl);
  return entry ? assistantSettings(entry) : null;
}

export const matchAssistant = functions.https.onCall((data, context) =>
  matchAssistantHandler(data, context.auth, getIndex));
