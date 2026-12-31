// Chat-tutor drain engine: the lock, the drain loop and the per-unit routing to a provider, separated
// from the trigger wiring in ../chat-tutor.ts. This module imports firebase-admin (+ the chat
// helpers), NOT firebase-functions, so the drain/lock/coalescing logic is unit-testable against the
// Firestore emulator with a fake provider (importing firebase-functions would pull in its identity
// module, which the jest resolver can't load). ../chat-tutor.ts registers the triggers, and
// ./handle-create.ts takes the lock and calls in here.
import * as admin from "firebase-admin";

import { AssistantEntry, AssistantIndex, resolveAssistant } from "./assistants";
import { ChatErrorCode, asProviderError, classWritesOf, errorCodeOf, turnStateOf } from "./codes";
import { Conversation, Place, inOffering, isLearnerConversation, pageIdValue, placeOf } from "./conversation";
import { DeliverySession, RecordedDelivery, deliveryFence, recordFailure, recordPending, unconfirmedPending } from "./delivery";
import { AUTHORING_HOSTS } from "./fetch-activity";
import { STALE_LOCK_MS } from "./fl/constants";
import { eventId } from "./fl/activity-buffer";
import { DeliveryFailure } from "./fl/errors";
import { reservationRef } from "./fl/reservation";
import { LearnerDoc, addLearnerStateWrite, ensureLearner, learnerRef } from "./learner";
import { pickOwnerFields, sameOwner } from "./owner";
import { PermanentUnitError } from "./permanent-error";
import {
  ChatTurn, ChatUnit, ClassWrite, EventTrigger, ProviderRegistry, RecoveryDisposition, TurnResult, TutorProvider,
  isAskedKind, isQuietTurn, repliesOnInteractive,
} from "./provider";
import { DEFAULT_PROVIDER_ID, FOREVERLEARNING_PROVIDER_ID } from "./provider-ids";
import { consumeControl, runRecovery } from "./recovery";
import {
  SessionDoc, addClassWrites, addServerDocWrites, addSessionWrite, providerEntryOf, providerStateFor, readSession, sessionRef,
} from "./session";

// One drain query page. NOTE: non-pending docs (assistant replies, receipts, consumed recovery controls;
// kind filtered out in JS) can carry a later timestamp than still-queued older messages, so during a deep
// backlog they ACCUMULATE ahead of the cursor (the cursor only ever points at a pending doc) and can fill
// the whole limit(DRAIN_BATCH) window: an empty `pending` in a full window is therefore NOT proof the
// queue is empty. The idle branch handles this with an explicit window-saturation guard (scan past a
// full block instead of going idle), so correctness does not rest on any DRAIN_BATCH vs MAX_DRAIN_TURNS
// relationship.
export const DRAIN_BATCH = 200;
// An invocation runs at most this many provider units, then hands the rest to a wake.
const MAX_DRAIN_TURNS = 100;
// Steps that call no provider (stepped-over docs, recovery controls, scans past non-pending docs) have
// their own budget; reaching it hands the rest to a wake rather than failing the conversation.
const MAX_DRAIN_SKIPS = 500;
// Caps logs coalesced into one billed turn, and runs of answer docs, so a client burst can't make one huge unit;
// the overflow drains next.
const MAX_COALESCED_LOGS = 20;

export const WAKE_COLLECTION = "chatWakes";

// The kinds of message doc the drain takes in order.
export const QUEUED_KINDS: readonly string[] = ["user", "log", "interactive", "answer", "recovery"];

type MsgSnap = admin.firestore.QueryDocumentSnapshot;
type ParentRef = admin.firestore.DocumentReference;
type MsgCol = admin.firestore.CollectionReference;

export interface DrainContext {
  conversation: Conversation;
  parentRef: ParentRef;
  messagesCol: MsgCol;
  providers: ProviderRegistry;
  loadAssistants: () => Promise<AssistantIndex>;
}

// Take the next processing unit off the ordered pending list: a lone user or interactive doc, or the
// leading run of coalesced logs or of answers. (Logs adjacent in the pending list are combined into one
// billed turn.) A run ends at the first doc of another kind or for which `sameUnit(first, doc)` is false,
// after a doc for which `endsAfter(doc)` is true, and at MAX_COALESCED_LOGS so a burst can't fan into one
// huge turn; the overflow drains next.
export function extractUnit(
  pending: MsgSnap[], sameUnit: (first: MsgSnap, next: MsgSnap) => boolean = () => true,
  endsAfter: (doc: MsgSnap) => boolean = () => false
): ChatUnit {
  const first = pending[0];
  const kind = first.get("kind");
  if (isAskedKind(kind)) {
    return { kind, docs: [first] };
  }
  const runKind = kind === "answer" ? "answer" : "log";
  const run: MsgSnap[] = [];
  for (const d of pending) {
    if (d.get("kind") !== runKind || (run.length > 0 && !sameUnit(first, d))) {
      break;
    }
    run.push(d);
    if (run.length >= MAX_COALESCED_LOGS || endsAfter(d)) {
      break;
    }
  }
  return { kind: runKind, docs: run };
}

// A unit someone or something started, which counts toward its provider's maxTurnsPerDrain whatever its
// outcome.
const countsTowardCap = (unit: ChatUnit, event: EventTrigger | null) => isAskedKind(unit.kind) || event !== null;

// A doc whose turn would be quiet (isQuietTurn). A log counts because only an event turn sends a request
// for one.
const isQuietDoc = (data: Record<string, any> | undefined) => repliesOnInteractive(data) || data?.kind === "log";

const nonEmptyString = (v: unknown): v is string => typeof v === "string" && v !== "";

// An interactive_id that can be an eventRuns key: Firestore refuses an empty field name and reserves
// names of the form __name__.
const eventRunKeyOk = (v: unknown): v is string => nonEmptyString(v) && !/^__.*__$/.test(v);

// The first completed log of a run on an interactive, which starts an event turn. A log whose
// interactive_id could not be an eventRuns key never starts one.
export function startsEvent(doc: MsgSnap, eventRuns: Record<string, string>): boolean {
  const interactiveId = doc.get("interactive_id");
  const runId = doc.get("runId");
  return doc.get("kind") === "log" && doc.get("observation")?.completedRun === true
    && nonEmptyString(runId) && eventRunKeyOk(interactiveId) && eventRuns[interactiveId] !== runId;
}

// A doc's createdAt as a Date: the rules allow a timestamp or a number of epoch milliseconds, and
// anything else is taken as now.
export function createdAtDate(value: unknown, now: () => Date = () => new Date()): Date {
  if (value instanceof admin.firestore.Timestamp) {
    return value.toDate();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value);
  }
  return now();
}

const eventOf = (doc: MsgSnap): EventTrigger => ({
  opportunityId: eventId(`opportunity-${doc.id}`),
  runId: doc.get("runId"),
  observation: doc.get("observation"),
  occurredAt: createdAtDate(doc.get("createdAt")),
});

// The eventRuns entry a log names, when it names a run on an interactive.
const eventRunOf = (data: Record<string, any>): Record<string, string> | null =>
  eventRunKeyOk(data.interactive_id) && nonEmptyString(data.runId) ? { [data.interactive_id]: data.runId } : null;

// The allowlisted authoring host a learner doc's activityUrl names, which routes the unit to its
// assistant entry; undefined when the URL does not parse or names another host.
function activityHost(url: unknown): string | undefined {
  if (typeof url !== "string") {
    return undefined;
  }
  try {
    const host = new URL(url).hostname;
    return AUTHORING_HOSTS.includes(host) ? host : undefined;
  } catch (e) {
    return undefined;
  }
}

// The Conversation's builder params, as a wake doc stores them (the Admin SDK rejects undefined).
// parentPath is left out: wakeConversation rebuilds it from the params.
function wakeFields(conversation: Conversation): Record<string, string> {
  return Object.fromEntries(Object.entries(conversation)
    .filter(([k, v]) => k !== "parentPath" && typeof v === "string")) as Record<string, string>;
}

const wakeDoc = (conversation: Conversation) => ({
  conversation: wakeFields(conversation),
  createdAt: admin.firestore.FieldValue.serverTimestamp(),
});

// Ends this invocation with work still queued: frees the lock (status stays "generating", so AP keeps
// showing the tutor at work) and asks chatTutorWake to drain the rest in a fresh invocation.
async function handOff(ctx: DrainContext): Promise<void> {
  const db = admin.firestore();
  const batch = db.batch();
  batch.set(ctx.parentRef, { lockedAt: admin.firestore.FieldValue.delete() }, { merge: true });
  batch.set(db.collection(WAKE_COLLECTION).doc(), wakeDoc(ctx.conversation));
  await batch.commit();
}

// Asks chatTutorWake to drain the conversation once its lock is free: the wake retries while it is held.
export async function requestWake(conversation: Conversation): Promise<void> {
  await admin.firestore().collection(WAKE_COLLECTION).add(wakeDoc(conversation));
}

// The entry a provider's last turn ran on, standing in for one the assistant config no longer routes
// the activity to. Its id is only for the provider to read; the session keeps entryId, null included.
function sentWith(entryId: string | null, providerId: string): AssistantEntry {
  return {
    id: entryId ?? "", enabled: true, provider: providerId, intro: null,
    view: "page", studentCanChooseView: false, forwardLogsWhileClosed: false,
  };
}

// The session doc's identity fields: who the conversation is and where it lives.
function sessionIdentity(conversation: Conversation) {
  if (isLearnerConversation(conversation)) {
    return { conversationType: conversation.type, uid: conversation.uid, offeringId: conversation.offeringId };
  }
  return {
    conversationType: conversation.type,
    activityId: conversation.activityId === undefined ? undefined : pageIdValue(conversation.activityId),
    pageId: conversation.pageId === undefined ? undefined : pageIdValue(conversation.pageId),
  };
}

export async function processAndDrain(ctx: DrainContext): Promise<void> {
  const { conversation, parentRef, messagesCol } = ctx;
  const startedAt = Date.now();
  const db = admin.firestore();
  const FieldPath = admin.firestore.FieldPath;
  const learnerPath = isLearnerConversation(conversation);

  // order on (createdAt, __name__) so the cursor is deterministic even when coalesced logs
  // share a serverTimestamp() millisecond; range-only (no kind filter) so it needs NO composite index —
  // `kind` is filtered in JS below. A brand-new message committing in the
  // SAME createdAt millisecond as the cursor doc but with a lexically-smaller random auto-id would sort
  // before the cursor and be skipped; astronomically unlikely for the pilot, a monotonic client sequence
  // would remove it (deferred).
  const afterCursorQuery = (cursor: MsgSnap | null) => {
    let q: admin.firestore.Query = messagesCol
      .orderBy("createdAt")
      .orderBy(FieldPath.documentId())
      .limit(DRAIN_BATCH);
    if (cursor) {
      q = q.startAfter(cursor);
    }
    return q;
  };
  // Recovery controls only, so a held queue's backlog of logs is never read while finding them.
  const controlsAfterQuery = (cursor: MsgSnap | null) => {
    let q: admin.firestore.Query = messagesCol
      .where("kind", "==", "recovery")
      .orderBy("createdAt")
      .orderBy(FieldPath.documentId())
      .limit(DRAIN_BATCH);
    if (cursor) {
      q = q.startAfter(cursor);
    }
    return q;
  };
  // A recovery control is pending until consumed, so one written while another invocation held the
  // lock is taken in order by the drain that holds it.
  const isPending = (d: MsgSnap) => {
    const k = d.get("kind");
    return QUEUED_KINDS.includes(k) && (k !== "recovery" || d.get("processedAt") === undefined);
  };

  // Load the persisted cursor so a cold start / re-trigger continues where the last invocation stopped.
  const p0 = (await parentRef.get()).data() ?? {};
  let lastSnap: MsgSnap | null = null;
  if (p0.lastProcessedMessageId) {
    const cursorSnap = await messagesCol.doc(p0.lastProcessedMessageId).get();
    if (cursorSnap.exists) {
      lastSnap = cursorSnap as MsgSnap;
    }
  }
  // The lock created the parent with the triggering doc's owner fields, so a conversation with client
  // docs always has an owner.
  const owner = pickOwnerFields(p0);
  const sessionDocRef = sessionRef(parentRef);
  let session: Partial<SessionDoc> = await readSession(sessionDocRef);
  let index: AssistantIndex | undefined;
  let learner: { ref: admin.firestore.DocumentReference; doc: LearnerDoc } | undefined;

  const owned = (d: MsgSnap) => sameOwner(owner, d.data()) && inOffering(conversation, d.data());
  const samePlace = (a: Place | null, b: Place | null) =>
    a !== null && b !== null && a.activityId === b.activityId && a.pageKey === b.pageKey;
  // On the learner path a unit routes by its first doc's host, so a doc naming another host (or none
  // allowed) starts its own unit and is routed or refused on its own.
  const sameUnit = (first: MsgSnap, next: MsgSnap) =>
    owned(next) && samePlace(placeOf(conversation, first.data()), placeOf(conversation, next.data()))
    && (!learnerPath || activityHost(next.get("activityUrl")) === activityHost(first.get("activityUrl")));

  // Moves the cursor past docs that get no turn (not the conversation's owner's, or on a page the
  // assistant leaves out), without touching skippedError.
  const stepOver = async (last: MsgSnap) => {
    lastSnap = last;
    await parentRef.set({
      lastProcessedCreatedAt: last.get("createdAt"),
      lastProcessedMessageId: last.id,
    }, { merge: true });
  };

  // Ends a quiet turn without holding the queue: an error reply (none for an event turn) and the cursor past it.
  const settleQuietly = async (doc: MsgSnap, code: string, saved?: DeliverySession, classWrites?: ClassWrite[]) => {
    const data = doc.data();
    const place = placeOf(conversation, data);
    const batch = db.batch();
    addClassWrites(batch, learnerRef(db, conversation, owner) ?? undefined, classWrites);
    if (data.kind === "log") {
      const run = eventRunOf(data);
      if (run) {
        batch.set(sessionDocRef, { eventRuns: run }, { merge: true });
        session = { ...session, eventRuns: { ...session.eventRuns, ...run } };
      }
    } else {
      batch.set(messagesCol.doc(), {
        kind: "assistant",
        userText: null,
        errorCode: code,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        activityId: place ? pageIdValue(place.activityId) : data.activityId ?? null,
        pageId: place ? pageIdValue(place.pageKey) : data.pageId ?? null,
        sourceMessageId: doc.id,
        ...owner,
      });
    }
    if (saved) {
      addSessionWrite(batch, sessionDocRef, saved.fields, saved.providerId, saved.state);
      session = {
        ...session, ...saved.fields,
        providerState: { ...session.providerState, [saved.providerId]: saved.state },
        providerEntries: { ...session.providerEntries, [saved.providerId]: saved.fields.assistantId },
      };
    }
    batch.delete(reservationRef(parentRef));
    batch.set(parentRef, {
      delivery: admin.firestore.FieldValue.delete(),
      lastProcessedCreatedAt: doc.get("createdAt"),
      lastProcessedMessageId: doc.id,
    }, { merge: true });
    await batch.commit();
    lastSnap = doc;
    console.error(`[chat] quiet failure ${code} on ${data.kind} ${doc.id}`);
  };

  // Whether a log at the head of the queue routes to an entry and provider that take event turns.
  const takesEvents = async (head: MsgSnap): Promise<boolean> => {
    const place = placeOf(conversation, head.data());
    const host = activityHost(head.get("activityUrl"));
    if (!learnerPath || head.get("kind") !== "log" || !place || !host) {
      return false;
    }
    index = index ?? await ctx.loadAssistants();
    const entry = resolveAssistant(index, host, place.activityId);
    return entry?.eventTurns === true && ctx.providers.get(entry.provider)?.eventTurns === true;
  };

  // Read once per drain, then kept in step with each commit.
  const loadLearner = async () => {
    if (learner) {
      return learner;
    }
    const ref = learnerRef(db, conversation, owner);
    if (!ref) {
      throw new PermanentUnitError("no learner class doc for this conversation's owner", "INTERNAL_ERROR");
    }
    const doc = await ensureLearner(ref, owner);
    if (!sameOwner(doc.owner ?? {}, owner)) {
      throw new PermanentUnitError("the learner class doc belongs to another owner", "INTERNAL_ERROR");
    }
    learner = { ref, doc };
    return learner;
  };

  // The provider tracking the conversation's activity: the routed one when it tracks activities, else
  // the one already tracking in this drain, else ForeverLearning while the conversation has a current
  // activity, so a move to another provider, or to a page no provider takes, still closes the last
  // ForeverLearning session.
  let tracker: TutorProvider | null = null;
  const switchActivity = async (routed: TutorProvider | null, docs: MsgSnap[], assistant?: AssistantEntry | null) => {
    const switcher = routed?.switchActivity ? routed
      : tracker ?? (session.activityCurrent !== undefined ? ctx.providers.get(FOREVERLEARNING_PROVIDER_ID) : null);
    if (!learnerPath || !switcher?.switchActivity) {
      return;
    }
    const { doc: learnerDoc } = await loadLearner();
    tracker = switcher;
    for (const doc of docs) {
      await asProviderError(() => switcher.switchActivity!({
        conversation, owner, doc, learnerId: learnerDoc.learnerId, routed: switcher === routed,
        assistant: switcher === routed ? assistant : undefined, drainStartedAt: startedAt,
      }));
    }
    // The switch writes the session doc, and the turn's state must start from what it wrote.
    session = await readSession(sessionDocRef);
  };

  // Whether a doc a student waits on (a user or interactive doc) is queued after the cursor.
  const studentWaiting = async () => {
    let q = messagesCol.where("kind", "in", ["user", "interactive"]).orderBy("createdAt").orderBy(FieldPath.documentId());
    if (lastSnap) {
      q = q.startAfter(lastSnap);
    }
    return !(await q.limit(1).get()).empty;
  };
  const nobodyWaiting = async () => false;

  // Work a provider tracking the conversation's activity does before the drain gives up its lock. On a
  // failure (`failing`), the queue is held, so no queued message cuts it short.
  const idleWork = async (turnPending: boolean, failing = false) => {
    const idleTracker = tracker
      ?? (learnerPath && session.activityCurrent !== undefined ? ctx.providers.get(FOREVERLEARNING_PROVIDER_ID) : null);
    if (idleTracker?.atIdle) {
      await idleTracker.atIdle({
        conversation, owner, turnPending, startedAt, failing, studentWaiting: failing ? nobodyWaiting : studentWaiting,
      }).catch(e => {
        console.warn(`[chat] idle work on ${parentRef.path} failed: ${e?.message ?? e}`);
      });
    }
  };

  // Records the unit's delivery failure, its idle work done while the lock is still held, and ends the drain.
  const failWith = async (unit: ChatUnit, failure: DeliveryFailure, providerId: string | undefined): Promise<never> => {
    await recordFailure(ctx, unit, failure, providerId, () => idleWork(false, true));
    throw new RecordedDelivery(failure);
  };

  // Lets the provider that sent an event turn whose outcome was lost check it later.
  const lostEvent = async (provider: TutorProvider | null, doc: MsgSnap, requestId?: string) => {
    if (!provider?.lostEvent) {
      return;
    }
    await provider.lostEvent({
      conversation, owner, requestId, turnAt: createdAtDate(doc.get("createdAt")).getTime(),
    }).catch(e => {
      console.warn(`[chat] lost event turn ${doc.id} on ${parentRef.path} was not recorded: ${e?.message ?? e}`);
    });
  };

  // The class writes of a unit whose turn was lost: the unit the caller names, or else the one a dead
  // drain left in flight, the run of pending docs ending at `doc` that the drain grouped with it.
  const lostWrites = async (doc: MsgSnap, lost?: { providerId: string; docs: MsgSnap[] }):
    Promise<ClassWrite[] | undefined> => {
    const place = placeOf(conversation, doc.data());
    const host = activityHost(doc.get("activityUrl"));
    if (!learnerPath || !place || !host) {
      return undefined;
    }
    try {
      index = index ?? await ctx.loadAssistants();
      const assistant = resolveAssistant(index, host, place.activityId);
      const recorded = session.deliveryProvider;
      const providerId = lost?.providerId
        ?? (recorded && recorded.deliveryId === p0.delivery?.id ? recorded.provider : assistant?.provider);
      const provider = providerId ? ctx.providers.get(providerId) : null;
      if (!provider?.lostWrites) {
        return undefined;
      }
      const docs: MsgSnap[] = lost?.docs ?? [];
      if (!lost) {
        const pending = (await afterCursorQuery(lastSnap).endAt(doc).get()).docs.filter(isPending);
        for (let i = pending.length - 1; i >= 0 && docs.length < MAX_COALESCED_LOGS; i--) {
          const d = pending[i];
          if (d.id !== doc.id && (d.get("kind") !== doc.get("kind") || doc.get("kind") !== "log" || !sameUnit(d, doc))) {
            break;
          }
          docs.unshift(d);
        }
      }
      return await provider.lostWrites({ conversation, owner, assistant, activityId: place.activityId, docs });
    } catch (e: any) {
      console.warn(`[chat] signals of lost turn ${doc.id} on ${parentRef.path} dropped: ${e?.message ?? e}`);
      return undefined;
    }
  };

  // A transient provider error propagates and leaves the control unconsumed, so the next trigger retries
  // it; a permanent one consumes it as stale_or_invalid.
  const recover = async (control: MsgSnap): Promise<RecoveryDisposition> => {
    let recoveryLearner: { ref: admin.firestore.DocumentReference; doc: LearnerDoc } | null = null;
    if (learnerPath) {
      try {
        recoveryLearner = await loadLearner();
      } catch (e) {
        if (!(e instanceof PermanentUnitError)) {
          throw e;
        }
      }
    }
    const parentNow = (await parentRef.get()).data() ?? {};
    let disposition: RecoveryDisposition;
    try {
      disposition = await runRecovery(ctx, control, parentNow, session, recoveryLearner);
    } catch (e) {
      if (!(e instanceof PermanentUnitError)) {
        throw e;
      }
      console.error(`[chat] recovery ${control.id} failed permanently: ${e.message}`);
      await consumeControl(control, "stale_or_invalid");
      disposition = "stale_or_invalid";
    }
    session = await readSession(sessionDocRef);
    learner = undefined;
    return disposition;
  };

  // Set once a turn succeeds, a quiet turn is settled or a provider accepts a recovery control. A drain
  // with none (a late trigger for a doc an earlier drain already handled, a rejected control, or only
  // stepped-over docs) leaves the parent's error in place.
  let worked = false;

  // A dead drain's in-flight quiet turn ends as any failed quiet turn does, before recovery controls run.
  let parentHeld: Record<string, any> = p0;
  if (p0.delivery?.code === "REQUEST_PENDING") {
    const message = await messagesCol.doc(p0.delivery.messageId).get();
    if (message.exists && isQuietDoc(message.data())) {
      if (message.get("kind") === "log") {
        const recorded = session.deliveryProvider;
        const provider = recorded && recorded.deliveryId === p0.delivery.id ? ctx.providers.get(recorded.provider) : null;
        await lostEvent(provider, message as MsgSnap, p0.delivery.requestId);
      }
      await settleQuietly(message as MsgSnap, (await unconfirmedPending(ctx, p0.delivery.requestId)).code, undefined,
        await lostWrites(message as MsgSnap));
      worked = true;
      parentHeld = (await parentRef.get()).data() ?? {};
    }
  }

  // While a recorded delivery failure holds the queue, its recovery controls are the only docs that
  // run: each is taken in order from behind the held turns, until one clears the delivery.
  let scan = lastSnap;
  let heldSteps = 0;
  while (parentHeld.delivery) {
    if (heldSteps++ >= MAX_DRAIN_SKIPS) {
      await idleWork(true);
      await handOff(ctx);
      return;
    }
    const window = await controlsAfterQuery(scan).get();
    const control = window.docs.find(d => d.get("processedAt") === undefined);
    if (control) {
      if (owned(control)) {
        if (await recover(control) === "accepted") {
          worked = true;
        }
      } else {
        await consumeControl(control, "stale_or_invalid");
      }
      parentHeld = (await parentRef.get()).data() ?? {};
      scan = control;
    } else if (window.docs.length === DRAIN_BATCH) {
      scan = window.docs[window.docs.length - 1];
    } else {
      break;
    }
  }
  // A control that consumed the failed turn moved the cursor past it.
  if (parentHeld.lastProcessedMessageId && parentHeld.lastProcessedMessageId !== lastSnap?.id) {
    const cursorSnap = await messagesCol.doc(parentHeld.lastProcessedMessageId).get();
    if (cursorSnap.exists) {
      lastSnap = cursorSnap as MsgSnap;
    }
  }
  // A recorded delivery failure holds every later message until it is resolved.
  if (await deliveryFence(ctx, parentHeld, session, () => idleWork(false, true)) === "held") {
    return;
  }

  // Set when a unit was stepped over as a poison pill, so the idle commit below can settle to `error`
  // instead of a healthy-looking `idle` after dropping a student's turn. CLEARED by any later unit that
  // succeeds: `status` describes the conversation NOW, and a skip followed by a good answer means the
  // tutor is working. Leaving it set showed the client's "tutor unavailable" banner directly above a
  // perfectly good reply.
  let skippedError: string | undefined;
  let skippedCode: ChatErrorCode | undefined;
  // Counted turns (countsTowardCap) each provider has run in this invocation.
  const turns = new Map<string, number>();
  const countTurn = (providerId: string) => {
    turns.set(providerId, (turns.get(providerId) ?? 0) + 1);
  };
  let steps = 0;
  let providerTurns = 0;

  for (;;) {
    // A long drain hands the rest to a fresh invocation; the persisted cursor keeps the order.
    if (providerTurns >= MAX_DRAIN_TURNS) {
      await idleWork(true);
      await handOff(ctx);
      return;
    }
    if (steps - providerTurns >= MAX_DRAIN_SKIPS) {
      await idleWork(true);
      await handOff(ctx);
      return;
    }
    steps++;
    const batch = await afterCursorQuery(lastSnap).get();
    const pending = batch.docs.filter(isPending);

    if (pending.length === 0) {
      // Window saturated with non-pending (assistant) docs? A FULL window with no pending doc is not proof
      // the queue is empty — a genuinely-pending message could sit at position DRAIN_BATCH+1 behind the
      // accumulated assistant docs. So don't idle: advance the IN-MEMORY scan cursor past this block (do
      // NOT persist it — an assistant-doc cursor would skip older-timestamped pending messages) and keep
      // scanning until a partial window proves the tail is reached.
      if (batch.docs.length === DRAIN_BATCH) {
        lastSnap = batch.docs[batch.docs.length - 1];
        continue;
      }
      // atomic idle: re-read the after-cursor query INSIDE the transaction; commit idle only if it
      // is still empty (and not saturated). A message committed into the range forces the idle-commit to
      // serialize/retry, so a message that arrives while its own trigger backs off on "generating" is never
      // orphaned. The txn is self-contained (read + conditional write, then commit) — never held open
      // across an external write.
      await idleWork(false);
      const wentIdle = await db.runTransaction(async (tx) => {
        const check = await tx.get(afterCursorQuery(lastSnap));
        if (check.docs.length === DRAIN_BATCH) {
          return false; // saturated race → keep draining, don't idle
        }
        const stillPending = check.docs.filter(isPending);
        if (stillPending.length > 0) {
          return false;
        }
        const keepError = !worked && !skippedError && (await tx.get(parentRef)).get("error") !== undefined;
        // A drain whose LAST outcome was a skip must NOT settle to a healthy-looking `idle`: the student
        // asked something and will never get an answer to it, and `error` is what the client surfaces as
        // "tutor unavailable". If a later unit succeeded, skippedError was cleared above and we settle to
        // `idle`, because the tutor is working now. The lock is released either way, and acquireLock
        // proceeds on anything != "generating", so the next message drains normally. Settling to idle
        // clears any earlier error and errorCode, so a recovered conversation does not keep carrying a
        // long-fixed failure; a drain that took no work keeps them (see `worked`).
        tx.set(parentRef, skippedError
          ? { status: "error", error: skippedError, errorCode: skippedCode,
              lockedAt: admin.firestore.FieldValue.delete() }
          : keepError
          ? { status: "error", lockedAt: admin.firestore.FieldValue.delete() }
          : { status: "idle", error: admin.firestore.FieldValue.delete(),
              errorCode: admin.firestore.FieldValue.delete(), lockedAt: admin.firestore.FieldValue.delete() },
        { merge: true });
        return true;
      });
      if (wentIdle) {
        return;
      }
      continue; // a message landed during the check → keep draining
    }

    const head = pending[0];
    // Once consumed, a control is no longer pending, so a later drain scans past it.
    if (head.get("kind") === "recovery") {
      if (owned(head)) {
        if (await recover(head) === "accepted") {
          worked = true;
        }
      } else {
        await consumeControl(head, "stale_or_invalid");
      }
      lastSnap = head;
      continue;
    }
    if (!owned(head)) {
      console.error(`[chat] skipping doc ${head.id} not owned by the conversation`);
      await stepOver(head);
      continue;
    }

    // A log run is cut after the first completed log of a run only where its entry and provider take
    // event turns. A run never crosses an activity or page, so its head routes it.
    const eventRuns = session.eventRuns ?? {};
    const eventsOn = await takesEvents(head);
    const unit = extractUnit(pending, sameUnit, eventsOn ? d => startsEvent(d, eventRuns) : undefined);
    const last = unit.docs[unit.docs.length - 1];
    const event = eventsOn && unit.kind === "log" && startsEvent(last, eventRuns) ? eventOf(last) : null;
    const eventRun = event && eventRunOf(last.data());
    const quiet = isQuietTurn(unit, event);
    // Log and answer units reach no provider call when they cannot be routed, so they are stepped over.
    const runUnit = unit.kind === "log" || unit.kind === "answer";

    let committed;
    let deliverySession: DeliverySession | undefined;
    let calledProviderId: string | undefined;
    let pendingRecorded: { requestId?: string } | undefined;
    let handingOff = false;
    try {
      const place = placeOf(conversation, unit.docs[0].data());
      if (!place) {
        throw new PermanentUnitError(`doc ${unit.docs[0].id} names no activity and page`, "PAGE_NOT_FOUND");
      }

      let assistant: AssistantEntry | null = null;
      if (learnerPath) {
        const host = activityHost(unit.docs[0].get("activityUrl"));
        if (!host) {
          if (runUnit) {
            await stepOver(last);
            continue;
          }
          throw new PermanentUnitError(`doc ${unit.docs[0].id} names no allowed activityUrl`, "ACTIVITY_FETCH_FAILED");
        }
        index = index ?? await ctx.loadAssistants();
        assistant = resolveAssistant(index, host, place.activityId);
      }
      // A retried message goes back through the provider that sent it, whatever its entry is now.
      const resendTo = isAskedKind(unit.kind) && session.resend?.messageId === last.id ? session.resend.provider : undefined;
      let entryId = assistant?.id ?? null;
      if (resendTo && (assistant?.provider ?? DEFAULT_PROVIDER_ID) !== resendTo) {
        entryId = providerEntryOf(session, resendTo) ?? null;
        assistant = sentWith(entryId, resendTo);
      }
      if (!resendTo && unit.kind !== "answer" && assistant?.pageIds && !assistant.pageIds.map(String).includes(place.pageKey)) {
        await switchActivity(null, unit.docs);
        if (unit.kind === "log") {
          await stepOver(last);
          continue;
        }
        throw new PermanentUnitError(`page ${place.pageKey} is not enabled for assistant ${assistant.id}`,
          "PAGE_NOT_ENABLED");
      }

      const providerId = assistant?.provider ?? DEFAULT_PROVIDER_ID;
      const provider = ctx.providers.get(providerId);
      if (!provider) {
        if (unit.kind !== "answer") {
          await switchActivity(null, unit.docs);
        }
        if (runUnit) {
          await stepOver(last);
          continue;
        }
        throw new PermanentUnitError(`no provider implementation for ${providerId}`, "PROVIDER_UNAVAILABLE");
      }
      if (unit.kind === "answer" && !provider.onAnswers) {
        await switchActivity(provider, unit.docs, assistant);
        await stepOver(last);
        continue;
      }
      const cap = provider.maxTurnsPerDrain;
      if (countsTowardCap(unit, event) && cap !== undefined && (turns.get(providerId) ?? 0) >= cap) {
        handingOff = true;
        await idleWork(true);
        await handOff(ctx);
        return;
      }

      const learnerNow = learnerPath ? await loadLearner() : null;
      await switchActivity(provider, unit.docs, assistant);
      const parentNow = (await parentRef.get()).data() ?? {};
      calledProviderId = providerId;
      providerTurns++;
      // A provider's state continues while its entry does; the stored transcript always continues.
      const turnState = providerStateFor(session, providerId, entryId);
      const turnSession: DeliverySession = {
        fields: { ...sessionIdentity(conversation), owner, assistantId: entryId, provider: providerId },
        providerId,
        state: turnState,
      };
      deliverySession = turnSession;
      const turn: ChatTurn = {
        conversation,
        unit,
        activityId: place.activityId,
        pageKey: place.pageKey,
        assistant,
        owner,
        parent: parentNow,
        session,
        state: turnState,
        event,
        drainStartedAt: startedAt,
        learner: learnerNow && {
          learnerId: learnerNow.doc.learnerId,
          state: learnerNow.doc.providerState?.[providerId] ?? {},
        },
        markPending: async (requestId?: string, state?: Record<string, unknown>) => {
          await recordPending(ctx, unit, state ? { ...turnSession, state } : turnSession, requestId);
          pendingRecorded = { requestId };
        },
      };
      const result: TurnResult = unit.kind === "answer" && provider.onAnswers
        ? { reply: null, ...await asProviderError(() => provider.onAnswers!(turn)) }
        : await asProviderError(() => provider.processTurn(turn));
      committed = { place, assistant, providerId, result, learnerNow, deliverySession: turnSession };
    } catch (e) {
      // The head unit was never sent, so a failed hand-off is the drain's failure, not the unit's.
      if (handingOff) {
        throw e;
      }
      // A quiet turn's failure, whatever its kind, settles without holding the queue and the drain goes on.
      if (quiet) {
        const turnState = turnStateOf(e);
        await settleQuietly(last, e instanceof DeliveryFailure ? e.code : errorCodeOf(e),
          turnState && deliverySession ? { ...deliverySession, state: turnState } : undefined, classWritesOf(e));
        if (calledProviderId) {
          countTurn(calledProviderId);
        }
        worked = true;
        continue;
      }
      // A failed delivery is recorded for the student to recover, never stepped over or retried here.
      if (e instanceof DeliveryFailure) {
        await failWith(unit, e, calledProviderId);
      }
      if (pendingRecorded) {
        console.error(`[chat] ${parentRef.path}: turn ${last.id} failed after it was sent`, e);
        await failWith(unit, await unconfirmedPending(ctx, pendingRecorded.requestId), calledProviderId);
      }
      // Transient failures must keep the OLD behaviour: propagate, leave the cursor put, and let the
      // next trigger retry. Skipping one would silently swallow the student's message.
      if (!(e instanceof PermanentUnitError)) {
        throw e;
      }
      if (countsTowardCap(unit, event) && calledProviderId) {
        countTurn(calledProviderId);
      }
      // Poison pill: this unit fails identically forever, and the cursor only advances on success, so
      // leaving it at the head wedges the whole conversation (every later message blocked behind it).
      // Step over it, remember the error, and keep draining so queued messages still get answered.
      const message = e.message;
      console.error(`[chat] skipping permanently-failed unit ${last.id}: ${message}`);
      skippedError = message;
      skippedCode = errorCodeOf(e);
      lastSnap = last;
      // Persist the reason, its code and the cursor advance, but deliberately NOT `status`. We still hold
      // the lock and are about to keep draining, and acquireLock only backs off while
      // status === "generating": flipping it to "error" here would let a concurrent trigger win the lock
      // and run a SECOND drain on this conversation. The final status is decided once, at the idle commit.
      await parentRef.set({
        error: message,
        errorCode: skippedCode,
        lastProcessedCreatedAt: last.get("createdAt"),
        lastProcessedMessageId: last.id,
      }, { merge: true });
      continue;
    }
    const {
      place: turnPlace, assistant: turnAssistant, providerId: turnProviderId, result: turnResult,
      learnerNow: turnLearner, deliverySession: { fields: sessionFields },
    } = committed;

    lastSnap = last;
    // commit the assistant doc, the provider's state and the cursor advance in ONE batch: either all
    // land or none, so a crash between the reply and the cursor can't duplicate the assistant doc (a
    // pre-commit crash re-processes the unit but wrote nothing: only a possible provider re-bill
    // remains, the documented replay risk).
    try {
      const writeBatch = db.batch();
      const serverCol = parentRef.collection("server");
      if ((isAskedKind(unit.kind) || event) && turnResult.reply) {
        const replyRef = messagesCol.doc();
        const reply: Record<string, any> = {
          kind: "assistant",
          userText: turnResult.reply.userText,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          activityId: pageIdValue(turnPlace.activityId),
          pageId: pageIdValue(turnPlace.pageKey),
          sourceMessageId: last.id,
          ...owner,
        };
        if (turnResult.reply.highlights && turnResult.reply.highlights.length > 0) {
          reply.highlights = turnResult.reply.highlights;
        }
        if (turnResult.reply.needsReservation) {
          reply.needsReservation = true;
        }
        if (turnResult.reply.historyOnly) {
          reply.historyOnly = true;
        }
        if (turnResult.reply.tours && turnResult.reply.tours.length > 0) {
          reply.tours = turnResult.reply.tours;
        }
        if (turnResult.reply.changeRequests && turnResult.reply.changeRequests.length > 0) {
          reply.changeRequests = turnResult.reply.changeRequests;
        }
        if (turnResult.reply.errorCode) {
          reply.errorCode = turnResult.reply.errorCode;
        }
        writeBatch.set(replyRef, reply);
        if (turnResult.replyRecord) {
          writeBatch.set(serverCol.doc(`reply-${replyRef.id}`), turnResult.replyRecord);
        }
      }
      addServerDocWrites(writeBatch, parentRef, turnResult.serverDocs);
      addClassWrites(writeBatch, turnLearner?.ref, turnResult.classWrites);
      if (turnResult.resolvesNotice) {
        const noticeRef = messagesCol.doc(turnResult.resolvesNotice.noticeId);
        if ((await noticeRef.get()).exists) {
          writeBatch.update(noticeRef, { resolved: true, resolution: turnResult.resolvesNotice.resolution });
        }
      }
      addSessionWrite(writeBatch, sessionDocRef, sessionFields, turnProviderId, turnResult.state);
      if (eventRun) {
        writeBatch.set(sessionDocRef, { eventRuns: eventRun }, { merge: true });
      }
      if (session.resend) {
        writeBatch.set(sessionDocRef, { resend: admin.firestore.FieldValue.delete() }, { mergeFields: ["resend"] });
      }
      if (turnLearner && turnResult.learnerState) {
        addLearnerStateWrite(writeBatch, turnLearner.ref, turnProviderId, turnResult.learnerState);
      }
      writeBatch.set(parentRef, {
        lastProcessedCreatedAt: last.get("createdAt"),
        lastProcessedMessageId: last.id,
        delivery: admin.firestore.FieldValue.delete(),
        // an old per-page parent's OpenAI state, which the session write in this batch holds
        conversationId: admin.firestore.FieldValue.delete(),
        promptInstalled: admin.firestore.FieldValue.delete(),
      }, { merge: true });
      await writeBatch.commit();
    } catch (e) {
      if (!pendingRecorded && !quiet) {
        throw e;
      }
      // A pending turn's request may have reached the provider, so a commit that did not land is an
      // unconfirmed delivery; one that landed despite the error stands. A quiet turn is never retried.
      const landed = (await parentRef.get()).data() ?? {};
      if (landed.lastProcessedMessageId !== last.id || landed.delivery) {
        console.error(`[chat] ${parentRef.path}: turn ${last.id} was answered but not saved`, e);
        if (!pendingRecorded) {
          await settleQuietly(last, errorCodeOf(e), undefined,
            await lostWrites(last, { providerId: turnProviderId, docs: unit.docs }));
          countTurn(turnProviderId);
          worked = true;
          continue;
        }
        const lost = pendingRecorded as { requestId?: string };
        const failure = await unconfirmedPending(ctx, lost.requestId);
        if (event) {
          await lostEvent(ctx.providers.get(turnProviderId), last, lost.requestId);
        }
        if (quiet) {
          await settleQuietly(last, failure.code, undefined,
            await lostWrites(last, { providerId: turnProviderId, docs: unit.docs }));
          countTurn(turnProviderId);
          worked = true;
          continue;
        }
        await failWith(unit, failure, calledProviderId);
      }
    }

    session = {
      ...session, ...sessionFields,
      providerState: { ...session.providerState, [turnProviderId]: turnResult.state },
      providerEntries: { ...session.providerEntries, [turnProviderId]: sessionFields.assistantId },
      resend: undefined,
      ...(eventRun ? { eventRuns: { ...session.eventRuns, ...eventRun } } : {}),
    };
    if (turnLearner && turnResult.learnerState) {
      turnLearner.doc = {
        ...turnLearner.doc,
        providerState: { ...turnLearner.doc.providerState, [turnProviderId]: turnResult.learnerState },
      };
    }
    if (countsTowardCap(unit, event) && calledProviderId) {
      countTurn(calledProviderId);
    }
    // A successful turn supersedes an earlier skip: the conversation is demonstrably working again.
    worked = true;
    skippedError = undefined;
    skippedCode = undefined;
  }
}

// acquire the per-conversation lock: compare-and-set idle→generating in a transaction, reclaiming
// a stale lock (owner crashed mid-drain). Returns true if this invocation won the lock. Exported so the
// single-in-flight + stale-reclaim behavior is testable against the emulator.
export async function acquireLock(
  parentRef: ParentRef, ownerFields: Record<string, any>, accept: (parent: any) => boolean = () => true
): Promise<boolean> {
  const db = admin.firestore();
  return db.runTransaction(async (tx) => {
    const p = await tx.get(parentRef);
    // An existing parent the caller's accept check rejects is never locked or written.
    if (p.exists && !accept(p.data())) {
      return false;
    }
    const status = p.data()?.status ?? "idle";
    const lockedAt = p.data()?.lockedAt;
    // No lockedAt with status "generating" is a conversation handed to a wake: free to take.
    const stale = !lockedAt || Date.now() - (lockedAt.toMillis?.() ?? 0) > STALE_LOCK_MS;
    if (status === "generating" && !stale) return false; // genuinely busy → back off; the busy run drains
    // status/lockedAt are FUNCTION-OWNED (Admin write, bypasses rules). If the parent doesn't
    // exist yet, also stamp owner fields so the client can READ it (status indicator / reload).
    const ownerInit = p.exists ? {} : ownerFields;
    tx.set(parentRef, {
      status: "generating",
      lockedAt: admin.firestore.FieldValue.serverTimestamp(),
      ...ownerInit,
    }, { merge: true });
    return true;
  });
}
