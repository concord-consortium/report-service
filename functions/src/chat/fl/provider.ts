import { randomUUID } from "crypto";
import * as admin from "firebase-admin";

import { ChatTurnError } from "../codes";
import { mapDirectives } from "../directives";
import { getActivityResource, resolveActivityUrl } from "../fetch-activity";
import { findPage } from "../find-page";
import { advertisedBy, interactiveParts, turnTrigger } from "../interactive-packet";
import { learnerRef } from "../learner";
import { PermanentUnitError } from "../permanent-error";
import { sameOwner } from "../owner";
import { ChatTurn, RecoveryRequest, RecoveryResult, TurnResult, TutorProvider } from "../provider";
import { FOREVERLEARNING_PROVIDER_ID } from "../provider-ids";
import { cachedCatalog } from "./catalog";
import { FlClient, SessionStatus } from "./client";
import { FL_CHAT_TIMEOUT_MS, FL_REQUEST_TIMEOUT_MS } from "./constants";
import { DeliveryFailure, SessionRefused } from "./errors";
import { Interval, acceptInterval, betweenTurnActivity, newInterval } from "./interval";
import { LeaseBudget, newLeaseBudget, oneMoreTry, withClassLease } from "./lease";
import { buildContext, turnPlace } from "./packet";
import { toReply } from "./reply";
import { Reservation, discardUnsent, noteRequestId, renewKey, reservationRef, reserve } from "./reservation";
import { classSessionOf, markClassSessionClosed, openClassSession } from "./session";
import { StagingIdMap } from "./staging-map";
import { validateContext } from "./validate";

type DocumentReference = admin.firestore.DocumentReference;

// The conversation's state, session.providerState.foreverlearning.
interface FlConversationState {
  // the class session this conversation last used
  sessionId?: string;
  investigationId: string;
  // the last trace turn sent
  turn: number;
  interval: Interval;
}

const stateOf = (state: Record<string, unknown>): FlConversationState =>
  typeof state.investigationId === "string"
    ? state as unknown as FlConversationState
    : { investigationId: randomUUID(), turn: 0, interval: newInterval(randomUUID()) };

// The state the sent body was built from: a resent body keeps the investigation, turn and interval
// it was built with, whatever the conversation's state was when the resend ran.
const sentState = (bodyJson: string, state: FlConversationState): FlConversationState => {
  const context = JSON.parse(bodyJson).context ?? {};
  const trace = context.envelope?.trace ?? {};
  const between = context.between_turn_activity ?? {};
  const revision = Number(between.to_revision);
  return {
    ...state,
    investigationId: typeof trace.investigation_id === "string" ? trace.investigation_id : state.investigationId,
    turn: typeof trace.turn === "number" ? trace.turn : state.turn + 1,
    interval: typeof between.capture_epoch === "string" && Number.isInteger(revision)
      ? { captureEpoch: between.capture_epoch, acceptedRevision: revision }
      : state.interval,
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
}

export function createForeverLearningProvider({
  client, db, newBudget = newLeaseBudget, loadStagingMap,
}: FlProviderDeps): TutorProvider {
  // A refused session is closed only when its status says so. A status check that gets no answer, or
  // cannot get the lease, leaves the refusal unknown, so the student can resend the saved request;
  // any other answer is blocked. The check has a try at the lease even after the turn's waits have
  // run out, since a refusal can come late in a stream.
  const refusal = async (classRef: DocumentReference, userId: string, sessionId: string, budget: LeaseBudget,
                         e: SessionRefused): Promise<DeliveryFailure> => {
    let status: SessionStatus;
    try {
      status = await withClassLease(classRef, FL_REQUEST_TIMEOUT_MS, oneMoreTry(budget),
        () => client.sessionStatus(userId, sessionId));
    } catch (err) {
      status = "unanswered";
    }
    if (status === "closed") {
      await markClassSessionClosed(classRef, sessionId);
      return new DeliveryFailure("closed", "DEVELOPER_OPERATION_REFUSED", e.requestId);
    }
    return new DeliveryFailure(status === "unanswered" ? "unknown" : "blocked", "DEVELOPER_OPERATION_REFUSED",
      e.requestId);
  };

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
      () => withClassLease(classRef, FL_REQUEST_TIMEOUT_MS, budget, () => client.catalog(userId, sessionId)));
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
    const context = buildContext({
      catalog, activity, page, doc, lessonId, stagingMap, place, trigger,
      interactiveContext: parts.interactiveContext, feedbackContext: parts.feedbackContext,
      trace: { clientRequestId: randomUUID(), investigationId: state.investigationId, turn: state.turn + 1 },
      between: betweenTurnActivity(state.interval),
    });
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
    if (turn.unit.kind === "log") {
      return { reply: null, state: turn.state };
    }
    const state = stateOf(turn.state);
    const budget = newBudget();
    const userId = turn.learner.learnerId;

    const ref = reservationRef(db.doc(turn.conversation.parentPath));
    const sourceIds = turn.unit.docs.map(d => d.id);
    await discardUnsent(ref, sourceIds);
    let keepsKey = false;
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
          saved = await renewKey(ref);
        }
      } else {
        // A learner has one open ForeverLearning session per assignment, so a class doc that names
        // another session, or marks this one closed, means this conversation's session has closed.
        const classSession = classSessionOf(await classRef.get());
        if (state.sessionId && (classSession.sessionId !== state.sessionId || classSession.closed)) {
          throw new DeliveryFailure("closed", "SESSION_CLOSED");
        }
        const openSession = state.sessionId ?? await openClassSession(classRef, client, userId, budget);
        const body = await buildBody(turn, state, userId, openSession, classRef, budget);
        saved = await reserve(ref, sourceIds, () => ({ sessionId: openSession, key: randomUUID(), bodyJson: body }));
      }
      const { key, bodyJson } = saved;
      let answer;
      try {
        answer = await withClassLease(classRef, FL_CHAT_TIMEOUT_MS, budget, async () => {
          await turn.markPending(saved.requestId);
          return client.chat(userId, key, bodyJson, id => noteRequestId(ref, id));
        });
      } catch (e) {
        if (e instanceof SessionRefused) {
          throw await refusal(classRef, userId, saved.sessionId, budget, e);
        }
        if (e instanceof DeliveryFailure && !e.requestId && saved.requestId) {
          throw new DeliveryFailure(e.state, e.code, saved.requestId);
        }
        throw e;
      }
      return { reservation: saved, collected: answer };
    };
    let sendResult;
    try {
      sendResult = await send();
    } catch (e) {
      if (e instanceof ChatTurnError && e.code === "SESSION_BUSY") {
        throw await busy(ref, keepsKey);
      }
      throw e;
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
      await markClassSessionClosed(classRef, sessionId);
    }
    const resent = turn.session.resend;
    const lastId = turn.unit.docs[turn.unit.docs.length - 1].id;
    return {
      reply,
      state: { ...sent, sessionId, interval: acceptInterval(sent.interval, accepted) },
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
    const { sessionId, ...rest } = req.state;
    return {
      disposition: "accepted",
      state: rest,
      effects: { clearDelivery: true, serverDocs: { request: null }, newSessionNotice: true },
    };
  };

  return {
    maxTurnsPerDrain: 1,
    processTurn,
    recover,
  };
}
