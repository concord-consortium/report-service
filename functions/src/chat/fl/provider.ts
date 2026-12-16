import { randomUUID } from "crypto";
import * as admin from "firebase-admin";
import { setTimeout as sleep } from "timers/promises";

import { ChatTurnError } from "../codes";
import { mapDirectives } from "../directives";
import { getActivityResource, resolveActivityUrl } from "../fetch-activity";
import { findPage } from "../find-page";
import { createdAtDate } from "../drain";
import { advertisedBy, interactiveParts, turnTrigger } from "../interactive-packet";
import { learnerRef } from "../learner";
import { PermanentUnitError } from "../permanent-error";
import { sameOwner } from "../owner";
import { ActivityDoc, ChatTurn, IdleInput, RecoveryRequest, RecoveryResult, TurnResult, TutorProvider } from "../provider";
import { FOREVERLEARNING_PROVIDER_ID } from "../provider-ids";
import { sessionRef } from "../session";
import { activitySwitch } from "./activity-switch";
import { cachedCatalog } from "./catalog";
import { FlClient, SessionStatus } from "./client";
import {
  AP_REPLY_TIMEOUT_MS, FL_ATTENTION_RETENTION_DAYS_DEFAULT, FL_CHAT_TIMEOUT_MS, FL_IN_PROGRESS_RETRY_MS,
  FL_PREPARE_RETRY_MS, FL_REQUEST_TIMEOUT_MS, FL_TURN_BUDGET_MS,
} from "./constants";
import { DeliveryFailure, RequestInProgress, SessionRefused, unconfirmed } from "./errors";
import {
  ActivityBuffer, acceptInterval, addLogs, betweenTurnActivity, bufferOf, fitToBytes, forSession, sentBuffer,
} from "./activity-buffer";
import { LeaseBudget, newLeaseBudget, oneMoreTry, withClassLease } from "./lease";
import { buildContext, turnPlace } from "./packet";
import { toReply } from "./reply";
import { Reservation, discardUnsent, noteRequestId, renewKey, reservationRef, reserve } from "./reservation";
import {
  classFlStateOf, markActivitySessionClosed, openActivitySession, recordKeyOf, sendCloses, unmarkTutorRequest,
} from "./session";
import { StagingIdMap } from "./staging-map";
import { validateContext } from "./validate";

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

// The state the sent body was built from: a resent body keeps the investigation, turn and capture
// epoch it was built with, whatever the conversation's state was when the resend ran.
const sentState = (bodyJson: string, state: FlConversationState): FlConversationState => {
  const body = JSON.parse(bodyJson);
  const trace = body.context?.envelope?.trace ?? {};
  return {
    ...state,
    investigationId: typeof trace.investigation_id === "string" ? trace.investigation_id : state.investigationId,
    turn: typeof trace.turn === "number" ? trace.turn : state.turn + 1,
    buffer: sentBuffer(state.buffer, body.session_id, body.context?.between_turn_activity),
  };
};

// The one action each delivery state offers. A blocked delivery is never resent, so the student
// continues past it.
const OFFERED: Record<string, string> = {
  retryable: "retry", unknown: "retry", failed: "continue", blocked: "continue", closed: "new_session",
};

export interface FlProviderDeps {
  client: FlClient;
  db: admin.firestore.Firestore;
  newBudget?: () => LeaseBudget;
  loadStagingMap: () => Promise<StagingIdMap | undefined>;
  retentionDays?: number;
}

export function createForeverLearningProvider({
  client, db, newBudget = newLeaseBudget, loadStagingMap, retentionDays = FL_ATTENTION_RETENTION_DAYS_DEFAULT,
}: FlProviderDeps): TutorProvider {
  // A refused session is closed only when its status says so. A status check that gets no answer, or
  // cannot get the lease, leaves the refusal unknown, so the student can resend the saved request;
  // any other answer is blocked. The check has a try at the lease even after the turn's waits have
  // run out, since a refusal can come late in a stream.
  const refusal = async (classRef: DocumentReference, userId: string, recordKey: string, sessionId: string,
                         budget: LeaseBudget, e: SessionRefused): Promise<DeliveryFailure> => {
    let status: SessionStatus;
    try {
      status = await withClassLease(classRef, "lease", FL_REQUEST_TIMEOUT_MS, oneMoreTry(budget),
        () => client.sessionStatus(userId, sessionId));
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

  // A refusal at the door, a refused session and a turn that never had the lease (outside a same-key
  // resend, whose first send may have landed) were never accepted.
  const neverAccepted = (e: unknown) => e instanceof DeliveryFailure && (e.code === "DEVELOPER_OPERATION_REFUSED"
      || (e.atDoor === true && (e.state === "retryable" || e.state === "failed"))
      || (e.code === "SESSION_BUSY" && e.state === "retryable"));

  // A turn that could not get the class lease in time sent nothing under its saved request's key. A
  // retry resending a saved request under its own key keeps that key, since its first send may have
  // landed (unknown); any other request may go again under a new one (retryable).
  const busy = async (ref: DocumentReference, keepsKey: boolean): Promise<DeliveryFailure> => {
    const saved = (await ref.get()).data();
    return new DeliveryFailure(keepsKey ? "unknown" : "retryable", "SESSION_BUSY", saved?.requestId);
  };

  // A new request body for the turn: the page walk, the pinned catalog and the packet, validated.
  const buildBody = async (turn: ChatTurn, state: FlConversationState, userId: string, sessionId: string,
                           classRef: DocumentReference, budget: LeaseBudget) => {
    const doc = turn.unit.docs[0].data();
    const lessonId = resolveActivityUrl({
      activityUrl: String(doc.activityUrl), messageActivityId: String(doc.activityId), paramActivityId: turn.activityId,
    });
    const activity = await getActivityResource(lessonId);
    const page = findPage(activity, turn.pageKey);
    const catalog = await cachedCatalog(sessionId,
      () => withClassLease(classRef, "lease", FL_REQUEST_TIMEOUT_MS, budget, () => client.catalog(userId, sessionId)));
    const stagingMap = await loadStagingMap();
    const place = turnPlace({ catalog, doc, lessonId, stagingMap });
    const parts = interactiveParts(doc.interactive, page, place.place.page);
    const interactiveId = doc.interactive?.interactiveId;
    if (parts.dropped > 0) {
      console.warn(`[chat] snapshot dropped ${parts.dropped} values for ${interactiveId} in ${turn.conversation.parentPath}`);
    }
    if (parts.contextUnreadable) {
      console.warn(`[chat] unreadable contextJson for ${interactiveId} in ${turn.conversation.parentPath}`);
    }
    const { prompt, trigger } = turnTrigger(turn.unit.kind === "interactive" ? "interactive" : "user", doc);
    const trace = { clientRequestId: randomUUID(), investigationId: state.investigationId, turn: state.turn + 1 };
    const { context } = fitToBytes(forSession(state.buffer, sessionId), buffer => buildContext({
      catalog, activity, page, doc, lessonId, stagingMap, place, trigger, trace,
      interactiveContext: parts.interactiveContext, feedbackContext: parts.feedbackContext,
      between: betweenTurnActivity(buffer),
    }));
    const validation = validateContext(context);
    if (!validation.ok) {
      console.error(`[fl] context for ${turn.unit.docs[0].id} is invalid: ${validation.errors.join("; ")}`);
      throw new PermanentUnitError("the ForeverLearning context packet is invalid", "CONTEXT_INVALID");
    }
    // The prompt is sent unchecked: one ForeverLearning refuses, such as a blank one, comes back as
    // DEVELOPER_INVALID_REQUEST, which is failed, so the student can continue past it.
    return JSON.stringify({ session_id: sessionId, prompt, context });
  };

  const processTurn = async (turn: ChatTurn): Promise<TurnResult> => {
    const classRef = learnerRef(db, turn.conversation, turn.owner);
    if (turn.conversation.type !== "learner" || turn.assistant?.provider !== FOREVERLEARNING_PROVIDER_ID
        || !turn.learner || !classRef) {
      throw new PermanentUnitError("ForeverLearning answers only learners in its own activities", "INTERNAL_ERROR");
    }
    const state = stateOf(turn.state);
    if (turn.unit.kind === "log") {
      const held = classFlStateOf(await classRef.get()).activities?.[recordKeyOf(turn.owner, turn.activityId)];
      const buffer = held?.sessionId ? forSession(state.buffer, held.sessionId) : state.buffer;
      return {
        reply: null,
        state: { ...state, buffer: addLogs(buffer, turn.unit.docs.map(d => ({ id: d.id, data: d.data() }))) },
      };
    }
    const budget = newBudget();
    const userId = turn.learner.learnerId;

    const ref = reservationRef(db.doc(turn.conversation.parentPath));
    const sourceIds = turn.unit.docs.map(d => d.id);
    await discardUnsent(ref, sourceIds);
    const turnKey = recordKeyOf(turn.owner, turn.activityId);
    const started = Date.now();
    let keepsKey = false;
    let current: Reservation | undefined;
    const send = async () => {
      let saved: Reservation;
      // A saved request is resent even on a closed session: ForeverLearning replays it if it was
      // committed, and refuses it if not, which the status check then records as closed.
      if ((await ref.get()).exists) {
        saved = await reserve(ref, sourceIds, () => {
          throw new DeliveryFailure("blocked", "DELIVERY_UNCONFIRMED");
        });
        keepsKey = saved.resend === "same_key";
        if (saved.resend === "new_key") {
          saved = await renewKey(ref, classRef);
        }
      } else {
        // A record that names another session, marks this one closed, or holds a close for it means this
        // conversation's session for the activity has closed.
        const mine = state.sessions?.[turnKey];
        const classState = classFlStateOf(await classRef.get());
        const held = classState.activities?.[turnKey];
        if (mine && (held?.sessionId !== mine || held.closed || classState.closes?.[mine])) {
          throw new DeliveryFailure("closed", "SESSION_CLOSED");
        }
        const openSession = mine
          ?? await openActivitySession(classRef, client, userId, turnKey, budget, { current: true, retentionDays });
        const body = await buildBody(turn, state, userId, openSession, classRef, budget);
        saved = await reserve(ref, sourceIds,
          () => ({ sessionId: openSession, recordKey: turnKey, key: randomUUID(), bodyJson: body }), classRef);
      }
      current = saved;
      const { key, bodyJson } = saved;
      const chat = (leaseBudget: LeaseBudget, timeoutMs?: number) =>
        withClassLease(classRef, "lease", timeoutMs ?? FL_CHAT_TIMEOUT_MS, leaseBudget, async () => {
          await turn.markPending(saved.requestId);
          return client.chat(userId, key, bodyJson, id => noteRequestId(ref, id), timeoutMs);
        });
      let answer;
      try {
        try {
          answer = await chat(budget);
        } catch (e) {
          if (!(e instanceof RequestInProgress)) {
            throw e;
          }
          // Another request in the session is unsettled: the same body goes once more under the same
          // key, inside the turn's budget.
          await sleep(FL_IN_PROGRESS_RETRY_MS);
          const left = started + FL_TURN_BUDGET_MS - Date.now();
          if (left <= 0) {
            throw unconfirmed(e.requestId);
          }
          try {
            answer = await chat(oneMoreTry(budget), Math.min(FL_CHAT_TIMEOUT_MS, left));
          } catch (again) {
            throw again instanceof RequestInProgress ? unconfirmed(again.requestId) : again;
          }
        }
      } catch (e) {
        if (e instanceof SessionRefused) {
          throw await refusal(classRef, userId, saved.recordKey ?? turnKey, saved.sessionId, budget, e);
        }
        if (e instanceof DeliveryFailure && !e.requestId && saved.requestId) {
          const failure = new DeliveryFailure(e.state, e.code, saved.requestId);
          failure.atDoor = e.atDoor;
          throw failure;
        }
        throw e;
      }
      return { reservation: saved, collected: answer };
    };
    let sendResult;
    try {
      sendResult = await send();
    } catch (e) {
      const failure = e instanceof ChatTurnError && e.code === "SESSION_BUSY" ? await busy(ref, keepsKey) : e;
      // A request ForeverLearning never accepted stops counting toward its session's end.
      if (current?.recordKey && neverAccepted(failure)) {
        await unmarkTutorRequest(classRef, current.recordKey, current.sessionId, current.key);
      }
      throw failure;
    }
    const { reservation, collected } = sendResult;
    const { sessionId } = reservation;
    const sent = sentState(reservation.bodyJson, state);

    const pageVisitId = String(turn.unit.docs[0].get("pageVisitId") ?? "");
    const { reply, record, accepted, packet } = toReply(collected.packet, collected.requestId, sessionId, pageVisitId);
    // A no_reply is silent, so it carries no directives.
    if (packet.disposition === "reply") {
      const mapped = mapDirectives(packet.directives ?? [], advertisedBy(JSON.parse(reservation.bodyJson).context?.interactive_context));
      if (mapped.highlights.length > 0) {
        reply.highlights = mapped.highlights;
      }
      if (mapped.tours.length > 0) {
        reply.tours = mapped.tours;
      }
      for (const { directiveId, reason } of mapped.dropped) {
        console.warn(`[chat] dropped directive ${directiveId} (${reason}) in ${turn.conversation.parentPath}`);
      }
    }
    if (collected.sessionEnded) {
      await markActivitySessionClosed(classRef, reservation.recordKey ?? turnKey, sessionId);
    }
    const resent = turn.session.resend;
    const lastId = turn.unit.docs[turn.unit.docs.length - 1].id;
    return {
      reply,
      state: {
        ...sent, sessions: { ...sent.sessions, [reservation.recordKey ?? turnKey]: sessionId },
        buffer: acceptInterval(forSession(sent.buffer, sessionId), accepted),
      },
      replyRecord: record,
      serverDocs: { request: null },
      ...(resent?.noticeId && resent.messageId === lastId
        ? { resolvesNotice: { noticeId: resent.noticeId, resolution: "recovered" as const } }
        : {}),
    };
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
  const switchActivity = async ({ conversation, owner, doc, learnerId, routed }: ActivityDoc) => {
    const kind = doc.get("kind");
    const activityId = String(doc.get("activityId"));
    const recordKey = recordKeyOf(owner, activityId);
    const turnDoc = kind === "user" || kind === "interactive";
    const recent = Date.now() - (prepareFailedAt.get(recordKey) ?? -Infinity) < FL_PREPARE_RETRY_MS;
    try {
      await activitySwitch({
        classRef: classOf(conversation, owner), sessionDocRef: sessionRef(db.doc(conversation.parentPath)), owner,
        kind, activityId, client, userId: learnerId, retentionDays, routed: routed && !recent,
        budget: turnDoc ? newBudget() : { deadline: Math.min(newBudget().deadline, Date.now() + FL_REQUEST_TIMEOUT_MS) },
      });
    } catch (e: any) {
      if (turnDoc) {
        throw e;
      }
      prepareFailedAt.set(recordKey, Date.now());
      console.warn(`[fl] no session prepared for ${kind} ${doc.id}: ${e?.message ?? e}`);
    }
  };

  // Closes go before a turn only when they still leave the turn its whole budget inside AP's wait.
  const beforeTurn = async (turn: ChatTurn) => {
    const classRef = classOf(turn.conversation, turn.owner);
    const closes = Object.keys(classFlStateOf(await classRef.get()).closes ?? {}).length;
    const left = createdAtDate(turn.unit.docs[0].get("createdAt")).getTime() + AP_REPLY_TIMEOUT_MS - Date.now();
    const slack = left - FL_TURN_BUDGET_MS - closes * FL_REQUEST_TIMEOUT_MS;
    if (closes > 0 && slack >= 0) {
      await sendCloses(classRef, client, { deadline: Date.now() + slack });
    }
  };

  // A drain handing a waiting turn to a wake leaves the closes to it, and a busy lease leaves them to the
  // next drain, so they never delay a turn.
  const atIdle = async ({ conversation, owner, turnPending }: IdleInput) => {
    const classRef = learnerRef(db, conversation, owner);
    if (classRef && !turnPending) {
      await sendCloses(classRef, client, { deadline: Math.min(newBudget().deadline, Date.now() + FL_REQUEST_TIMEOUT_MS) });
    }
  };

  return {
    maxTurnsPerDrain: 1,
    processTurn,
    recover,
    switchActivity,
    beforeTurn,
    atIdle,
  };
}
