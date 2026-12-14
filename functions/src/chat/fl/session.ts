import { randomUUID } from "crypto";
import * as admin from "firebase-admin";

import { FlClient, isRefusal } from "./client";
import { FL_REQUEST_TIMEOUT_MS } from "./constants";
import { LeaseBudget, withClassLease } from "./lease";

type DocumentReference = admin.firestore.DocumentReference;

// The class's ForeverLearning session lives in the learner class doc's providerState.foreverlearning,
// written only here and in lease.ts, in transactions, never through TurnResult.learnerState, so two
// conversations of the class cannot overwrite each other.
const FIELD = "providerState.foreverlearning";

export interface ClassSession {
  sessionId?: string;
  closed?: boolean;
  // the Idempotency-Key of a preparation that has not yet stored its session
  prepareKey?: string;
}

export const classSessionOf = (snap: admin.firestore.DocumentSnapshot): ClassSession => snap.get(FIELD) ?? {};

// One setup for every session: a session spans the class's offerings, and each turn names its own
// activity, page and task.
export const SESSION_SETUP = {
  task: {
    kind: "practice",
    subject: "Science investigations in the Activity Player",
    assignment: "Help the student with the activity page they are working on. Each turn names its activity, page and task.",
  },
  learner: null,
  display_name: "Tutor",
  team_dialog: false,
  posture: "guided",
};

// The class's open session, prepared when it has none. Every preparation of the class uses the saved
// key, which ForeverLearning answers with the same session, so two conversations preparing at once
// end with one.
export async function openClassSession(classRef: DocumentReference, client: FlClient, userId: string,
                                       budget: LeaseBudget): Promise<string> {
  const db = classRef.firestore;
  const open = await db.runTransaction(async tx => {
    const state = classSessionOf(await tx.get(classRef));
    if (state.sessionId && !state.closed) {
      return { sessionId: state.sessionId };
    }
    const prepareKey = state.prepareKey ?? randomUUID();
    if (!state.prepareKey) {
      tx.update(classRef, { [`${FIELD}.prepareKey`]: prepareKey });
    }
    return { key: prepareKey };
  });
  if (open.sessionId) {
    return open.sessionId;
  }
  const key = open.key as string;
  let sessionId: string;
  try {
    ({ sessionId } = await withClassLease(classRef, FL_REQUEST_TIMEOUT_MS, budget,
      () => client.prepare(userId, key, SESSION_SETUP)));
  } catch (e) {
    // A refused prepare was never accepted, so the next one needs a new key; any other failure may
    // have been, so its key is kept to get the same session back.
    if (isRefusal(e)) {
      await db.runTransaction(async tx => {
        if (classSessionOf(await tx.get(classRef)).prepareKey === key) {
          tx.update(classRef, { [`${FIELD}.prepareKey`]: admin.firestore.FieldValue.delete() });
        }
      });
    }
    throw e;
  }
  return db.runTransaction(async tx => {
    const state = classSessionOf(await tx.get(classRef));
    if (state.prepareKey === key) {
      tx.update(classRef, {
        [`${FIELD}.sessionId`]: sessionId,
        [`${FIELD}.prepareKey`]: admin.firestore.FieldValue.delete(),
        [`${FIELD}.closed`]: admin.firestore.FieldValue.delete(),
      });
      return sessionId;
    }
    return state.sessionId && !state.closed ? state.sessionId : sessionId;
  });
}

export async function markClassSessionClosed(classRef: DocumentReference, sessionId: string): Promise<void> {
  await classRef.firestore.runTransaction(async tx => {
    if (classSessionOf(await tx.get(classRef)).sessionId === sessionId) {
      tx.update(classRef, { [`${FIELD}.closed`]: true });
    }
  });
}
