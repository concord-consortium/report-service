import { randomUUID } from "crypto";
import * as admin from "firebase-admin";
import { setTimeout as sleep } from "timers/promises";

import { ChatTurnError, asChatError } from "../codes";
import { mapDirectives } from "../directives";
import { getActivityResource, resolveActivityUrl } from "../fetch-activity";
import { findPage } from "../find-page";
import { createdAtDate } from "../drain";
import {
  advertisedBy, completenessFlags, eventTrigger, interactiveParts, opportunityObservedEvent, turnTrigger, withoutLastDeclaration,
} from "../interactive-packet";
import { learnerRef } from "../learner";
import { PermanentUnitError } from "../permanent-error";
import { sameOwner } from "../owner";
import {
  ActivityDoc, ChatTurn, ClassWrite, IdleInput, LostEvent, LostUnit, RecoveryRequest, RecoveryResult, TurnResult, TutorProvider,
  isAskedKind, isQuietTurn,
} from "../provider";
import { FOREVERLEARNING_PROVIDER_ID } from "../provider-ids";
import { sessionRef } from "../session";
import { activitySwitch, rereadAnswers } from "./activity-switch";
import { AssistantEntry, AssistantIndex } from "../assistants";
import { ATTENTION_BATCHES, SignalAllowed, signalsWaiting, unsavedAnswers, uploadOnce } from "./attention-upload";
import { Accepts, ApCatalog, acceptsOf, catalogPlace, keptCatalog } from "./catalog";
import { ChatAnswer, FlClient, Recovery, SessionStatus, isOpportunity, isRefusal } from "./client";
import {
  FL_ATTENTION_RELEASES, FL_ATTENTION_RETENTION_DAYS_DEFAULT, FL_ATTENTION_WAIT_MS, FL_CHAT_TIMEOUT_MS, FL_EVENT_TURN_DEADLINE_MS,
  FL_IN_PROGRESS_RETRY_MS, FL_PREPARE_RETRY_MS, FL_REQUEST_TIMEOUT_MS, FL_RETRIED_CALL_MS, FL_TURN_BUDGET_MS,
} from "./constants";
import { DeliveryFailure, RequestInProgress, SessionRefused, unconfirmed, unreadableReply } from "./errors";
import { checkFromRequest, claimCheck, eventChecksOf, outcomeOpen, recordCheck, runCheck } from "./event-recovery";
import {
  ActivityBuffer, acceptInterval, addLogs, betweenTurnActivity, bufferOf, eventInterval, fitToBytes, forSession,
  forUnprepared, sentBuffer,
} from "./activity-buffer";
import { LeaseBudget, newLeaseBudget, oneMoreTry, withClassLease } from "./lease";
import { buildContext, placeIds, turnPlace } from "./packet";
import {
  ATTENTION_QUEUE, QueuePlace, QueuedSignal, answerQueueId, attentionOn, attentionSwitches, memoryOf, memoryWrite, queueInTransaction,
  queueWrites,
} from "./attention-queue";
import { Signal, activityOpened, signalsForDoc } from "./attention-signals";
import {
  AnswerFields, Restore, answerHash, answerSignal, atOrBefore, entryTakesPage, questionEmbeds, questionIdFits, restoreRead,
  restoredSignals,
} from "./attention-answers";
import { ReplyParts, toReply } from "./reply";
import {
  Reservation, discardUnsent, noteRequestId, renewKey, replaceReservation, reservationRef, reserve,
} from "./reservation";
import {
  ActivitySession, FirstUpload, classFlStateOf, firstUploadQueuedWrite, isOpen, isStale, markActivitySessionClosed, openActivitySession, recordKeyOf, sendCloses,
  unmarkTutorRequest,
} from "./session";
import { StagingIdMap, catalogTaskId } from "./staging-map";
import { MAX_CONTEXT_BYTES, contextBytes, validateContext } from "./validate";

type DocumentReference = admin.firestore.DocumentReference;

// The conversation's state, session.providerState.foreverlearning.
interface FlConversationState {
  // the session this conversation last used for each activity, by its record key in the class doc
  sessions?: Record<string, string>;
  investigationId: string;
  // the last trace turn sent
  turn: number;
  buffer: ActivityBuffer;
}

const stateOf = (state: Record<string, unknown>): FlConversationState => {
  const { interval, ...rest } = state;
  return typeof state.investigationId === "string"
    ? { ...rest as unknown as FlConversationState, buffer: bufferOf(state) }
    : { ...rest as unknown as FlConversationState, investigationId: randomUUID(), turn: 0, buffer: bufferOf(state) };
};

const logDocsOf = (turn: ChatTurn) => turn.unit.docs.map(d => ({ id: d.id, data: d.data() }));

// The state the sent body was built from: a resent body keeps the investigation, turn and capture
// epoch it was built with, whatever the conversation's state was when the resend ran. `carry` is as
// sentBuffer's.
const sentState = (bodyJson: string, state: FlConversationState, carry: boolean): FlConversationState => {
  const body = JSON.parse(bodyJson);
  const trace = body.context?.envelope?.trace ?? {};
  return {
    ...state,
    investigationId: typeof trace.investigation_id === "string" ? trace.investigation_id : state.investigationId,
    turn: typeof trace.turn === "number" ? trace.turn : state.turn + 1,
    buffer: sentBuffer(state.buffer, body.session_id, body.context?.between_turn_activity, carry),
  };
};

// What a turn continues from, and whether it moved off its activity's closed session.
interface TurnAfter {
  dropSession: boolean;
  kept: FlConversationState;
}

// An event turn's buffer after its unit's logs: the observation takes the next revision, never kept in
// the buffer, so later logs take revisions above it.
const pastObservation = (buffer: ActivityBuffer): ActivityBuffer => ({ ...buffer, nextCursor: buffer.nextCursor + 1 });

// The one action each delivery state offers. A blocked delivery is never resent, so the student
// continues past it.
const OFFERED: Record<string, string> = {
  retryable: "retry", unknown: "retry", failed: "continue", blocked: "continue", closed: "new_session",
};

// The docs of one unit, with what their signals are queued under.
interface AttentionUnit {
  assistant: ChatTurn["assistant"];
  source: string;
  owner: Record<string, any>;
  activityId: string;
  docs: ChatTurn["unit"]["docs"];
}

export interface FlProviderDeps {
  client: FlClient;
  db: admin.firestore.Firestore;
  newBudget?: () => LeaseBudget;
  loadStagingMap: () => Promise<StagingIdMap | undefined>;
  retentionDays?: number;
  // FL_MEMORY_KEY has a value, so Attention uploads can be made
  memoryKeySet?: boolean;
  // the assistant entries now, whose switches decide which waiting signals are still sent
  loadAssistants: () => Promise<AssistantIndex>;
  now?: () => number;
}

export function createForeverLearningProvider({
  client, db, newBudget = newLeaseBudget, loadStagingMap, retentionDays = FL_ATTENTION_RETENTION_DAYS_DEFAULT,
  memoryKeySet = false, loadAssistants, now: clock = Date.now,
}: FlProviderDeps): TutorProvider {
  // When each conversation last tried an upload: a drain makes none once one is at or after its start.
  const uploadedAt = new Map<string, number>();

  const entriesNow = async () => new Map([...(await loadAssistants()).byKey.values()].map(e => [e.id, e]));
  // Some entry has an upload switch on, with the Memory key set.
  const uploadsOn = (entries: Map<string, AssistantEntry>) =>
    [...entries.values()].some(e => attentionOn(attentionSwitches(e, memoryKeySet)));

  // A waiting signal is sent only while its entry still has the switch that let it on.
  const signalsAllowed = (entries: Map<string, AssistantEntry>): SignalAllowed => {
    return (entryId, signal) => {
      const switches = attentionSwitches(entries.get(entryId), memoryKeySet);
      if (signal.type === "activity_opened") {
        return attentionOn(switches);
      }
      return signal.type === "answer_saved" ? switches.state : switches.logs;
    };
  };

  const uploadFor = async (classRef: DocumentReference, conversation: string, startedAt: number, deadline: number) => {
    if (!memoryKeySet || (uploadedAt.get(conversation) ?? -Infinity) >= startedAt) {
      return;
    }
    uploadedAt.set(conversation, Date.now());
    try {
      const entries = await entriesNow();
      if (!uploadsOn(entries)) {
        return;
      }
      await uploadOnce({ classRef, client, deadline, allowed: signalsAllowed(entries), now: clock });
    } catch (e: any) {
      console.warn(`[fl] Attention upload on ${classRef.path} failed: ${e?.message ?? e}`);
    }
  };

  // A close waits for its session's signals to be uploaded, unless uploads are off or refused.
  const closeWaits = (classRef: DocumentReference) => async (sessionId: string) =>
    uploadsOn(await entriesNow()) && signalsWaiting(classRef, sessionId, clock());

  // A learner doc's lesson and catalog ids, or undefined when its activityUrl or the staging map refuses it.
  const docPlace = async (doc: Record<string, any>, activityId: string) => {
    const stagingMap = await loadStagingMap();
    try {
      const lessonId = resolveActivityUrl({
        activityUrl: String(doc.activityUrl), messageActivityId: String(doc.activityId), paramActivityId: activityId,
      });
      return { lessonId, stagingMap, ids: placeIds(stagingMap, doc, lessonId) };
    } catch (e) {
      if (e instanceof PermanentUnitError) {
        return undefined;
      }
      throw e;
    }
  };
  type DocPlace = NonNullable<Awaited<ReturnType<typeof docPlace>>>;

  // The catalog task id of a question on a page of the doc's activity, when the session's catalog lists it.
  const taskOf = (place: DocPlace, doc: Record<string, any>, pageId: string, refId: string, catalog: ApCatalog) => {
    const task = catalogTaskId(place.stagingMap,
      { lessonId: place.lessonId, activityId: String(doc.activityId), pageId }, refId);
    try {
      const ids = placeIds(place.stagingMap, { ...doc, pageId }, place.lessonId);
      return task === undefined ? undefined : catalogPlace(catalog, ids.activityId, ids.pageId, task).taskId;
    } catch (e) {
      return undefined;
    }
  };

  // Work no student waits on waits for the lease no longer than one request takes.
  const shortBudget = (): LeaseBudget => ({ deadline: Math.min(newBudget().deadline, Date.now() + FL_REQUEST_TIMEOUT_MS) });
  const queuePlaceOf = (unit: Omit<AttentionUnit, "docs">, assistant: AssistantEntry, sessionId: string): QueuePlace =>
    ({ activityId: unit.activityId, sessionId, entryId: assistant.id });
  // The session's catalog, whose read has the lease's time for a second try, ending by retryUntil.
  const catalogFor = (classRef: DocumentReference, userId: string, sessionId: string, budget = shortBudget(),
                      retryUntil = Infinity) =>
    keptCatalog(classRef, sessionId, () => withClassLease(classRef, "lease", FL_RETRIED_CALL_MS, budget,
      leaseEnd => client.catalog(userId, sessionId, { retryUntil: Math.min(leaseEnd, retryUntil) })));

  // The doc's activity's saved answers, as a restore read finds them.
  const restoreFor = async (place: DocPlace, unit: Omit<AttentionUnit, "docs">, doc: Record<string, any>,
                            readCatalog: () => Promise<ApCatalog>): Promise<Restore> => {
    const activity = await getActivityResource(place.lessonId);
    const catalog = await readCatalog();
    return restoreRead({
      db, source: unit.source, owner: unit.owner, activity, pageIds: unit.assistant?.pageIds,
      taskOf: (pageId, refId) => taskOf(place, doc, pageId, refId, catalog),
    });
  };

  // A session's first upload: activity_opened, dated just before the doc that opens it so it goes first,
  // then with saved answers on each answer the restore read finds. The restored answers are dated at the
  // read, after the doc, so the queue orders them right after activity_opened, which moves earlier to make
  // room. Undefined when the doc's place is refused.
  const firstSignals = async (sessionId: string, unit: Omit<AttentionUnit, "docs">, doc: Record<string, any>,
                              readCatalog: () => Promise<ApCatalog>) => {
    const place = await docPlace(doc, unit.activityId);
    if (!place || !unit.assistant) {
      return undefined;
    }
    const restore = attentionSwitches(unit.assistant, memoryKeySet).state
      ? await restoreFor(place, unit, doc, readCatalog) : undefined;
    const restored = restore ? restoredSignals(sessionId, restore) : [];
    const openedAt = createdAtDate(doc.createdAt).getTime() - 1;
    const opened = activityOpened(sessionId, place.ids, restored.length, new Date(openedAt));
    const first = openedAt - restored.length;
    const queued: QueuedSignal[] = [
      { signal: opened, sources: [], at: first }, ...restored.map((q, i) => ({ ...q, at: first + 1 + i })),
    ];
    return { queued, restoredAt: restore?.restoredAt };
  };

  // The hook that builds a new session's first upload under the preparation's lease, or undefined when
  // the entry has Attention off. Anything it cannot build is left to the unit's commit.
  const firstUploadFor = (classRef: DocumentReference, unit: Omit<AttentionUnit, "docs">, doc: Record<string, any>,
                          userId: string): FirstUpload | undefined => {
    const assistant = unit.assistant;
    if (!assistant || !attentionOn(attentionSwitches(assistant, memoryKeySet))) {
      return undefined;
    }
    return async (sessionId, retryUntil) => {
      const first = await firstSignals(sessionId, unit, doc,
        () => keptCatalog(classRef, sessionId, () => client.catalog(userId, sessionId, { retryUntil })));
      if (!first) {
        return undefined;
      }
      return tx => {
        queueInTransaction(tx, classRef, queuePlaceOf(unit, assistant, sessionId), first.queued);
        return { restoredAt: first.restoredAt };
      };
    };
  };

  // The hook that queues a current session's saved answers again as restored, with saved answers on.
  const rereadFor = (classRef: DocumentReference, unit: Omit<AttentionUnit, "docs">, doc: Record<string, any>,
                     userId: string): FirstUpload | undefined => {
    const assistant = unit.assistant;
    if (!assistant || !attentionSwitches(assistant, memoryKeySet).state) {
      return undefined;
    }
    return async sessionId => {
      const place = await docPlace(doc, unit.activityId);
      if (!place) {
        return undefined;
      }
      const restore = await restoreFor(place, unit, doc, () => catalogFor(classRef, userId, sessionId));
      return tx => {
        queueInTransaction(tx, classRef, queuePlaceOf(unit, assistant, sessionId), restoredSignals(sessionId, restore));
        return { restoredAt: restore.restoredAt };
      };
    };
  };

  // The newest whole-answer hash the backend holds for a question of the session: its queued signal's,
  // else its signal's in the saved batch, else the last a receipt covered.
  const heldHash = async (classRef: DocumentReference, sessionId: string, questionId: string,
                          record: ActivitySession): Promise<string | undefined> => {
    const waiting = await classRef.collection(ATTENTION_QUEUE).doc(answerQueueId(sessionId, questionId)).get();
    const hash = waiting.get("answerHash");
    if (typeof hash === "string") {
      return hash;
    }
    const saved = (await classRef.collection(ATTENTION_BATCHES).where("sessionId", "==", sessionId).limit(1).get()).docs[0];
    const inBatch = (saved?.get("signals") as Array<{ signal: Signal; hash: string | null }> | undefined)
      ?.filter(s => s.signal.type === "answer_saved" && String(s.signal.fields.question_id) === questionId && s.hash)
      .pop();
    return inBatch?.hash ?? record.uploaded?.[questionId];
  };

  // The unit's forwarded answers as signals, each skipped when the restore read already saw its save or
  // the backend holds its text, the latest of several saves of one question kept.
  const answerSignals = async (unit: AttentionUnit, classRef: DocumentReference, record: ActivitySession,
                               sessionId: string, restoredAt: admin.firestore.Timestamp | undefined,
                               userId: string): Promise<QueuedSignal[]> => {
    const held = new Map<string, string>();
    const pageIds = unit.assistant?.pageIds;
    const queued: QueuedSignal[] = [];
    for (const d of unit.docs) {
      const data = d.data();
      if (data.kind !== "answer") {
        continue;
      }
      if (!entryTakesPage(pageIds, data.pageId)) {
        console.log(`[fl] answer ${d.id} is on page ${data.pageId}, which the entry leaves out`);
        continue;
      }
      if (restoredAt && data.createdAt instanceof admin.firestore.Timestamp && atOrBefore(data.createdAt, restoredAt)) {
        continue;
      }
      const place = await docPlace(data, unit.activityId);
      const embed = place && questionEmbeds(await getActivityResource(place.lessonId), pageIds).get(String(data.refId));
      const questionId = place && embed?.pageId === String(data.pageId)
        && taskOf(place, data, embed.pageId, String(data.refId), await catalogFor(classRef, userId, sessionId));
      if (!questionId) {
        console.log(`[fl] answer ${d.id} names no question of a supported type that the catalog lists on its page`);
        continue;
      }
      if (!questionIdFits(questionId, d.id)) {
        continue;
      }
      const fields: AnswerFields = data.cleared === true || typeof data.answerText !== "string" || data.answerText === ""
        ? { cleared: true } : { answerText: data.answerText, cleared: false };
      const hash = answerHash(fields);
      const newest = held.has(questionId) ? held.get(questionId) : await heldHash(classRef, sessionId, questionId, record);
      if (newest === hash) {
        continue;
      }
      held.set(questionId, hash);
      queued.push(answerSignal(d.id, createdAtDate(data.createdAt), questionId, fields));
    }
    return queued;
  };

  // The unit's signals queued on its activity's session, and the signal memory they leave, for the
  // drain to commit with its cursor. A session whose first upload was not queued at its preparation gets
  // it here.
  const attentionWrites = async (unit: AttentionUnit, classRef: DocumentReference): Promise<ClassWrite[]> => {
    const switches = attentionSwitches(unit.assistant, memoryKeySet);
    if (!unit.assistant || !attentionOn(switches)) {
      return [];
    }
    const recordKey = recordKeyOf(unit.owner, unit.activityId);
    const snap = await classRef.get();
    const state = classFlStateOf(snap);
    const record = state.activities?.[recordKey];
    if (!isOpen(record, state, Date.now(), { current: true, retentionDays })) {
      return [];
    }
    const place = queuePlaceOf(unit, unit.assistant, record.sessionId);
    const writes: ClassWrite[] = [];
    const userId = String(snap.get("learnerId"));
    const sessionId = record.sessionId;
    let restoredAt = record.restoredAt;
    if (!record.firstUploadQueued) {
      const first = await firstSignals(sessionId, unit, unit.docs[0].data(), () => catalogFor(classRef, userId, sessionId));
      if (first) {
        writes.push(...queueWrites(place, first.queued), firstUploadQueuedWrite(recordKey, first.restoredAt));
        restoredAt = first.restoredAt ?? restoredAt;
      }
    } else if (switches.state && !restoredAt) {
      // A session whose first upload went with saved answers off gets them now, with no second activity_opened.
      const docAt = await docPlace(unit.docs[0].data(), unit.activityId);
      if (docAt) {
        const restore = await restoreFor(docAt, unit, unit.docs[0].data(), () => catalogFor(classRef, userId, sessionId));
        writes.push(...queueWrites(place, restoredSignals(sessionId, restore)), firstUploadQueuedWrite(recordKey, restore.restoredAt));
        restoredAt = restore.restoredAt;
      }
    }
    if (switches.state) {
      writes.push(...queueWrites(place, await answerSignals(unit, classRef, record, sessionId, restoredAt, userId)));
    }
    if (!switches.logs) {
      return writes;
    }
    let memory = memoryOf(snap, recordKey);
    const queued: QueuedSignal[] = [];
    for (const d of unit.docs) {
      const docAt = await docPlace(d.data(), unit.activityId);
      if (!docAt) {
        continue;
      }
      const out = signalsForDoc(d.data(), d.id, docAt.ids, memory);
      memory = out.memory;
      queued.push(...out.signals.map(signal => ({ signal, sources: signal.type === "page_opened" ? [] : [d.id] })));
    }
    return [...writes, ...queueWrites(place, queued), memoryWrite(recordKey, memory)];
  };

  // A failure building the signals drops them, so a reply is never lost to them.
  const safeAttentionWrites = (unit: AttentionUnit, classRef: DocumentReference) =>
    attentionWrites(unit, classRef).catch((e): ClassWrite[] => {
      console.warn(`[fl] Attention signals of ${unit.docs[0].id} dropped: ${e?.message ?? e}`);
      return [];
    });
  const unitOf = (turn: ChatTurn): AttentionUnit => ({
    assistant: turn.assistant, source: turn.conversation.source, owner: turn.owner, activityId: turn.activityId,
    docs: turn.unit.docs,
  });

  const takesUnsaved = (accepts: Accepts, contentRelease: string | undefined) =>
    accepts.listed ? accepts.unsavedAnswers : FL_ATTENTION_RELEASES.includes(contentRelease ?? "");

  // unsaved_answers for a request on a session that takes them (its catalog answer's accepts, else its release),
  // after the drain's one upload.
  const unsavedFor = async (turn: ChatTurn, classRef: DocumentReference, sessionId: string, userId: string,
                            accepts: Accepts) => {
    const recordKey = recordKeyOf(turn.owner, turn.activityId);
    const record = classFlStateOf(await classRef.get()).activities?.[recordKey];
    const on = attentionOn(attentionSwitches(turn.assistant, memoryKeySet));
    if (record?.sessionId !== sessionId || !takesUnsaved(accepts, record.contentRelease) || !on) {
      return undefined;
    }
    const reread = isStale(record, Date.now(), retentionDays)
      ? rereadFor(classRef, unitOf(turn), turn.unit.docs[0].data(), userId) : undefined;
    if (reread) {
      await rereadAnswers(classRef, recordKey, sessionId, retentionDays, reread);
    }
    const entries = await entriesNow();
    const conversation = turn.conversation.parentPath;
    if ((uploadedAt.get(conversation) ?? -Infinity) < turn.drainStartedAt) {
      uploadedAt.set(conversation, Date.now());
      try {
        await uploadOnce({
          classRef, client, deadline: Date.now() + FL_ATTENTION_WAIT_MS, allowed: signalsAllowed(entries), now: clock,
        });
      } catch (e: any) {
        console.warn(`[fl] Attention upload before a request on ${classRef.path} failed: ${e?.message ?? e}`);
      }
    }
    const screened = classFlStateOf(await classRef.get()).activities?.[recordKey]?.screened;
    return unsavedAnswers(classRef, sessionId, screened, signalsAllowed(entries), clock());
  };

  const lostWrites = async ({ conversation, ...unit }: LostUnit): Promise<ClassWrite[]> => {
    const classRef = learnerRef(db, conversation, unit.owner);
    return classRef ? safeAttentionWrites({ ...unit, source: conversation.source }, classRef) : [];
  };

  // An answer unit commits as a log unit does: a failure building its signals drops them.
  const onAnswers = async (turn: ChatTurn) => {
    const classRef = learnerRef(db, turn.conversation, turn.owner);
    return { state: turn.state, classWrites: classRef ? await safeAttentionWrites(unitOf(turn), classRef) : [] };
  };

  // A refused session is closed only when its status says so. A status check that gets no answer, or
  // cannot get the lease, leaves the refusal unknown, so the student can resend the saved request;
  // any other answer is blocked. The check has a try at the lease even after the turn's waits have
  // run out, since a refusal can come late in a stream, and one that must end by `until` gets what is
  // left, or no answer when nothing is. A check that got no answer is tried once more only when that ends
  // by `limit`, the turn's.
  const refusal = async (classRef: DocumentReference, userId: string, recordKey: string, sessionId: string,
                         budget: LeaseBudget, e: SessionRefused, limit: number, until?: number): Promise<DeliveryFailure> => {
    let status: SessionStatus;
    try {
      status = await withClassLease<SessionStatus>(classRef, "lease", FL_RETRIED_CALL_MS, oneMoreTry(budget),
        async leaseEnd => {
          const retryUntil = Math.min(leaseEnd, limit);
          if (until === undefined) {
            return client.sessionStatus(userId, sessionId, { retryUntil });
          }
          const left = Math.min(FL_REQUEST_TIMEOUT_MS, until - Date.now());
          if (left <= 0) {
            return "unanswered";
          }
          return client.sessionStatus(userId, sessionId, { timeoutMs: left, retryUntil });
        });
    } catch (err) {
      status = "unanswered";
    }
    if (status === "closed") {
      await markActivitySessionClosed(classRef, recordKey, sessionId);
      return new DeliveryFailure("closed", "DEVELOPER_OPERATION_REFUSED", e.requestId);
    }
    return new DeliveryFailure(status === "unanswered" ? "unknown" : "blocked", "DEVELOPER_OPERATION_REFUSED",
      e.requestId);
  };

  // A refused session and a turn that never had the lease (outside a same-key resend) were never
  // accepted. So was a request refused at the door, unless it resent a key whose first send may have
  // landed: the door's refusal says nothing of that send.
  const neverAccepted = (e: unknown, sameKeyResend: boolean) => e instanceof DeliveryFailure
      && (e.code === "DEVELOPER_OPERATION_REFUSED"
      || (!sameKeyResend && e.atDoor === true && (e.state === "retryable" || e.state === "failed"))
      || (e.code === "SESSION_BUSY" && e.state === "retryable"));

  // A turn that could not get the class lease in time sent nothing under its saved request's key. A
  // retry resending a saved request under its own key keeps that key, since its first send may have
  // landed (unknown); any other request may go again under a new one (retryable).
  const busy = async (ref: DocumentReference, keepsKey: boolean): Promise<DeliveryFailure> => {
    const saved = (await ref.get()).data();
    return new DeliveryFailure(keepsKey ? "unknown" : "retryable", "SESSION_BUSY", saved?.requestId);
  };

  // A new request body for the turn: the page walk, the pinned catalog and the packet, validated, with the
  // buffer it starts from. An event turn's comes from its triggering log, and its interval is the
  // session's buffer with the unit's logs, ending with the observation.
  const buildBody = async (turn: ChatTurn, state: FlConversationState, userId: string, sessionId: string,
                           classRef: DocumentReference, budget: LeaseBudget, retryUntil: number, until?: number) => {
    const event = turn.event;
    const doc = turn.unit.docs[event ? turn.unit.docs.length - 1 : 0].data();
    const lessonId = resolveActivityUrl({
      activityUrl: String(doc.activityUrl), messageActivityId: String(doc.activityId), paramActivityId: turn.activityId,
    });
    const activity = await getActivityResource(lessonId,
      until === undefined ? {} : { timeoutMs: until - Date.now() });
    const page = findPage(activity, turn.pageKey);
    const catalog = await catalogFor(classRef, userId, sessionId, budget, retryUntil);
    const stagingMap = await loadStagingMap();
    const place = turnPlace({ catalog, doc, lessonId, stagingMap });
    const accepts = acceptsOf(catalog);
    const parts = interactiveParts(doc.interactive, page, place.place.page, catalog.registry.registry_version, accepts);
    const interactiveId = doc.interactive?.interactiveId;
    if (parts.dropped > 0) {
      console.warn(`[chat] snapshot dropped ${parts.dropped} values for ${interactiveId} in ${turn.conversation.parentPath}`);
    }
    if (parts.left.length > 0) {
      console.warn(`[chat] left out of ${interactiveId}'s context in ${turn.conversation.parentPath}: ${parts.left.join("; ")}`);
    }
    if (parts.contextUnreadable) {
      console.warn(`[chat] unreadable contextJson for ${interactiveId} in ${turn.conversation.parentPath}`);
    }
    const { prompt, trigger } = event
      ? { prompt: "", trigger: eventTrigger(event) }
      : turnTrigger(turn.unit.kind === "interactive" ? "interactive" : "user", doc);
    const trace = { clientRequestId: randomUUID(), investigationId: state.investigationId, turn: state.turn + 1 };
    const unsaved = await unsavedFor(turn, classRef, sessionId, userId, accepts);
    // Read after unsavedFor's upload, so a receipt it brought counts.
    const acceptedLogs = new Set(event
      ? classFlStateOf(await classRef.get()).activities?.[recordKeyOf(turn.owner, turn.activityId)]?.acceptedLogs ?? []
      : []);
    const between = (buffer: ActivityBuffer) => event
      ? eventInterval(buffer, completenessFlags(doc), acceptedLogs, cursor => opportunityObservedEvent(event, cursor))
      : betweenTurnActivity(buffer);
    const session = forSession(state.buffer, sessionId, recordKeyOf(turn.owner, turn.activityId));
    const start = event ? addLogs(session, logDocsOf(turn)) : session;
    const fitted = (withDeclarations: Record<string, unknown> | null) => fitToBytes(start, buffer => buildContext({
      catalog, activity, page, doc, lessonId, stagingMap, place, trigger, trace,
      interactiveContext: withDeclarations, feedbackContext: parts.feedbackContext,
      between: between(buffer), unsavedAnswers: unsaved,
    })).context;
    // With every event folded and still too large, the interactive's last declarations go, one at a time.
    let interactiveContext = parts.interactiveContext;
    let context = fitted(interactiveContext);
    const trimmed: string[] = [];
    for (let less = withoutLastDeclaration(interactiveContext); less && contextBytes(context) > MAX_CONTEXT_BYTES;
         less = withoutLastDeclaration(interactiveContext)) {
      interactiveContext = less.interactiveContext;
      trimmed.push(less.targetId);
      context = fitted(interactiveContext);
    }
    if (trimmed.length > 0) {
      console.warn(`[chat] left out of ${interactiveId}'s context in ${turn.conversation.parentPath} to fit its size: `
        + trimmed.map(id => JSON.stringify(id.slice(0, 80))).join(", "));
    }
    const validation = validateContext(context);
    if (!validation.ok) {
      console.error(`[fl] context for ${turn.unit.docs[0].id} is invalid: ${validation.errors.join("; ")}`);
      throw new PermanentUnitError("the ForeverLearning context packet is invalid", "CONTEXT_INVALID");
    }
    // The prompt is sent unchecked: one ForeverLearning refuses, such as a blank one, comes back as
    // DEVELOPER_INVALID_REQUEST, which is failed, so the student can continue past it.
    return { bodyJson: JSON.stringify({ session_id: sessionId, prompt, context }), buffer: start };
  };

  // A failure that carries the state a quiet settle saves.
  const withTurnState = (e: unknown, turnState: FlConversationState) => {
    const coded = asChatError(e);
    coded.turnState = turnState as unknown as Record<string, unknown>;
    return coded;
  };

  const withoutSession = (state: FlConversationState, recordKey: string): FlConversationState => ({
    ...state, sessions: Object.fromEntries(Object.entries(state.sessions ?? {}).filter(([k]) => k !== recordKey)),
  });

  // The state a turn that is not answered leaves: what it continues from, without its activity's
  // session when it moved off a closed one.
  const keptState = (after: TurnAfter, recordKey: string) =>
    after.dropSession ? withoutSession(after.kept, recordKey) : after.kept;

  // Sends a turn's request: `built` is the state its body is built from, `after.kept` the state it
  // continues from, which an event turn's new body replaces with the buffer that body started from. A
  // quiet unit whose activity's session closed moves to an open one, and says so in `after`.
  const sendTurn = async (turn: ChatTurn, classRef: DocumentReference, built: FlConversationState,
                          after: TurnAfter): Promise<TurnResult> => {
    const userId = (turn.learner as { learnerId: string }).learnerId;
    const event = turn.event;
    const quiet = isQuietTurn(turn.unit, event);

    const ref = reservationRef(db.doc(turn.conversation.parentPath));
    const sourceIds = turn.unit.docs.map(d => d.id);
    await discardUnsent(ref, sourceIds);
    const turnKey = recordKeyOf(turn.owner, turn.activityId);
    const firstUpload = firstUploadFor(classRef, unitOf(turn), turn.unit.docs[0].data(), userId);
    const started = Date.now();
    const limit = event ? turn.drainStartedAt + FL_EVENT_TURN_DEADLINE_MS : started + FL_TURN_BUDGET_MS;
    // A second try of a call that got no answer ends the chat's timeout before the limit; a prepare's, with the
    // activity fetch and catalog read still to come, can leave the chat that much less, as long lease waits do.
    const retryUntil = limit - FL_CHAT_TIMEOUT_MS;
    // An event turn's lease waits end a request's time before its limit, and every call it makes ends by it.
    const turnBudget = (): LeaseBudget =>
      event ? { deadline: Math.min(newBudget().deadline, limit - FL_REQUEST_TIMEOUT_MS) } : newBudget();
    let budget = turnBudget();
    const onRequestId = (id: string) => noteRequestId(ref, id);
    let keepsKey = false;
    // The failures that end an event turn with no recovery: the 409 retry's own outcome.
    const final = new WeakSet<Error>();
    let current: Reservation | undefined;
    // an event turn's chat got no HTTP answer, so a request id may never be known
    let unanswered = false;
    // that chat's resend was refused before any stream began, so any id it named is not the turn's
    let resendAtDoor = false;
    // no later check could learn more of this turn's outcome
    let settled = false;

    // A chat that must end by `until` has its timeout cut to what is left once it holds the lease.
    const chat = (saved: Reservation, leaseBudget: LeaseBudget, until?: number) =>
      withClassLease(classRef, "lease", FL_CHAT_TIMEOUT_MS, leaseBudget, async () => {
        await turn.markPending(saved.requestId,
          event ? keptState(after, turnKey) as unknown as Record<string, unknown> : undefined);
        const timeoutMs = until === undefined ? undefined : Math.max(1, until - Date.now());
        return client.chat(userId, saved.key, saved.bodyJson, onRequestId, { timeoutMs });
      });

    // A refused session's status decides its failure, which keeps whether it was refused at the door.
    const refused = async (saved: Reservation, leaseBudget: LeaseBudget, e: SessionRefused) => {
      const failure = await refusal(classRef, userId, saved.recordKey ?? turnKey, saved.sessionId, leaseBudget, e,
        limit, event ? limit : undefined);
      failure.atDoor = e.atDoor;
      return failure;
    };

    // Checks the session's /recover-form event check by `end`, its receipts left to atIdle; false when
    // there is none, it is in resend form or committed, or another drain holds it.
    const checkInPlaceOfWait = async (checked: string, end: number) => {
      const stored = eventChecksOf(await classRef.get())[checked];
      if (!stored || stored.requestId === null || stored.committed) {
        return false;
      }
      const claimed = await claimCheck(classRef, checked, Date.now());
      if (!claimed) {
        return false;
      }
      await runCheck(client, classRef, userId, claimed, end, { receipts: false, cut: true });
      return true;
    };

    // One request, sent once more under the same key after a 409 in progress, its failure mapped.
    const deliver = async (saved: Reservation, leaseBudget: LeaseBudget, until?: number): Promise<ChatAnswer> => {
      try {
        try {
          return await chat(saved, leaseBudget, until);
        } catch (e) {
          if (!(e instanceof RequestInProgress)) {
            throw e;
          }
          // Another request in the session is unsettled: the same body goes once more under the same
          // key, inside the turn's budget, after a wait or a check of the session's unsettled event turn.
          const end = Math.min(started + FL_TURN_BUDGET_MS, until ?? Infinity);
          if (!await checkInPlaceOfWait(saved.sessionId, end)) {
            await sleep(FL_IN_PROGRESS_RETRY_MS);
          }
          if (end - Date.now() <= 0) {
            const failure = unconfirmed(e.requestId);
            final.add(failure);
            throw failure;
          }
          try {
            return await chat(saved, oneMoreTry(leaseBudget), end);
          } catch (again) {
            if (again instanceof RequestInProgress) {
              const failure = unconfirmed(again.requestId);
              final.add(failure);
              throw failure;
            }
            throw again;
          }
        }
      } catch (e) {
        if (e instanceof SessionRefused) {
          throw await refused(saved, leaseBudget, e);
        }
        if (e instanceof DeliveryFailure && !e.requestId && saved.requestId) {
          const failure = new DeliveryFailure(e.state, e.code, saved.requestId);
          failure.atDoor = e.atDoor;
          failure.noAnswer = e.noAnswer;
          if (final.has(e)) {
            final.add(failure);
          }
          throw failure;
        }
        throw e;
      }
    };

    // The same body under the same key, inside the event turn's deadline and with one more try at the
    // lease, since a chat that failed late has used the turn's lease window.
    const resendSame = (saved: Reservation) =>
      withClassLease(classRef, "lease", Math.max(1, limit - Date.now()), oneMoreTry(budget),
        () => client.chat(userId, saved.key, saved.bodyJson, onRequestId, { timeoutMs: Math.max(1, limit - Date.now()) }));

    // An event turn's answer after a failure that may have hidden one: a chat with no HTTP answer is sent
    // once more under its key, and its own refusal ends the turn; an unknown outcome with a request id is
    // asked of /recover. Anything else, and any failure after /recover but an unreadable reply to its
    // resend, ends the turn with the first failure.
    const recoverEvent = async (saved: Reservation, e: unknown): Promise<ChatAnswer> => {
      if (!(e instanceof DeliveryFailure) || final.has(e)) {
        throw e;
      }
      const left = limit - Date.now();
      if (e.noAnswer) {
        unanswered = true;
        if (left <= 0) {
          throw e;
        }
        try {
          return await resendSame(saved);
        } catch (again) {
          resendAtDoor = again instanceof RequestInProgress
            || ((again instanceof DeliveryFailure || again instanceof SessionRefused) && again.atDoor === true);
          if (again instanceof RequestInProgress) {
            throw unconfirmed(again.requestId);
          }
          if (again instanceof SessionRefused) {
            throw await refused(saved, oneMoreTry(budget), again);
          }
          if (again instanceof DeliveryFailure && again.code === "IDEMPOTENCY_KEY_REUSED") {
            console.error(`[fl] event turn resend refused its own key in ${turn.conversation.parentPath}`);
          }
          throw again instanceof DeliveryFailure ? again : e;
        }
      }
      const requestId = e.requestId;
      if (e.state !== "unknown" || !requestId) {
        throw e;
      }
      // With less than a request's time left, the recorded check asks /recover later.
      if (limit - Date.now() < FL_REQUEST_TIMEOUT_MS) {
        throw e;
      }
      let recovery: Recovery;
      try {
        recovery = await withClassLease(classRef, "lease", FL_REQUEST_TIMEOUT_MS, oneMoreTry(budget),
          () => client.recover(userId, saved.sessionId, requestId,
            { timeoutMs: Math.max(1, Math.min(FL_REQUEST_TIMEOUT_MS, limit - Date.now())) }));
      } catch (err) {
        // A later /recover would be refused too, so a refusal ends the turn; one with no answer leaves a check.
        if (isRefusal(err)) {
          settled = true;
        }
        throw e;
      }
      settled = !["committed", "in_progress", "recoverable"].includes(recovery.status);
      const remaining = limit - Date.now();
      if (recovery.status === "committed" && remaining >= FL_REQUEST_TIMEOUT_MS) {
        try {
          return await client.requestResult(userId, requestId, { timeoutMs: remaining });
        } catch (err) {
          throw e;
        }
      }
      if (recovery.status === "recoverable" && remaining >= FL_REQUEST_TIMEOUT_MS) {
        try {
          return await resendSame(saved);
        } catch (err) {
          if (unreadableReply(err)) {
            throw err;
          }
          // The resend refused outright was not accepted, so there is nothing left to check.
          if (err instanceof SessionRefused || (err instanceof DeliveryFailure && !outcomeOpen(err))) {
            settled = true;
          }
          throw e;
        }
      }
      if (recovery.status === "suppressed" && recovery.receipt) {
        return { opportunity: recovery.receipt };
      }
      throw e;
    };

    const reserveTurn = async (): Promise<Reservation> => {
      // A saved request is resent even on a closed session: ForeverLearning replays it if it was
      // committed, and refuses it if not, which the status check then records as closed.
      if ((await ref.get()).exists) {
        const saved = await reserve(ref, sourceIds, () => {
          throw new DeliveryFailure("blocked", "DELIVERY_UNCONFIRMED");
        });
        keepsKey = saved.resend === "same_key";
        return saved.resend === "new_key" ? renewKey(ref, classRef) : saved;
      }
      // A record that names another session, marks this one closed, holds a close for it, or shows it
      // unused past its expiry means this conversation's session for the activity has closed. A quiet
      // unit moves to the activity's open session, or a new one.
      const mine = built.sessions?.[turnKey];
      const classState = classFlStateOf(await classRef.get());
      const held = classState.activities?.[turnKey];
      if (mine && (held?.sessionId !== mine || !isOpen(held, classState, Date.now(), { current: true, retentionDays }))) {
        if (!quiet) {
          throw new DeliveryFailure("closed", "SESSION_CLOSED");
        }
        after.dropSession = true;
      }
      const openSession = (after.dropSession ? undefined : mine)
        ?? await openActivitySession(classRef, client, userId, turnKey, budget, { current: true, retentionDays, firstUpload },
          { endBy: event ? limit : undefined, retryUntil });
      const body = await buildBody(turn, built, userId, openSession, classRef, budget, retryUntil,
        event ? limit : undefined);
      const reserved = await reserve(ref, sourceIds,
        () => ({ sessionId: openSession, recordKey: turnKey, key: randomUUID(), bodyJson: body.bodyJson }), classRef);
      if (event && reserved.bodyJson === body.bodyJson) {
        after.kept = { ...after.kept, buffer: pastObservation(body.buffer) };
      }
      return reserved;
    };

    // An event turn's receipt other than suppressed leaves its outcome unknown under the receipt's request id.
    const openReceipt = (got: ChatAnswer): ChatAnswer => {
      if (event && isOpportunity(got) && got.opportunity.status !== "suppressed") {
        throw unconfirmed(got.opportunity.request_id);
      }
      return got;
    };

    // The session an event turn is sent on: its saved request's, else the activity's open session, which
    // a quiet unit moves to; a new session has no check.
    const sendsOn = async (classSnap: admin.firestore.DocumentSnapshot) => {
      const saved = await ref.get();
      if (saved.exists) {
        return saved.get("sessionId") as string | undefined;
      }
      const classState = classFlStateOf(classSnap);
      const held = classState.activities?.[turnKey];
      return isOpen(held, classState, Date.now(), { current: true, retentionDays }) ? held.sessionId : undefined;
    };

    // A quiet unit refused at the door on a session its status check found closed is sent once more, as
    // a new request on a new session for its activity, inside the turn's limit.
    const send = async () => {
      const classSnap = await classRef.get();
      const mine = event ? await sendsOn(classSnap) : undefined;
      let until = event ? limit : undefined;
      if (mine && eventChecksOf(classSnap)[mine]) {
        const claimed = await claimCheck(classRef, mine, Date.now());
        const outcome = claimed ? await runCheck(client, classRef, userId, claimed, limit) : "stay";
        if (outcome !== "done") {
          throw new ChatTurnError("PROVIDER_ERROR", "an earlier event turn on this session is unsettled");
        }
        // The check can take most of the turn's limit, so the lease waits start after it.
        budget = turnBudget();
      }
      let saved = await reserveTurn();
      let leaseBudget = budget;
      for (let second = false; ; second = true) {
        current = saved;
        unanswered = false;
        resendAtDoor = false;
        try {
          let got: ChatAnswer;
          try {
            got = openReceipt(await deliver(saved, leaseBudget, until));
          } catch (e) {
            if (!event) {
              throw e;
            }
            got = openReceipt(await recoverEvent(saved, e));
          }
          return { reservation: saved, answer: got };
        } catch (e) {
          const closedAtDoor = e instanceof DeliveryFailure && e.state === "closed" && e.atDoor === true;
          if (second || !quiet || !closedAtDoor) {
            throw e;
          }
          after.dropSession = true;
          if (limit - Date.now() <= 0) {
            throw e;
          }
          // The lease waits leave the chat at least one request's time before the limit.
          leaseBudget = { deadline: limit - FL_REQUEST_TIMEOUT_MS };
          const fresh = await openActivitySession(classRef, client, userId, turnKey, leaseBudget,
            { current: true, retentionDays, firstUpload }, { endBy: event ? limit : undefined, retryUntil });
          const body = await buildBody(turn, built, userId, fresh, classRef, leaseBudget, retryUntil,
            event ? limit : undefined);
          saved = await replaceReservation(ref, sourceIds,
            { sessionId: fresh, recordKey: turnKey, key: randomUUID(), bodyJson: body.bodyJson }, classRef);
          if (event) {
            after.kept = { ...after.kept, buffer: pastObservation(body.buffer) };
          }
          until = limit;
        }
      }
    };
    let sendResult;
    try {
      sendResult = await send();
    } catch (e) {
      const failure = e instanceof ChatTurnError && e.code === "SESSION_BUSY" ? await busy(ref, keepsKey) : e;
      const open = failure instanceof DeliveryFailure && failure.state === "unknown" && failure.requestId;
      // An unreadable reply was committed, so it is checked later like an open outcome, which releases it.
      if (event && current && !settled && (open || unreadableReply(failure) || (unanswered && outcomeOpen(failure)))) {
        const checkId = resendAtDoor ? null : (failure as DeliveryFailure).requestId ?? null;
        await recordCheck(classRef, checkFromRequest(current.bodyJson, checkId, current.sessionId,
          started, current.key, turn.conversation.parentPath, current.recordKey)).catch(err => {
          console.warn(`[fl] event recovery ${turn.conversation.parentPath}: the check was not recorded: ${err?.message ?? err}`);
        });
      }
      // A request ForeverLearning never accepted stops counting toward its session's end.
      if (current?.recordKey && neverAccepted(failure, unanswered || keepsKey)) {
        await unmarkTutorRequest(classRef, current.recordKey, current.sessionId, current.key);
      }
      throw failure;
    }
    const { reservation, answer } = sendResult;
    const { sessionId } = reservation;
    const recordKey = reservation.recordKey ?? turnKey;
    const sent = sentState(reservation.bodyJson, after.kept, !event);
    const sessions = { ...sent.sessions, [recordKey]: sessionId };

    if (isOpportunity(answer)) {
      const receipt = answer.opportunity;
      if (!event) {
        throw unconfirmed(receipt.request_id);
      }
      // A suppressed opportunity was no tutor request, and its interval is advanced as a reply's is.
      await unmarkTutorRequest(classRef, recordKey, sessionId, reservation.key);
      return {
        reply: null,
        state: { ...sent, sessions, buffer: acceptInterval(forSession(sent.buffer, sessionId, recordKey), receipt.accepted_activity) },
        serverDocs: { request: null },
      };
    }

    const collected = answer;
    const pageVisitId = String(turn.unit.docs[0].get("pageVisitId") ?? "");
    let parts: ReplyParts;
    try {
      parts = toReply(collected.packet, collected.requestId, sessionId, pageVisitId);
    } catch (e) {
      // A committed reply with no receipt holds automatic help for the page visit until a check releases it.
      if (event) {
        await recordCheck(classRef, checkFromRequest(reservation.bodyJson, collected.requestId, sessionId, started,
          reservation.key, turn.conversation.parentPath, reservation.recordKey)).catch(err => {
          console.warn(`[fl] event recovery ${turn.conversation.parentPath}: the check was not recorded: ${err?.message ?? err}`);
        });
      }
      throw e;
    }
    const { reply, record, accepted, packet } = parts;
    // A no_reply is silent, so it carries no directives.
    if (packet.disposition === "reply") {
      const mapped = mapDirectives(packet.directives ?? [], advertisedBy(JSON.parse(reservation.bodyJson).context?.interactive_context));
      if (mapped.highlights.length > 0) {
        reply.highlights = mapped.highlights;
      }
      if (mapped.tours.length > 0) {
        reply.tours = mapped.tours;
      }
      if (mapped.changeRequests.length > 0) {
        reply.changeRequests = mapped.changeRequests;
      }
      for (const { directiveId, reason } of mapped.dropped) {
        console.warn(`[chat] dropped directive ${directiveId} (${reason}) in ${turn.conversation.parentPath}`);
      }
    }
    if (collected.sessionEnded) {
      await markActivitySessionClosed(classRef, recordKey, sessionId);
    }
    const nextState = { ...sent, sessions, buffer: acceptInterval(forSession(sent.buffer, sessionId, recordKey), accepted) };
    if (event && packet.disposition === "no_reply") {
      return { reply: null, state: nextState, serverDocs: { request: null } };
    }
    const resent = turn.session.resend;
    const lastId = turn.unit.docs[turn.unit.docs.length - 1].id;
    return {
      reply,
      state: nextState,
      replyRecord: record,
      serverDocs: { request: null },
      ...(resent?.noticeId && resent.messageId === lastId
        ? { resolvesNotice: { noticeId: resent.noticeId, resolution: "recovered" as const } }
        : {}),
    };
  };

  const replyToTurn = async (turn: ChatTurn): Promise<TurnResult> => {
    const classRef = learnerRef(db, turn.conversation, turn.owner);
    if (turn.conversation.type !== "learner" || turn.assistant?.provider !== FOREVERLEARNING_PROVIDER_ID
        || !turn.learner || !classRef) {
      throw new PermanentUnitError("ForeverLearning answers only learners in its own activities", "INTERNAL_ERROR");
    }
    const state = stateOf(turn.state);
    const turnKey = recordKeyOf(turn.owner, turn.activityId);
    if (turn.unit.kind !== "log") {
      const askedAfter = { dropSession: false, kept: state };
      try {
        return await sendTurn(turn, classRef, state, askedAfter);
      } catch (e) {
        throw askedAfter.dropSession ? withTurnState(e, keptState(askedAfter, turnKey)) : e;
      }
    }
    // Logs of an activity with no session yet go in a buffer of no session kept for that activity, which
    // its first session takes, never in another activity's buffer.
    const held = classFlStateOf(await classRef.get()).activities?.[turnKey];
    const buffer = held?.sessionId ? forSession(state.buffer, held.sessionId, turnKey) : forUnprepared(state.buffer, turnKey);
    const withLogs = addLogs(buffer, logDocsOf(turn));
    if (!turn.event) {
      return { reply: null, state: { ...state, buffer: withLogs } };
    }
    const after = { dropSession: false, kept: { ...state, buffer: pastObservation(withLogs) } };
    try {
      return await sendTurn(turn, classRef, { ...state, buffer }, after);
    } catch (e) {
      throw withTurnState(e, keptState(after, turnKey));
    }
  };

  const processTurn = async (turn: ChatTurn): Promise<TurnResult> => {
    const classRef = learnerRef(db, turn.conversation, turn.owner);
    let result: TurnResult;
    try {
      result = await replyToTurn(turn);
    } catch (e) {
      // The drain commits these only when it settles the failure quietly.
      const coded = asChatError(e);
      const failedWrites = classRef ? await safeAttentionWrites(unitOf(turn), classRef) : [];
      if (failedWrites.length > 0) {
        coded.classWrites = failedWrites;
      }
      throw coded;
    }
    const classWrites = classRef ? await safeAttentionWrites(unitOf(turn), classRef) : [];
    return classWrites.length > 0 ? { ...result, classWrites } : result;
  };

  // A retry only marks the saved reservation's resend mode and clears the delivery; the drain's next
  // turn resends it through processTurn, with the same checks, timeouts and failure recording as any
  // turn. A retryable refusal was never accepted, and after 409 REQUEST_FAILED the old key is
  // refused, so it gets a new key; an unknown outcome keeps its key, so ForeverLearning replays a
  // committed result instead of charging twice.
  const recover = async (req: RecoveryRequest): Promise<RecoveryResult> => {
    const control = req.control.data();
    const delivery = req.parent.delivery;
    if (!delivery || !sameOwner(req.owner, control) || control.recoveryId !== delivery.id
        || OFFERED[delivery.state] !== control.action) {
      return { disposition: "stale_or_invalid" };
    }
    const noticeId = `delivery-${delivery.id}`;
    if (control.action === "retry") {
      const saved = (await reservationRef(db.doc(req.conversation.parentPath)).get()).data();
      const resend = delivery.state === "retryable" ? "new_key" : "same_key";
      // An unknown outcome may have been committed, so only its saved request may go again. Without
      // one, the retry leaves a request with no body, which the resend refuses as damaged (blocked)
      // instead of building and charging a new one.
      const request = saved ? { ...saved, resend }
        : resend === "same_key" ? { version: 1, sourceIds: [delivery.messageId], resend } : null;
      return {
        disposition: "accepted",
        effects: {
          clearDelivery: true, resendMessageId: delivery.messageId, resendNoticeId: noticeId,
          ...(request ? { serverDocs: { request } } : {}),
        },
      };
    }
    if (control.action === "continue") {
      return {
        disposition: "accepted",
        effects: {
          clearDelivery: true, advancePastMessageId: delivery.messageId, serverDocs: { request: null },
          resolveNotice: { noticeId, resolution: "continued" },
        },
      };
    }
    // The held message's activity's session is closed: its next send opens a new one.
    const held = await db.doc(`${req.conversation.parentPath}/messages/${delivery.messageId}`).get();
    const { sessions, ...rest } = req.state as Partial<FlConversationState>;
    const heldKey = held.exists ? recordKeyOf(req.owner, String(held.get("activityId"))) : undefined;
    const kept = Object.fromEntries(Object.entries(sessions ?? {}).filter(([k]) => k !== heldKey));
    return {
      disposition: "accepted",
      state: { ...rest, sessions: kept },
      effects: { clearDelivery: true, serverDocs: { request: null }, newSessionNotice: true },
    };
  };

  const classOf = (conversation: ChatTurn["conversation"], owner: Record<string, any>) => {
    const classRef = learnerRef(db, conversation, owner);
    if (!classRef) {
      throw new PermanentUnitError("no learner class doc for this conversation's owner", "INTERNAL_ERROR");
    }
    return classRef;
  };

  // When a log or answer last failed to prepare its activity's session, by record key.
  const prepareFailedAt = new Map<string, number>();

  // A log or answer whose session cannot be prepared now is left for a later doc to try again, waiting
  // for the lease no longer than one request takes; a user or interactive doc's turn prepares its own.
  const switchActivity = async ({ conversation, owner, doc, learnerId, routed, assistant, drainStartedAt }: ActivityDoc) => {
    const kind = doc.get("kind");
    const activityId = String(doc.get("activityId"));
    const recordKey = recordKeyOf(owner, activityId);
    const turnDoc = isAskedKind(kind);
    const recent = Date.now() - (prepareFailedAt.get(recordKey) ?? -Infinity) < FL_PREPARE_RETRY_MS;
    // An answer doc prepares a session only when its entry would take the answer.
    const prepares = routed && (kind !== "answer" || (attentionSwitches(assistant, memoryKeySet).state
      && entryTakesPage(assistant?.pageIds, doc.get("pageId"))));
    try {
      const classRef = classOf(conversation, owner);
      const attentionAt = { assistant: assistant ?? null, source: conversation.source, owner, activityId };
      await activitySwitch({
        classRef, sessionDocRef: sessionRef(db.doc(conversation.parentPath)), owner,
        firstUpload: routed ? firstUploadFor(classRef, attentionAt, doc.data(), learnerId) : undefined,
        reread: routed ? rereadFor(classRef, attentionAt, doc.data(), learnerId) : undefined,
        pageId: String(doc.get("pageId")),
        kind, activityId, client, userId: learnerId, retentionDays, routed: prepares && !recent,
        budget: turnDoc ? newBudget() : shortBudget(), deadline: drainStartedAt + FL_EVENT_TURN_DEADLINE_MS,
      });
    } catch (e: any) {
      if (turnDoc) {
        throw e;
      }
      prepareFailedAt.set(recordKey, Date.now());
      console.warn(`[fl] no session prepared for ${kind} ${doc.id}: ${e?.message ?? e}`);
    }
  };

  // The conversation's due checks of unsettled event turns, one after another inside `deadline`.
  const runDueChecks = async (classRef: DocumentReference, conversation: string, deadline: number,
                              stop: () => Promise<boolean>) => {
    const snap = await classRef.get();
    const learnerId = snap.get("learnerId");
    const due = Object.values(eventChecksOf(snap))
      .filter(c => c.conversation === conversation && c.dueAt <= Date.now());
    for (const c of due) {
      if (await stop()) {
        return;
      }
      const now = Date.now();
      const claimed = typeof learnerId === "string" ? await claimCheck(classRef, c.sessionId, now, now) : null;
      if (claimed && await runCheck(client, classRef, learnerId, claimed, deadline) === "skipped") {
        return;
      }
    }
  };

  // An event turn whose outcome a dead drain or a failed commit lost is checked later from its saved
  // request: by the delivery's request id, else the saved one's, else in its resend form.
  const lostEvent = async ({ conversation, owner, requestId, turnAt }: LostEvent) => {
    const classRef = learnerRef(db, conversation, owner);
    const saved = (await reservationRef(db.doc(conversation.parentPath)).get()).data();
    if (!classRef || !saved?.bodyJson || !saved.sessionId) {
      return;
    }
    await recordCheck(classRef, checkFromRequest(saved.bodyJson, requestId ?? saved.requestId ?? null, saved.sessionId,
      turnAt, saved.key, conversation.parentPath, saved.recordKey));
  };

  // A drain handing a waiting turn to a wake leaves the checks, the upload and the closes to it, and a
  // busy lease leaves them to the next drain, so they never delay a turn. The upload and the closes are
  // left too when the invocation has less than a call's time left.
  // Each step of idle work starts only with no student's message waiting, so the drain takes its turn
  // instead: a due event check, the upload, and each close.
  const atIdle = async ({ conversation, owner, turnPending, startedAt, failing, studentWaiting }: IdleInput) => {
    const classRef = learnerRef(db, conversation, owner);
    if (!classRef || turnPending) {
      return;
    }
    if (!failing) {
      await runDueChecks(classRef, conversation.parentPath, startedAt + FL_EVENT_TURN_DEADLINE_MS, studentWaiting);
    }
    if (startedAt + FL_EVENT_TURN_DEADLINE_MS - Date.now() < FL_REQUEST_TIMEOUT_MS || await studentWaiting()) {
      return;
    }
    await uploadFor(classRef, conversation.parentPath, startedAt, Date.now() + FL_REQUEST_TIMEOUT_MS);
    await sendCloses(classRef, client, { deadline: Math.min(newBudget().deadline, Date.now() + FL_REQUEST_TIMEOUT_MS) }, {
      waits: closeWaits(classRef),
      lastStart: startedAt + FL_EVENT_TURN_DEADLINE_MS - FL_REQUEST_TIMEOUT_MS,
      stop: studentWaiting,
    });
  };

  return {
    maxTurnsPerDrain: 1,
    eventTurns: true,
    processTurn,
    recover,
    switchActivity,
    atIdle,
    lostEvent,
    lostWrites,
    onAnswers,
  };
}
