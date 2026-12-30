import * as admin from "firebase-admin";
import { AssistantEntry } from "../assistants";
import { ClassWrite } from "../provider";
import { FL_SIGNAL_TTL_MS } from "./constants";
import { Signal, SignalMemory, newSignalMemory } from "./attention-signals";

type DocumentReference = admin.firestore.DocumentReference;
type DocumentSnapshot = admin.firestore.DocumentSnapshot;
type Transaction = admin.firestore.Transaction;

// Attention signals wait server-side under the learner's class doc until an upload sends them.

export const ATTENTION_QUEUE = "attentionQueue";

export interface QueuedSignal {
  signal: Signal;
  // the log docs the signal stands for
  sources: string[];
  // an answer_saved's whole answer, hashed
  hash?: string;
  // the queue's order, when it is not the signal's occurredAt
  at?: number;
}

export interface AttentionSwitches { logs: boolean; state: boolean }

export const attentionSwitches = (entry: AssistantEntry | null | undefined, memoryKeySet: boolean): AttentionSwitches => ({
  logs: memoryKeySet && entry?.uploadInteractiveLogs === true,
  state: memoryKeySet && entry?.uploadInteractiveState === true,
});

export const attentionOn = (switches: AttentionSwitches) => switches.logs || switches.state;

const part = (value: unknown) => encodeURIComponent(String(value));

export const answerQueueId = (sessionId: string, questionId: string) => `answer:${part(sessionId)}:${part(questionId)}`;

// A later setting change of one interactive's setting by the same actor, or a later save of one question,
// replaces the waiting signal.
export function queueId(sessionId: string, signal: Signal): string {
  if (signal.type === "setting_changed") {
    const by = signal.actor === "system" ? ":system" : "";
    return `setting:${part(sessionId)}:${part(signal.fields.interactive_id)}:${part(signal.fields.setting)}${by}`;
  }
  if (signal.type === "answer_saved") {
    return answerQueueId(sessionId, String(signal.fields.question_id));
  }
  return `${part(sessionId)}:${part(signal.eventId)}`;
}

const QUEUE_FIELDS = ["activityId", "sessionId", "entryId", "signal", "sources", "answerHash", "at", "expireAt"];

// Where a signal is queued: its activity's session, and the assistant entry whose switches let it.
export interface QueuePlace { activityId: string; sessionId: string; entryId: string }

function queueDoc({ activityId, sessionId, entryId }: QueuePlace, { signal, sources, hash, at }: QueuedSignal) {
  const occurred = Date.parse(signal.occurredAt);
  return {
    activityId,
    sessionId,
    entryId,
    signal,
    sources: sources.length > 0 ? admin.firestore.FieldValue.arrayUnion(...sources) : [],
    answerHash: hash ?? null,
    at: at ?? occurred,
    expireAt: admin.firestore.Timestamp.fromMillis(occurred + FL_SIGNAL_TTL_MS),
  };
}

const queuePath = (sessionId: string, signal: Signal) => `${ATTENTION_QUEUE}/${queueId(sessionId, signal)}`;

export function queueWrites(place: QueuePlace, queued: QueuedSignal[]): ClassWrite[] {
  return queued.map(q => ({
    path: queuePath(place.sessionId, q.signal), data: queueDoc(place, q), mergeFields: QUEUE_FIELDS,
  }));
}

// Queues signals in a transaction, for writes that go with a session's record rather than a cursor.
export function queueInTransaction(tx: Transaction, classRef: DocumentReference, place: QueuePlace,
                                   queued: QueuedSignal[]): void {
  for (const q of queued) {
    tx.set(classRef.collection(ATTENTION_QUEUE).doc(queueId(place.sessionId, q.signal)), queueDoc(place, q),
      { mergeFields: QUEUE_FIELDS });
  }
}

export const memoryOf = (classSnap: DocumentSnapshot, recordKey: string): SignalMemory => {
  const held = classSnap.get(new admin.firestore.FieldPath("attention", "memory", recordKey));
  return held && typeof held === "object" ? { ...newSignalMemory(), ...held } : newSignalMemory();
};

export const memoryWrite = (recordKey: string, memory: SignalMemory): ClassWrite => ({
  path: "", data: { attention: { memory: { [recordKey]: memory } } },
  mergeFields: [new admin.firestore.FieldPath("attention", "memory", recordKey)],
});
