import { randomUUID } from "crypto";
import * as admin from "firebase-admin";

import type { ClassWrite } from "../provider";
import type { UploadState } from "./attention-upload";
import { FlClient, FlRequestError, Prepared, isRefusal } from "./client";
import { FETCH_TIMEOUT_MS } from "../fetch-activity";
import { FL_REQUEST_TIMEOUT_MS } from "./constants";
import { LeaseBudget, newLeaseBudget, withClassLease } from "./lease";

type DocumentReference = admin.firestore.DocumentReference;
type DocumentSnapshot = admin.firestore.DocumentSnapshot;
type Transaction = admin.firestore.Transaction;
const { FieldPath, FieldValue } = admin.firestore;

// The learner's ForeverLearning sessions live in the learner class doc's providerState.foreverlearning,
// one per offering and activity, never written through TurnResult.learnerState, so two conversations
// of the class cannot overwrite each other.
const FIELD = "providerState.foreverlearning";
export const flPath = (...segments: string[]) => new FieldPath("providerState", "foreverlearning", ...segments);

export interface ActivitySession {
  sessionId?: string;
  // the Idempotency-Key of a preparation that has not yet stored its session
  prepareKey?: string;
  closed?: boolean;
  contentRelease?: string;
  expiresAt?: string;
  preparedAt?: number;
  // when the session's stored answers were first uploaded, or last read again
  firstUploadAt?: number;
  // the session's first Attention signals are queued
  firstUploadQueued?: boolean;
  // the server time of the latest restore read of the saved answers
  restoredAt?: admin.firestore.Timestamp;
  // the page of the last doc other than an answer while the session was open
  lastPageId?: string;
  // the hash of the last answer text a receipt covered, by question
  uploaded?: Record<string, string>;
  // the Idempotency-Keys of tutor requests that still count, each added before its request is sent
  tutorRequests?: string[];
  // the event ids of logs (as `eventId` gives them) whose Attention signals ForeverLearning accepted
  acceptedLogs?: string[];
  // the event ids of logs one of whose Attention signals was dropped, kept out of acceptedLogs
  droppedLogs?: string[];
  // the hash of each answer text a receipt named screened, by question
  screened?: Record<string, string>;
}

// An end or discard waiting to be sent, kept by session id so a session replaced before its close is
// sent keeps it.
export interface PendingClose {
  recordKey: string;
  // the close the session's marks called for when it was recorded, used once its record is replaced
  kind: "end" | "discard";
  // saved before the call, and sent again unchanged unless an end is answered 409 REQUEST_FAILED
  operationId: string;
  recordedAt: number;
}

export interface ClassFlState {
  lease?: { holder: string; expiresAt: number };
  uploadLease?: { holder: string; expiresAt: number };
  activities?: Record<string, ActivitySession>;
  closes?: Record<string, PendingClose>;
  attention?: UploadState;
}

export const firstUploadQueuedWrite = (recordKey: string, restoredAt?: admin.firestore.Timestamp): ClassWrite => ({
  path: "",
  data: { providerState: { foreverlearning: { activities: { [recordKey]: {
    firstUploadQueued: true, ...restoredAt ? { restoredAt } : {},
  } } } } },
  mergeFields: [flPath("activities", recordKey, "firstUploadQueued"),
    ...restoredAt ? [flPath("activities", recordKey, "restoredAt")] : []],
});

export const classFlStateOf = (snap: DocumentSnapshot): ClassFlState => snap.get(FIELD) ?? {};

// A session is kept per offering and activity, so an activity reached through two offerings of a
// class has one for each.
export const recordKeyOf = (owner: Record<string, any>, activityId: string | number) =>
  `${owner.resource_link_id}:${activityId}`;

// One setup for every session: each turn names its own activity, page and task.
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

const DAY_MS = 86_400_000;

// Past nine tenths of the retention, counted from the first upload or, with none, the preparation,
// the session's stored answers are no longer relied on.
export function isStale(record: ActivitySession, now: number, retentionDays: number): boolean {
  const from = record.firstUploadAt ?? record.preparedAt;
  return from !== undefined && now - from > 0.9 * retentionDays * DAY_MS;
}

const unused = (record: ActivitySession) => !(record.tutorRequests?.length);

const expired = (record: ActivitySession, now: number) =>
  unused(record) && record.expiresAt !== undefined && Date.parse(record.expiresAt) <= now;

export interface Openness {
  // a stale session stays open while its activity is the conversation's current one
  current: boolean;
  retentionDays: number;
  // queues a new session's first Attention signals, in the transaction that stores it
  firstUpload?: FirstUpload;
}

// Reads what a session's first upload, or a re-read of its saved answers, carries, and gives the write
// that queues it, or undefined when it cannot be built now and is left to a later doc. A call it makes
// may be tried once more only when that try ends by retryUntil.
export type FirstUpload = (sessionId: string, retryUntil?: number) => Promise<FirstUploadWrite | undefined>;
// Queues the signals in the caller's transaction, and gives the record's restoredAt.
export type FirstUploadWrite = (tx: Transaction) => { restoredAt?: admin.firestore.Timestamp };

export function isOpen(record: ActivitySession | undefined, state: ClassFlState, now: number,
                       { current, retentionDays }: Openness): record is ActivitySession & { sessionId: string } {
  return !!record?.sessionId && !record.closed && !state.closes?.[record.sessionId] && !expired(record, now)
    && (current || !isStale(record, now, retentionDays));
}

// A replaced session that still needs closing: open on ForeverLearning's side and not yet closed here.
// An unused session past its expiry needs nothing.
export const needsClose = (record: ActivitySession | undefined, state: ClassFlState, now: number):
  record is ActivitySession & { sessionId: string } =>
  !!record?.sessionId && !record.closed && !state.closes?.[record.sessionId] && !expired(record, now);

// Records a close for the session at recordKey, in a transaction that has read the class doc.
export function addClose(tx: Transaction, classRef: DocumentReference, recordKey: string,
                         record: ActivitySession & { sessionId: string }): void {
  const close: PendingClose = {
    recordKey, kind: unused(record) ? "discard" : "end", operationId: randomUUID(), recordedAt: Date.now(),
  };
  tx.update(classRef, flPath("closes", record.sessionId), close);
}

// The oldest unused session of the learner's other activities, which a discard frees a place for: one
// whose discard is waiting to be sent is still held on ForeverLearning's side.
const oldestUnused = (state: ClassFlState, except: string, now: number) =>
  Object.entries(state.activities ?? {})
    .filter(([key, r]) => key !== except && unused(r) && (needsClose(r, state, now)
      || (!!r.sessionId && !r.closed && state.closes?.[r.sessionId]?.kind === "discard")))
    .sort(([, a], [, b]) => (a.preparedAt ?? 0) - (b.preparedAt ?? 0))[0];

const preparationLimit = (e: unknown) => e instanceof FlRequestError
  && ((e.status === 429 && e.flCode === "DEVELOPER_PREPARATION_LIMIT")
    || (e.status === 403 && e.flCode === "DEVELOPER_OPERATION_REFUSED"));

// Deletes a close and, when its record still names the session, the record.
async function dropClose(classRef: DocumentReference, sessionId: string): Promise<void> {
  await classRef.firestore.runTransaction(async tx => {
    const state = classFlStateOf(await tx.get(classRef));
    const close = state.closes?.[sessionId];
    if (!close) {
      return;
    }
    const updates: any[] = [flPath("closes", sessionId), FieldValue.delete()];
    if (state.activities?.[close.recordKey]?.sessionId === sessionId) {
      updates.push(flPath("activities", close.recordKey), FieldValue.delete());
    }
    (tx.update as any)(classRef, ...updates);
  });
}

// Gives a close a new operation id while it still has `operationId`.
async function renewClose(classRef: DocumentReference, sessionId: string, operationId: string): Promise<void> {
  await classRef.firestore.runTransaction(async tx => {
    if (classFlStateOf(await tx.get(classRef)).closes?.[sessionId]?.operationId === operationId) {
      tx.update(classRef, flPath("closes", sessionId, "operationId"), randomUUID());
    }
  });
}

// The longest a first upload, or a re-read of saved answers, takes: an activity fetch and a catalog call.
export const FIRST_UPLOAD_MS = FETCH_TIMEOUT_MS + FL_REQUEST_TIMEOUT_MS;

export interface PrepareTimes {
  // bounds the discard and second prepare at the limit: a turn's lease deadline (the default), or the
  // drain's for a preparation no student waits on
  callDeadline?: number;
  // when every call must have ended: no prepare starts without a request's time left, and a first upload
  // without the time of its activity fetch and catalog call is left to the unit's commit
  endBy?: number;
  // when a second try of a call that got no answer must have ended, besides the lease's own end
  retryUntil?: number;
}

// The activity's open session, prepared when it has none. Preparation runs under the class lease with
// the record's saved key, so a prepare that timed out is answered with the same session next time, and
// a refused key is deleted before anyone else can send it. A preparation limit discards the learner's
// oldest unused session and prepares once more, and a session prepared closed is prepared again under
// a new key; a replaced session gets a close.
export async function openActivitySession(classRef: DocumentReference, client: FlClient, userId: string,
                                          recordKey: string, budget: LeaseBudget, openness: Openness,
                                          times: PrepareTimes = {}): Promise<string> {
  const { callDeadline = budget.deadline, endBy = Infinity, retryUntil = endBy } = times;
  const db = classRef.firestore;
  const first = classFlStateOf(await classRef.get());
  const known = first.activities?.[recordKey];
  if (isOpen(known, first, Date.now(), openness)) {
    return known.sessionId;
  }
  // A preparation makes at most four calls (a prepare, a discard and two more prepares), then its first
  // upload's activity fetch and catalog call; a second try of a call that got no answer fits in what is left.
  return withClassLease(classRef, "lease", 5 * FL_REQUEST_TIMEOUT_MS + FETCH_TIMEOUT_MS, budget, async leaseEnd => {
    const retryEnd = Math.min(leaseEnd, endBy, retryUntil);
    let retriedLimit = false;
    let retriedClosed = false;
    for (;;) {
      const open = await db.runTransaction(async tx => {
        const state = classFlStateOf(await tx.get(classRef));
        const record = state.activities?.[recordKey];
        if (isOpen(record, state, Date.now(), openness)) {
          return { sessionId: record.sessionId };
        }
        const prepareKey = record?.prepareKey ?? randomUUID();
        if (!record?.prepareKey) {
          tx.update(classRef, flPath("activities", recordKey, "prepareKey"), prepareKey);
        }
        return { key: prepareKey };
      });
      if (open.sessionId) {
        return open.sessionId;
      }
      const key = open.key as string;
      if (endBy - Date.now() < FL_REQUEST_TIMEOUT_MS) {
        throw new FlRequestError("no time left to prepare a ForeverLearning session");
      }
      let prepared: Prepared;
      try {
        prepared = await client.prepare(userId, key, SESSION_SETUP, { retryUntil: retryEnd });
      } catch (e) {
        // A refused prepare, a preparation limit included, was never accepted, so the next one needs a new
        // key; any other failure may have been, so its key is kept to get the same session back.
        if (isRefusal(e) || preparationLimit(e)) {
          await dropPrepareKey(classRef, recordKey, key);
        }
        if (retriedLimit || !preparationLimit(e) || callDeadline - Date.now() < 2 * FL_REQUEST_TIMEOUT_MS) {
          throw e;
        }
        retriedLimit = true;
        if (!await discardOldestUnused(classRef, client, userId, recordKey)) {
          throw e;
        }
        continue;
      }
      if (prepared.status === "closed") {
        await dropPrepareKey(classRef, recordKey, key);
        if (retriedClosed) {
          throw new FlRequestError("ForeverLearning prepared a closed session twice");
        }
        retriedClosed = true;
        continue;
      }
      const uploadFits = endBy - Date.now() >= FIRST_UPLOAD_MS;
      if (openness.firstUpload && !uploadFits) {
        console.warn(`[fl] first upload of session ${prepared.sessionId} left to the unit's commit: no time left`);
      }
      const firstUpload = uploadFits && openness.firstUpload && await openness.firstUpload(prepared.sessionId, retryEnd).catch(e => {
        console.warn(`[fl] first upload of session ${prepared.sessionId} left to the unit's commit: ${e?.message ?? e}`);
        return undefined;
      });
      return db.runTransaction(async tx => {
        const state = classFlStateOf(await tx.get(classRef));
        const record = state.activities?.[recordKey];
        if (record?.prepareKey !== key) {
          return isOpen(record, state, Date.now(), openness) ? record.sessionId : prepared.sessionId;
        }
        if (needsClose(record, state, Date.now()) && record.sessionId !== prepared.sessionId) {
          addClose(tx, classRef, recordKey, record);
        }
        const fresh: ActivitySession = { sessionId: prepared.sessionId, preparedAt: Date.now() };
        if (prepared.contentRelease) {
          fresh.contentRelease = prepared.contentRelease;
        }
        if (prepared.expiresAt) {
          fresh.expiresAt = prepared.expiresAt;
        }
        if (firstUpload) {
          const { restoredAt } = firstUpload(tx);
          fresh.firstUploadQueued = true;
          if (restoredAt) {
            fresh.restoredAt = restoredAt;
          }
        }
        tx.update(classRef, flPath("activities", recordKey), fresh);
        return prepared.sessionId;
      });
    }
  });
}

async function dropPrepareKey(classRef: DocumentReference, recordKey: string, key: string): Promise<void> {
  await classRef.firestore.runTransaction(async tx => {
    if (classFlStateOf(await tx.get(classRef)).activities?.[recordKey]?.prepareKey === key) {
      tx.update(classRef, flPath("activities", recordKey, "prepareKey"), FieldValue.delete());
    }
  });
}

// Discards the oldest unused session of another activity, under the lease the caller holds. True when
// the discard completed; otherwise its close stays for a later drain.
async function discardOldestUnused(classRef: DocumentReference, client: FlClient, userId: string,
                                   except: string): Promise<boolean> {
  const victim = await classRef.firestore.runTransaction(async tx => {
    const state = classFlStateOf(await tx.get(classRef));
    const oldest = oldestUnused(state, except, Date.now());
    if (!oldest) {
      return null;
    }
    const [recordKey, record] = oldest as [string, ActivitySession & { sessionId: string }];
    if (!state.closes?.[record.sessionId]) {
      addClose(tx, classRef, recordKey, record);
    }
    return record.sessionId;
  });
  if (!victim) {
    return false;
  }
  const close = classFlStateOf(await classRef.get()).closes?.[victim];
  if (!close) {
    return false;
  }
  let result;
  try {
    result = await client.discard(userId, victim, close.operationId);
  } catch (e) {
    return false;
  }
  if (result === "completed" || result === "refused") {
    await dropClose(classRef, victim);
  }
  return result === "completed";
}

export async function markActivitySessionClosed(classRef: DocumentReference, recordKey: string,
                                                sessionId: string): Promise<void> {
  await classRef.firestore.runTransaction(async tx => {
    if (classFlStateOf(await tx.get(classRef)).activities?.[recordKey]?.sessionId === sessionId) {
      tx.update(classRef, flPath("activities", recordKey, "closed"), true);
    }
  });
}

// Adds `add` to and removes `remove` from the tutorRequests of the record at recordKey while it names
// sessionId, in a transaction that has read the class doc into `classSnap`.
export function updateTutorMarks(tx: Transaction, classRef: DocumentReference, classSnap: DocumentSnapshot,
                                 recordKey: string, sessionId: string,
                                 change: { add?: string; remove?: string }): void {
  const record = classFlStateOf(classSnap).activities?.[recordKey];
  if (record?.sessionId !== sessionId) {
    return;
  }
  const kept = (record.tutorRequests ?? []).filter(k => k !== change.remove && k !== change.add);
  tx.update(classRef, flPath("activities", recordKey, "tutorRequests"), change.add ? [...kept, change.add] : kept);
}

export async function unmarkTutorRequest(classRef: DocumentReference, recordKey: string, sessionId: string,
                                         key: string): Promise<void> {
  await classRef.firestore.runTransaction(async tx => {
    updateTutorMarks(tx, classRef, await tx.get(classRef), recordKey, sessionId, { remove: key });
  });
}

export interface CloseLimits {
  // holds back a session's close, for a later drain
  waits?: (sessionId: string) => Promise<boolean>;
  // no close starts after this time
  lastStart?: number;
  // whether to stop before the next close
  stop?: () => Promise<boolean>;
}

// Sends every waiting close, oldest first, under the class lease, skipping those `waits` holds back and
// starting none after `lastStart` or once `stop` says so. An end or discard is decided by the session's
// marks when it is sent. A completed close, or one refused (a 4xx other than 408, 409 and 429), is
// deleted, with its record only when the record still names that session; any other outcome keeps it for a
// later drain, with its operation id unless ForeverLearning answers an end 409 REQUEST_FAILED, which is final
// for that id.
export async function sendCloses(classRef: DocumentReference, client: FlClient,
                                 budget: LeaseBudget = newLeaseBudget(), limits: CloseLimits = {}): Promise<void> {
  const { waits = async () => false, lastStart = Infinity, stop = async () => false } = limits;
  const snap = await classRef.get();
  const state = classFlStateOf(snap);
  const userId = snap.get("learnerId");
  const closes = Object.entries(state.closes ?? {}).sort(([, a], [, b]) => a.recordedAt - b.recordedAt);
  if (closes.length === 0 || typeof userId !== "string") {
    return;
  }
  try {
    await withClassLease(classRef, "lease", closes.length * FL_REQUEST_TIMEOUT_MS, budget, async () => {
      for (const [sessionId] of closes) {
        if (Date.now() > lastStart || await stop()) {
          return;
        }
        const now = classFlStateOf(await classRef.get());
        const close = now.closes?.[sessionId];
        if (!close || await waits(sessionId)) {
          continue;
        }
        const record = now.activities?.[close.recordKey];
        const kind = record?.sessionId === sessionId ? (unused(record) ? "discard" : "end") : close.kind;
        let result;
        try {
          result = await (kind === "end" ? client.end : client.discard)(userId, sessionId, close.operationId);
        } catch (e: any) {
          if (isRefusal(e) && e.status !== 409) {
            console.warn(`[fl] ${kind} of ${sessionId} refused with ${e.status}, dropped: ${e?.message ?? e}`);
            await dropClose(classRef, sessionId);
          } else {
            console.warn(`[fl] ${kind} of ${sessionId} failed: ${e?.message ?? e}`);
            if (kind === "end" && e instanceof FlRequestError && e.status === 409
                && e.flCode === "REQUEST_FAILED") {
              await renewClose(classRef, sessionId, close.operationId);
            }
          }
          continue;
        }
        if (result === "completed" || result === "refused") {
          await dropClose(classRef, sessionId);
        }
      }
    });
  } catch (e: any) {
    console.warn(`[fl] closes on ${classRef.path} not sent: ${e?.message ?? e}`);
  }
}
