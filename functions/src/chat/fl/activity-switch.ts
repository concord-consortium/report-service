import * as admin from "firebase-admin";

import { FlClient } from "./client";
import { LeaseBudget } from "./lease";
import {
  FIRST_UPLOAD_MS, FirstUpload, addClose, classFlStateOf, flPath, isOpen, isStale, needsClose, openActivitySession,
  recordKeyOf,
} from "./session";

type DocumentReference = admin.firestore.DocumentReference;

export interface SwitchInput {
  classRef: DocumentReference;
  // the conversation's server/session doc, which holds activityCurrent
  sessionDocRef: DocumentReference;
  owner: Record<string, any>;
  kind: string;
  activityId: string;
  pageId: string;
  client: FlClient;
  userId: string;
  budget: LeaseBudget;
  // when every call the switch makes must have ended
  deadline: number;
  retentionDays: number;
  // false when nothing may be prepared for the doc (it is routed elsewhere, or its preparation failed too
  // recently): the move is still recorded
  routed: boolean;
  // queues the first upload of a session prepared for the doc
  firstUpload?: FirstUpload;
  // queues the saved answers again for a current session whose stored answers have grown old
  reread?: FirstUpload;
}

// Moves the conversation's current activity for one learner doc, recording a close for the session it
// leaves, and prepares the doc's activity's session when no student waits on the doc: a log, or an
// answer in the current activity. An answer never moves the current activity. Openness is read against
// the current activity from before the doc, so a return to an activity whose stored answers have grown
// old replaces its session. A user or interactive doc's session is opened by its turn. A log from another
// page of the current activity whose stored answers have grown old reads its saved answers again; a
// tutor request does so itself.
export async function activitySwitch(input: SwitchInput): Promise<void> {
  const {
    classRef, sessionDocRef, owner, kind, activityId, pageId, client, userId, budget, deadline, retentionDays, routed,
    firstUpload,
  } = input;
  const recordKey = recordKeyOf(owner, activityId);
  const { prepare, reread } = await classRef.firestore.runTransaction(async tx => {
    const classSnap = await tx.get(classRef);
    const sessionSnap = await tx.get(sessionDocRef);
    const state = classFlStateOf(classSnap);
    const previous = sessionSnap.get("activityCurrent");
    const wasCurrent = previous === activityId;
    const now = Date.now();
    const record = state.activities?.[recordKey];
    const open = isOpen(record, state, now, { current: wasCurrent, retentionDays });
    const sessions = sessionSnap.get("providerState.foreverlearning.sessions") ?? {};
    const pageMoved = kind !== "answer" && open && record?.lastPageId !== pageId;
    if (pageMoved) {
      tx.update(classRef, flPath("activities", recordKey, "lastPageId"), pageId);
    }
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
    return {
      prepare: routed && !open && (kind === "log" || (kind === "answer" && wasCurrent)),
      reread: routed && kind === "log" && pageMoved && wasCurrent && record && isStale(record, now, retentionDays)
        ? record.sessionId : undefined,
    };
  });
  if (prepare) {
    await openActivitySession(classRef, client, userId, recordKey, budget, { current: true, retentionDays, firstUpload },
      { callDeadline: deadline, endBy: deadline });
  }
  if (reread && input.reread && deadline - Date.now() >= FIRST_UPLOAD_MS) {
    await rereadAnswers(classRef, recordKey, reread, retentionDays, input.reread);
  }
}

// Queues the saved answers again as restored, and counts the stored answers' age from this read, unless
// the session was replaced or read again meanwhile. A failed read is left to the next page change.
export async function rereadAnswers(classRef: DocumentReference, recordKey: string, sessionId: string,
                                    retentionDays: number, reread: FirstUpload): Promise<void> {
  const write = await reread(sessionId).catch(e => {
    console.warn(`[fl] saved answers of session ${sessionId} not read again: ${e?.message ?? e}`);
    return undefined;
  });
  if (!write) {
    return;
  }
  await classRef.firestore.runTransaction(async tx => {
    const record = classFlStateOf(await tx.get(classRef)).activities?.[recordKey];
    if (record?.sessionId !== sessionId || !isStale(record, Date.now(), retentionDays)) {
      return;
    }
    const { restoredAt } = write(tx);
    tx.update(classRef, flPath("activities", recordKey, "firstUploadAt"), Date.now(),
      ...restoredAt ? [flPath("activities", recordKey, "restoredAt"), restoredAt] : []);
  });
}
