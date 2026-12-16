import * as admin from "firebase-admin";

import { FlClient } from "./client";
import { LeaseBudget } from "./lease";
import { FirstUpload, addClose, classFlStateOf, isOpen, needsClose, openActivitySession, recordKeyOf } from "./session";

type DocumentReference = admin.firestore.DocumentReference;

export interface SwitchInput {
  classRef: DocumentReference;
  // the conversation's server/session doc, which holds activityCurrent
  sessionDocRef: DocumentReference;
  owner: Record<string, any>;
  kind: string;
  activityId: string;
  client: FlClient;
  userId: string;
  budget: LeaseBudget;
  retentionDays: number;
  // false when nothing may be prepared for the doc (it is routed elsewhere, or its preparation failed too
  // recently): the move is still recorded
  routed: boolean;
  // queues the first upload of a session prepared for the doc
  firstUpload?: FirstUpload;
}

// Moves the conversation's current activity for one learner doc, recording a close for the session it
// leaves, and prepares the doc's activity's session when no student waits on the doc: a log, or an
// answer in the current activity. An answer never moves the current activity. Openness is read against
// the current activity from before the doc, so a return to an activity whose stored answers have grown
// old replaces its session. A user or interactive doc's session is opened by its turn.
export async function activitySwitch(input: SwitchInput): Promise<void> {
  const { classRef, sessionDocRef, owner, kind, activityId, client, userId, budget, retentionDays, routed, firstUpload } = input;
  const recordKey = recordKeyOf(owner, activityId);
  const { prepare } = await classRef.firestore.runTransaction(async tx => {
    const classSnap = await tx.get(classRef);
    const sessionSnap = await tx.get(sessionDocRef);
    const state = classFlStateOf(classSnap);
    const previous = sessionSnap.get("activityCurrent");
    const wasCurrent = previous === activityId;
    const now = Date.now();
    const record = state.activities?.[recordKey];
    const open = isOpen(record, state, now, { current: wasCurrent, retentionDays });
    const sessions = sessionSnap.get("providerState.foreverlearning.sessions") ?? {};
    const leftKeys: string[] = [];
    if (kind !== "answer" && !wasCurrent) {
      if (previous !== undefined) {
        const leftKey = recordKeyOf(owner, previous);
        const left = state.activities?.[leftKey];
        if (needsClose(left, state, now)) {
          addClose(tx, classRef, leftKey, left);
          leftKeys.push(leftKey);
        }
      }
      if (!open && needsClose(record, state, now)) {
        addClose(tx, classRef, recordKey, record);
        leftKeys.push(recordKey);
      }
      // The conversation stops naming a session it closed, so a later turn there opens a new one rather
      // than meeting a closed session.
      const dropped = leftKeys.filter(k => k in sessions);
      tx.set(sessionDocRef, {
        activityCurrent: activityId,
        ...(dropped.length > 0 ? { providerState: { foreverlearning: {
          sessions: Object.fromEntries(dropped.map(k => [k, admin.firestore.FieldValue.delete()])),
        } } } : {}),
      }, { merge: true });
    }
    return { prepare: routed && !open && (kind === "log" || (kind === "answer" && wasCurrent)) };
  });
  if (prepare) {
    await openActivitySession(classRef, client, userId, recordKey, budget, { current: true, retentionDays, firstUpload },
      Infinity);
  }
}
