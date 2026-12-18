import { randomUUID } from "crypto";
import * as admin from "firebase-admin";

import { ChatTurnError } from "../codes";
import { eventId } from "./activity-buffer";
import { ATTENTION_QUEUE, QueuedSignal, queueInTransaction } from "./attention-queue";
import { Signal } from "./attention-signals";
import { FlClient, UploadAnswer } from "./client";
import {
  FL_REQUEST_TIMEOUT_MS, FL_SIGNAL_MAX_AGE_MS, FL_SIGNAL_TTL_MS, FL_UPLOAD_MIN_CALL_MS, FL_UPLOAD_REFUSED_MS,
  FL_UPLOAD_SPACING_MS, FL_SAFETY_RECEIPT_TTL_MS,
} from "./constants";
import { withClassLease } from "./lease";
import { MAX_SAVED_BEFORE_MS, MAX_UNSAVED_ANSWERS, MAX_UNSAVED_BYTES, unsavedBytes } from "./validate";
import { ActivitySession, classFlStateOf, flPath } from "./session";

type DocumentReference = admin.firestore.DocumentReference;
type DocumentSnapshot = admin.firestore.DocumentSnapshot;
type FieldPath = admin.firestore.FieldPath;
type QueryDocumentSnapshot = admin.firestore.QueryDocumentSnapshot;
type Transaction = admin.firestore.Transaction;
const { FieldValue } = admin.firestore;

export const ATTENTION_BATCHES = "attentionBatches";
export const ATTENTION_RECEIPTS = "attentionReceipts";

const MAX_SIGNALS = 100;
const MAX_WRITTEN_ANSWERS = 8;
const MAX_BATCH_BYTES = 131_072;
const MAX_NEW_KEYS = 5;
const MAX_ACCEPTED_LOGS = 300;
// A signal stands for at most its newest 50 logs; the rest never join acceptedLogs, so an event turn
// counts them as dropped.
const MAX_SIGNAL_SOURCES = 50;
const MAX_REFUSED_QUEUE = 1_000;

// The student's upload stream, under the class doc's providerState.foreverlearning.attention.
export interface UploadState {
  streamEpoch?: string;
  seq?: number;
  lastUploadAt?: number;
  // no upload before this time: a 429's wait, or a refusal's
  skipUntil?: number;
  // the skip is a refusal's
  refused?: boolean;
}

// A queued signal moved into a batch, with what a receipt needs to act on it.
interface BatchSignal {
  signal: Signal;
  seq: number;
  sources: string[];
  hash: string | null;
  entryId: string;
  activityId: string;
}

// The one saved batch: sent as it is until an answer lets it go.
interface SavedBatch {
  batchId: string;
  sessionId: string;
  key: string;
  keysUsed: number;
  signals: BatchSignal[];
  bodyBytes: string;
}

// Which signals an entry's switches let through.
export type SignalAllowed = (entryId: string, signal: Signal) => boolean;

export interface UploadInput {
  classRef: DocumentReference;
  client: FlClient;
  // every wait and the call itself end by this time
  deadline: number;
  allowed: SignalAllowed;
  // the time the spacing and the signals' ages are judged by
  now?: () => number;
}

export type UploadOutcome = "sent" | "nothing" | "spaced" | "skipped" | "busy";

const uploadStateOf = (snap: DocumentSnapshot): UploadState => classFlStateOf(snap).attention ?? {};

const isWrittenAnswer = (s: Signal) => s.type === "answer_saved" && typeof s.fields.answer === "string";

const bodyOf = (batchId: string, streamEpoch: string, sessionId: string, signals: BatchSignal[]) => JSON.stringify({
  batch_id: batchId,
  stream_epoch: streamEpoch,
  events: signals.map(({ signal, seq }) => ({
    event_id: signal.eventId, seq, type: signal.type, occurred_at: signal.occurredAt, session_ref: sessionId,
    actor: signal.actor, fields: signal.fields,
  })),
});

function newBatch(streamEpoch: string, sessionId: string, signals: BatchSignal[]): SavedBatch {
  const batchId = randomUUID();
  return { batchId, sessionId, key: `${batchId}:k1`, keysUsed: 1, signals,
    bodyBytes: bodyOf(batchId, streamEpoch, sessionId, signals) };
}

const batchDoc = (batch: SavedBatch) => {
  const oldest = Math.min(...batch.signals.map(s => Date.parse(s.signal.occurredAt)));
  return { ...batch, expireAt: admin.firestore.Timestamp.fromMillis(oldest + FL_SIGNAL_TTL_MS) };
};

const tooOld = (s: Signal, now: number) => now - Date.parse(s.occurredAt) > FL_SIGNAL_MAX_AGE_MS;

// The oldest waiting session's signals, oldest first, up to a batch's limits.
function fill(docs: admin.firestore.QueryDocumentSnapshot[], streamEpoch: string, firstSeq: number) {
  const sorted = [...docs].sort((a, b) => a.get("at") - b.get("at"));
  const taken: { doc: admin.firestore.QueryDocumentSnapshot; signal: BatchSignal }[] = [];
  let answers = 0;
  for (const d of sorted) {
    const signal: BatchSignal = {
      signal: d.get("signal"), seq: firstSeq + taken.length,
      sources: ((d.get("sources") ?? []) as string[]).slice(-MAX_SIGNAL_SOURCES),
      hash: d.get("answerHash") ?? null, entryId: String(d.get("entryId")), activityId: String(d.get("activityId")),
    };
    const written = isWrittenAnswer(signal.signal) ? 1 : 0;
    const next = [...taken.map(t => t.signal), signal];
    if (next.length > MAX_SIGNALS || answers + written > MAX_WRITTEN_ANSWERS
        || Buffer.byteLength(bodyOf(randomUUID(), streamEpoch, String(d.get("sessionId")), next)) > MAX_BATCH_BYTES) {
      break;
    }
    answers += written;
    taken.push({ doc: d, signal });
  }
  return taken;
}

// Under the upload lease: the batch to send, saved before it is sent, or why nothing is sent.
async function prepareBatch(classRef: DocumentReference, now: number, allowed: SignalAllowed)
  : Promise<{ batch: SavedBatch; learnerId: string } | Exclude<UploadOutcome, "sent" | "busy">> {
  const db = classRef.firestore;
  const queue = classRef.collection(ATTENTION_QUEUE);
  return db.runTransaction(async tx => {
    const snap = await tx.get(classRef);
    const state = uploadStateOf(snap);
    const learnerId = snap.get("learnerId");
    if (typeof learnerId !== "string") {
      return "nothing";
    }
    if ((state.skipUntil ?? 0) > now) {
      return "skipped";
    }
    if (state.lastUploadAt !== undefined && now - state.lastUploadAt < FL_UPLOAD_SPACING_MS) {
      return "spaced";
    }
    const saved = (await tx.get(classRef.collection(ATTENTION_BATCHES).limit(1))).docs[0];
    const savedBatch = saved?.data() as SavedBatch | undefined;
    const kept = savedBatch?.signals.filter(s => !tooOld(s.signal, now) && allowed(s.entryId, s.signal)) ?? [];
    const oldest = kept.length > 0 ? undefined : (await tx.get(queue.orderBy("at").limit(1))).docs[0];
    const session = oldest?.get("sessionId");
    const waiting = session === undefined ? [] : (await tx.get(queue.where("sessionId", "==", session))).docs;
    const streamEpoch = state.streamEpoch ?? randomUUID();
    let batch: SavedBatch | undefined;
    let seq = state.seq ?? 0;
    if (saved && savedBatch) {
      batch = savedBatch;
      if (kept.length === 0) {
        tx.delete(saved.ref);
        batch = undefined;
      } else if (kept.length < batch.signals.length) {
        tx.delete(saved.ref);
        batch = newBatch(streamEpoch, batch.sessionId, kept);
      }
    }
    if (!batch) {
      const sendable = waiting.filter(d => {
        const keep = !tooOld(d.get("signal"), now) && allowed(String(d.get("entryId")), d.get("signal"));
        if (!keep) {
          tx.delete(d.ref);
        }
        return keep;
      });
      const taken = fill(sendable, streamEpoch, seq + 1);
      if (taken.length > 0) {
        taken.forEach(t => tx.delete(t.doc.ref));
        batch = newBatch(streamEpoch, String(session), taken.map(t => t.signal));
        seq += taken.length;
      }
    }
    if (!batch) {
      return "nothing";
    }
    tx.set(classRef.collection(ATTENTION_BATCHES).doc(batch.batchId), batchDoc(batch));
    tx.update(classRef, flPath("attention", "streamEpoch"), streamEpoch, flPath("attention", "seq"), seq,
      flPath("attention", "lastUploadAt"), now, flPath("attention", "skipUntil"), FieldValue.delete(),
      flPath("attention", "refused"), FieldValue.delete());
    return { batch, learnerId };
  });
}

const errorCode = (answer: UploadAnswer): string | undefined => answer.body?.code ?? answer.body?.error?.code;
const isReceipt = (answer: UploadAnswer) =>
  answer.status >= 200 && answer.status < 300 && typeof answer.body?.accepted === "number";
const KEEP_409 = ["DEVELOPER_REQUEST_IN_PROGRESS", "REQUEST_IN_PROGRESS", "DEVELOPER_MEMORY_CONFLICT"];
const keepsBatch = (status: number, code: unknown) =>
  status === 408 || status === 425 || status >= 500 || (status >= 200 && status < 300)
  || (status === 409 && KEEP_409.includes(String(code)));
const needsNewKey = (status: number, code: unknown) =>
  (status === 409 && code === "REQUEST_FAILED") || (status === 422 && code === "IDEMPOTENCY_KEY_REUSED");

// The record of the batch's session, with its key, or undefined once the session is gone.
function recordOf(snap: DocumentSnapshot, sessionId: string): [string, ActivitySession] | undefined {
  return Object.entries(classFlStateOf(snap).activities ?? {}).find(([, r]) => r.sessionId === sessionId);
}

// When an answer_saved signal's answer was saved: a restored one before its signal.
const savedAtOf = (s: Signal) => Date.parse(s.occurredAt) - Number(s.fields.saved_before_ms ?? 0);

// A current answer ForeverLearning took as too old or out of order, sent once more as a new signal.
function resent(s: BatchSignal, now: number): QueuedSignal {
  const savedAt = savedAtOf(s.signal);
  const origin = s.signal.fields.origin === "cleared" ? "cleared" : "restored";
  return {
    signal: { ...s.signal, eventId: `${s.signal.eventId}:r`, occurredAt: new Date(now).toISOString(),
      actor: origin === "restored" ? "system" : s.signal.actor, fields: { ...s.signal.fields, origin, saved_before_ms: Math.max(0, now - savedAt) } },
    sources: [],
    ...(s.hash ? { hash: s.hash } : {}),
  };
}

// ForeverLearning already holds a signal it drops as one of these.
const ALREADY_STORED = ["duplicate_event", "seq_conflict"];

// The record's acceptedLogs and droppedLogs once these logs are accepted and dropped. A log joins
// acceptedLogs only when none of its signals still waits and none was ever dropped.
function logFields(recordKey: string, record: ActivitySession, accepted: ReadonlySet<string>,
                   dropped: ReadonlySet<string>, waiting: ReadonlySet<string>): [FieldPath, string[], FieldPath, string[]] {
  const droppedLogs = [...(record.droppedLogs ?? []).filter(id => !dropped.has(id)), ...dropped];
  const never = new Set([...droppedLogs, ...waiting]);
  const acceptedLogs = [...(record.acceptedLogs ?? []).filter(id => !dropped.has(id) && !accepted.has(id)),
    ...[...accepted].filter(id => !never.has(id))];
  return [flPath("activities", recordKey, "acceptedLogs"), acceptedLogs.slice(-MAX_ACCEPTED_LOGS),
    flPath("activities", recordKey, "droppedLogs"), droppedLogs.slice(-MAX_ACCEPTED_LOGS)];
}

const sourceLogs = (signals: { sources: string[] }[]) => new Set(signals.flatMap(s => s.sources.map(eventId)));

function applyReceipt(tx: Transaction, classRef: DocumentReference, snap: DocumentSnapshot, batch: SavedBatch,
                      body: any, queued: QueryDocumentSnapshot[], now: number): void {
  const newerWaiting = new Set(queued.map(d => d.get("signal")).filter((s: Signal) => s.type === "answer_saved")
    .map((s: Signal) => String(s.fields.question_id)));
  const dropped = new Map<number, string>();
  for (const d of Array.isArray(body.dropped_events) ? body.dropped_events : []) {
    const index = batch.signals.findIndex((s, i) => s.signal.eventId === d?.event_id || i === d?.index);
    if (index >= 0 && !ALREADY_STORED.includes(String(d.reason))) {
      dropped.set(index, String(d.reason));
    }
  }
  const found = recordOf(snap, batch.sessionId);
  if (found) {
    const [recordKey, record] = found;
    const uploaded = { ...record.uploaded };
    const screened = { ...record.screened };
    const accepted = new Set<string>();
    const refused = new Set<string>();
    batch.signals.forEach((s, i) => {
      const reason = dropped.get(i);
      const questionId = String(s.signal.fields.question_id);
      s.sources.forEach(source => (reason ? refused : accepted).add(eventId(source)));
      if (s.signal.type !== "answer_saved" || !s.hash) {
        return;
      }
      if (!reason) {
        uploaded[questionId] = s.hash;
      } else if (reason === "screened") {
        screened[questionId] = s.hash;
      }
    });
    tx.update(classRef, flPath("activities", recordKey, "uploaded"), uploaded,
      flPath("activities", recordKey, "screened"), screened,
      ...logFields(recordKey, record, accepted, refused, sourceLogs(queued.map(d => ({ sources: d.get("sources") ?? [] })))),
      ...record.firstUploadAt === undefined ? [flPath("activities", recordKey, "firstUploadAt"), now] : []);
  }
  batch.signals.forEach((s, i) => {
    const reason = dropped.get(i);
    const questionId = String(s.signal.fields.question_id);
    if (s.signal.type === "answer_saved" && (reason === "too_old" || reason === "out_of_order")
        && !s.signal.eventId.endsWith(":r") && !newerWaiting.has(questionId)) {
      queueInTransaction(tx, classRef, { activityId: s.activityId, sessionId: batch.sessionId, entryId: s.entryId },
        [resent(s, now)]);
    }
  });
  console.log(`[fl] Attention batch ${batch.batchId}: ${body.accepted} accepted`
    + (body.duplicate === true ? ", already held under another key" : ""));
  if (Number(body.dropped_fields) > 0) {
    console.warn(`[fl] Attention batch ${batch.batchId}: ${body.dropped_fields} fields dropped`);
  }
  if (dropped.size > 0) {
    console.log(`[fl] Attention batch ${batch.batchId}: ${[...dropped.values()].join(", ")} dropped`);
  }
  if (body.safety && body.safety.level !== "unknown") {
    if (body.safety.level === "critical") {
      console.error(`[fl] Attention batch ${batch.batchId} has a critical safety level (${body.request_id})`);
    }
    const { level, source, crisis_resources } = body.safety;
    tx.set(classRef.collection(ATTENTION_RECEIPTS).doc(batch.batchId), {
      requestId: body.request_id ?? null,
      safety: { level: level ?? null, source: source ?? null, crisis_resources: crisis_resources ?? null },
      sessionId: batch.sessionId, at: now,
      expireAt: admin.firestore.Timestamp.fromMillis(now + FL_SAFETY_RECEIPT_TTL_MS),
    });
  }
}

const eventIndex = (field: unknown): number | undefined => {
  const match = typeof field === "string" ? /^events\[(\d+)\]/.exec(field) : null;
  return match ? Number(match[1]) : undefined;
};

// At a refusal, at most MAX_REFUSED_QUEUE signals are kept waiting, the oldest non-answers let go first.
async function trimQueue(classRef: DocumentReference): Promise<void> {
  const docs = (await classRef.collection(ATTENTION_QUEUE).select("at", "signal.type").get()).docs;
  const over = docs.length - MAX_REFUSED_QUEUE;
  if (over <= 0) {
    return;
  }
  const order = [...docs].sort((a, b) => {
    const answer = (d: DocumentSnapshot) => d.get("signal.type") === "answer_saved" ? 1 : 0;
    return answer(a) - answer(b) || a.get("at") - b.get("at");
  });
  await deleteAll(classRef, order.slice(0, over));
}

async function deleteAll(classRef: DocumentReference, docs: DocumentSnapshot[]): Promise<void> {
  const writer = classRef.firestore.bulkWriter();
  const deleted = Promise.all(docs.map(d => writer.delete(d.ref)));
  await writer.close();
  await deleted;
}

// Acts on ForeverLearning's answer to the batch, as its Attention guide's table of upload answers says.
async function applyAnswer(classRef: DocumentReference, batch: SavedBatch, answer: UploadAnswer, now: number) {
  const batchRef = classRef.collection(ATTENTION_BATCHES).doc(batch.batchId);
  const code = errorCode(answer);
  const refuse = (tx: Transaction) => {
    tx.update(classRef, flPath("attention", "skipUntil"), now + FL_UPLOAD_REFUSED_MS,
      flPath("attention", "refused"), true);
  };
  const refusal = { value: false };
  if (!isReceipt(answer) && keepsBatch(answer.status, code)) {
    console.warn(`[fl] Attention batch ${batch.batchId} kept: ${answer.status} ${code ?? ""}`);
  }
  if (needsNewKey(answer.status, code)) {
    const outcome = batch.keysUsed - 1 >= MAX_NEW_KEYS ? `refused after ${MAX_NEW_KEYS} new keys` : "gets a new key";
    console.warn(`[fl] Attention batch ${batch.batchId} ${outcome}: ${answer.status} ${code}`);
  }
  await classRef.firestore.runTransaction(async tx => {
    refusal.value = false;
    const snap = await tx.get(classRef);
    if (isReceipt(answer)) {
      const queued = (await tx.get(classRef.collection(ATTENTION_QUEUE).where("sessionId", "==", batch.sessionId))).docs;
      tx.delete(batchRef);
      applyReceipt(tx, classRef, snap, batch, answer.body, queued, now);
      return;
    }
    const status = answer.status;
    if (keepsBatch(status, code)) {
      return;
    }
    if (status === 429) {
      const seconds = answer.retryAfterSeconds ?? Number(answer.body?.retry_after_seconds);
      tx.update(classRef, flPath("attention", "skipUntil"), now + (Number.isFinite(seconds) ? seconds * 1000 : 0),
        flPath("attention", "refused"), FieldValue.delete());
      return;
    }
    if (needsNewKey(status, code)) {
      const nextKey = `${batch.batchId}:k${Number(/:k(\d+)$/.exec(batch.key)?.[1] ?? batch.keysUsed) + 1}`;
      if (batch.keysUsed - 1 >= MAX_NEW_KEYS) {
        refuse(tx);
        refusal.value = true;
        tx.update(batchRef, { key: nextKey, keysUsed: 1 });
        return;
      }
      tx.update(batchRef, { key: nextKey, keysUsed: batch.keysUsed + 1 });
      return;
    }
    if (status === 400) {
      const index = eventIndex(answer.body?.field ?? answer.body?.error?.field);
      tx.delete(batchRef);
      const named = index !== undefined && index < batch.signals.length;
      const found = recordOf(snap, batch.sessionId);
      if (found) {
        const [recordKey, record] = found;
        const [acceptedPath, acceptedLogs, droppedPath, droppedLogs] = logFields(recordKey, record, new Set(),
          sourceLogs(named ? [batch.signals[index]] : batch.signals), new Set());
        tx.update(classRef, acceptedPath, acceptedLogs, droppedPath, droppedLogs);
      }
      const kept = batch.signals.filter((_, i) => i !== index);
      if (!named || kept.length === 0) {
        console.warn(`[fl] Attention batch ${batch.batchId} refused as invalid: ${code ?? ""}`);
        return;
      }
      const epoch = uploadStateOf(snap).streamEpoch ?? "";
      const rebuilt = newBatch(epoch, batch.sessionId, kept);
      tx.set(classRef.collection(ATTENTION_BATCHES).doc(rebuilt.batchId), batchDoc(rebuilt));
      return;
    }
    if (status === 409 && code === "DEVELOPER_ERASE_IN_PROGRESS") {
      tx.delete(batchRef);
      return;
    }
    console.warn(`[fl] Attention uploads refused: ${status} ${code ?? ""}`);
    refuse(tx);
    refusal.value = true;
  });
  if (answer.status === 409 && code === "DEVELOPER_ERASE_IN_PROGRESS") {
    await deleteAll(classRef, (await classRef.collection(ATTENTION_QUEUE).select().get()).docs);
  }
  if (refusal.value) {
    await trimQueue(classRef);
  }
}

// One upload at most: the saved batch, else a new one from the queue, under the upload lease. Returns
// without sending while the last upload is under FL_UPLOAD_SPACING_MS old, while a 429 or a refusal
// skips uploads, when nothing waits, and when the lease is busy past the deadline or taken with less
// than FL_UPLOAD_MIN_CALL_MS left before it.
export async function uploadOnce({ classRef, client, deadline, allowed, now = Date.now }: UploadInput)
  : Promise<UploadOutcome> {
  const leaseMs = Math.max(0, Math.min(FL_REQUEST_TIMEOUT_MS, deadline - Date.now()));
  try {
    return await withClassLease(classRef, "uploadLease", leaseMs, { deadline }, async () => {
      if (deadline - Date.now() < FL_UPLOAD_MIN_CALL_MS) {
        return "busy";
      }
      const at = now();
      const prepared = await prepareBatch(classRef, at, allowed);
      if (typeof prepared === "string") {
        return prepared;
      }
      const { batch, learnerId } = prepared;
      let answer: UploadAnswer;
      try {
        answer = await client.uploadEvents(learnerId, batch.key, batch.bodyBytes, Math.max(0, deadline - Date.now()));
      } catch (e: any) {
        console.warn(`[fl] Attention batch ${batch.batchId} kept: ${e?.message ?? e}`);
        return "sent";
      }
      await applyAnswer(classRef, batch, answer, now());
      return "sent";
    });
  } catch (e) {
    if (e instanceof ChatTurnError && e.code === "SESSION_BUSY") {
      return "busy";
    }
    throw e;
  }
}

// Whether a session's close waits for its signals: some are queued or in the saved batch, and uploads
// are not refused.
export async function signalsWaiting(classRef: DocumentReference, sessionId: string, now = Date.now()) {
  const state = uploadStateOf(await classRef.get());
  if (state.refused && (state.skipUntil ?? 0) > now) {
    return false;
  }
  const [queued, saved] = await Promise.all([
    classRef.collection(ATTENTION_QUEUE).where("sessionId", "==", sessionId).limit(1).get(),
    classRef.collection(ATTENTION_BATCHES).where("sessionId", "==", sessionId).limit(1).get(),
  ]);
  return !queued.empty || !saved.empty;
}

export type UnsavedAnswer =
  | { question_id: string; text: string; saved_before_ms: number }
  | { question_id: string; cleared: true; saved_before_ms: number };

// The newest save of each question of the session that no receipt covers yet, queued or in the saved
// batch, as a tutor request's unsaved_answers: newest first, each whole, up to ForeverLearning's count
// and size. A question whose newest save was cut for its signal, or whose text a receipt named
// screened, is left out.
export async function unsavedAnswers(classRef: DocumentReference, sessionId: string,
                                     screened: Record<string, string> | undefined, allowed: SignalAllowed,
                                     now: number): Promise<UnsavedAnswer[]> {
  const [queued, saved] = await Promise.all([
    classRef.collection(ATTENTION_QUEUE).where("sessionId", "==", sessionId).get(),
    classRef.collection(ATTENTION_BATCHES).where("sessionId", "==", sessionId).limit(1).get(),
  ]);
  const waiting = [
    ...queued.docs.map(d => ({ signal: d.get("signal") as Signal, hash: d.get("answerHash") as string | null, entryId: String(d.get("entryId")) })),
    ...((saved.docs[0]?.get("signals") ?? []) as BatchSignal[]),
  ].filter(w => w.signal.type === "answer_saved" && allowed(w.entryId, w.signal));
  const newest = new Map<string, { fields: Signal["fields"]; hash: string | null; savedAt: number }>();
  for (const { signal, hash } of waiting) {
    const questionId = String(signal.fields.question_id);
    const savedAt = savedAtOf(signal);
    if ((newest.get(questionId)?.savedAt ?? -Infinity) < savedAt) {
      newest.set(questionId, { fields: signal.fields, hash, savedAt });
    }
  }
  const answers: UnsavedAnswer[] = [];
  const byNewest = [...newest.entries()].sort(([, a], [, b]) => b.savedAt - a.savedAt);
  for (const [questionId, { fields, hash, savedAt }] of byNewest) {
    if (answers.length === MAX_UNSAVED_ANSWERS) {
      break;
    }
    if (fields.over_length || (hash && screened?.[questionId] === hash)) {
      continue;
    }
    const saved_before_ms = Math.min(MAX_SAVED_BEFORE_MS, Math.max(0, now - savedAt));
    const text = fields.answer;
    const item: UnsavedAnswer | undefined = typeof text === "string"
      ? (text.length > 0 ? { question_id: questionId, text, saved_before_ms } : undefined)
      : { question_id: questionId, cleared: true, saved_before_ms };
    if (item && unsavedBytes([...answers, item]) <= MAX_UNSAVED_BYTES) {
      answers.push(item);
    }
  }
  return answers;
}
