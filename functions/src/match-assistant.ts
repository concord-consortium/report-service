// Any signed-in caller may ask: the answer depends only on the URL.
import * as functions from "firebase-functions";
import * as admin from "firebase-admin";

import {
  AssistantIndex, MatchAssistantResponse, assistantSettings, createAssistantLoader, firestoreAssistantReader,
  matchResource,
} from "./chat/assistants";

let loader: (() => Promise<AssistantIndex>) | undefined;
const getIndex = () => {
  if (!loader) {
    loader = createAssistantLoader(firestoreAssistantReader(admin.firestore()));
  }
  return loader();
};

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
