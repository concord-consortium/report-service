import * as admin from "firebase-admin";

import { AssistantEntry } from "./assistants";
import { Conversation } from "./conversation";
import { ChangeRequest, Highlight, Tour } from "./directives";
import { SessionDoc } from "./session";

type QueryDocumentSnapshot = admin.firestore.QueryDocumentSnapshot;

export interface ChatUnit {
  kind: "user" | "log" | "interactive" | "answer";
  docs: QueryDocumentSnapshot[];
}

// A doc kind that asks for a reply: its unit gets an assistant doc, and a retry resends it.
export const isAskedKind = (kind: unknown): kind is "user" | "interactive" => kind === "user" || kind === "interactive";

// A doc whose reply goes to its interactive's surface, not the chat.
export const repliesOnInteractive = (data: Record<string, any> | undefined) =>
  data?.kind === "interactive" && data?.replyTo === "interactive";

export interface EventObservation {
  current: boolean;
  completedRun: boolean;
  runActive: boolean;
  learnerRequestActive: boolean;
  typing: boolean;
  guidanceActive: boolean;
}

// An event turn: the unit's last log is the first completed log of its run.
export interface EventTrigger {
  opportunityId: string;          // eventId(`opportunity-${the log's doc id}`), stable across resends
  runId: string;
  observation: EventObservation;
  occurredAt: Date;               // the log doc's createdAt
}

// A turn no student waits for in the chat: an event turn, or one replying on its interactive's surface.
// A failure gets an error reply (none for an event turn), never a delivery, a notice, a skip or a retry.
export const isQuietTurn = (unit: ChatUnit, event: EventTrigger | null) =>
  event !== null || repliesOnInteractive(unit.docs[0].data());

export interface LearnerContext {
  learnerId: string;
  // the class doc's providerState[the turn's provider id] ?? {}
  state: Record<string, unknown>;
}

export interface ChatTurn {
  conversation: Conversation;
  unit: ChatUnit;
  activityId: string;
  // the unit's page, as a string key; per-page state keys on activityId and pageKey together
  pageKey: string;
  // null: the default provider, with no entry
  assistant: AssistantEntry | null;
  owner: Record<string, any>;
  // the parent doc as read at the start of the turn, read-only
  parent: Record<string, any>;
  // read at the start of the drain, with each earlier turn's commit applied
  session: Partial<SessionDoc>;
  // session.providerState[the turn's provider id] ?? {}, or {} when that state belongs to another entry
  // from the session's
  state: Record<string, unknown>;
  learner: LearnerContext | null;
  // set when the unit is an event turn
  event: EventTrigger | null;
  // when the drain running the turn started, as atIdle's startedAt
  drainStartedAt: number;
  // records the turn's request as dispatched (unknown, REQUEST_PENDING) until its outcome is known, with
  // the provider state a drain that dies keeps when given
  markPending(requestId?: string, state?: Record<string, unknown>): Promise<void>;
}

export interface Reply {
  userText: string | null;
  highlights?: Highlight[];
  // the client reserves the reply with the provider before showing it
  needsReservation?: boolean;
  // kept in the transcript, never shown as a new message
  historyOnly?: boolean;
  tours?: Tour[];
  changeRequests?: ChangeRequest[];
  errorCode?: string;
}

// A write under the class doc ("" for the class doc itself), committed with the unit: data to
// set (only mergeFields when given), or null to delete.
export interface ClassWrite {
  path: string;
  data: Record<string, unknown> | null;
  mergeFields?: Array<string | admin.firestore.FieldPath>;
}

export interface TurnResult {
  // null: no assistant doc
  reply: Reply | null;
  // replaces session.providerState[the turn's provider id]
  state: Record<string, unknown>;
  // replaces the class doc's providerState[the turn's provider id] when present; last writer wins across a class's offerings
  learnerState?: Record<string, unknown>;
  // written beside the session doc as server/reply-<assistant doc id>, in the reply's commit
  replyRecord?: Record<string, unknown>;
  // server-only docs under {parentPath}/server/ to set (a map) or delete (null), in the same commit
  serverDocs?: Record<string, Record<string, unknown> | null>;
  // writes under the learner's class doc, in the same commit
  classWrites?: ClassWrite[];
  // the delivery notice a recovered turn's reply resolves
  resolvesNotice?: { noticeId: string; resolution: "recovered" };
}

export interface RecoveryRequest {
  conversation: Conversation;
  control: QueryDocumentSnapshot;
  owner: Record<string, any>;
  parent: Record<string, any>;
  session: Partial<SessionDoc>;
  state: Record<string, unknown>;
  learner: LearnerContext | null;
}

export type RecoveryDisposition = "accepted" | "stale_or_invalid";

// What an accepted control changes besides provider state, written in the transaction that consumes
// the control, so a redelivered control changes nothing twice.
export interface RecoveryEffects {
  // delete the parent's delivery, so the drain's fence lets the queue run
  clearDelivery?: boolean;
  // move the cursor past this message, consuming the failed turn
  advancePastMessageId?: string;
  resolveNotice?: { noticeId: string; resolution: "continued" };
  // write a resolved new_session notice placed at the control's activity and page
  newSessionNotice?: boolean;
  // {parent}/server docs by id: data to set, or null to delete
  serverDocs?: Record<string, Record<string, unknown> | null>;
  // the message the drain resends through this provider, whatever its activity's entry is by then
  resendMessageId?: string;
  // the delivery notice that resend's reply resolves
  resendNoticeId?: string;
}

export interface RecoveryResult {
  disposition: RecoveryDisposition;
  state?: Record<string, unknown>;
  learnerState?: Record<string, unknown>;
  // applied only when the disposition is "accepted"
  effects?: RecoveryEffects;
}

export interface TutorProvider {
  // absent: no cap below the drain's own turn limit
  readonly maxTurnsPerDrain?: number;
  // absent: the provider is never given an event turn
  readonly eventTurns?: boolean;
  processTurn(turn: ChatTurn): Promise<TurnResult>;
  // called for an answer unit in place of processTurn; absent: the unit only advances the cursor
  onAnswers?(turn: ChatTurn): Promise<Pick<TurnResult, "state" | "serverDocs" | "classWrites">>;
  // called by the drain, under the lock
  recover(req: RecoveryRequest): Promise<RecoveryResult>;
  // called for each learner doc of a unit, in order, on a conversation routed to this provider or whose
  // session doc has an activityCurrent: before the unit's provider call, before an answer unit is stepped
  // over for a provider without onAnswers, and before any other unit is stepped over or failed for a page
  // its entry does not enable or a provider with no implementation. An unowned head, a unit naming no
  // place or no allowed activityUrl, and an answer unit with no provider get no call.
  switchActivity?(input: ActivityDoc): Promise<void>;
  // called while the drain holds its lock, before it releases it or hands off: after its last unit, before
  // writing a recorded delivery or the delivery fence's release (failing), and before a hand-off
  // (turnPending)
  atIdle?(input: IdleInput): Promise<void>;
  // called before the drain settles an event turn whose outcome was lost: a dead drain's, or one
  // answered but not saved
  lostEvent?(input: LostEvent): Promise<void>;
  // the class writes of a quiet unit whose turn was lost (a dead drain's, or one answered but not
  // saved), committed with its settle
  lostWrites?(input: LostUnit): Promise<ClassWrite[]>;
}

export interface LostUnit {
  conversation: Conversation;
  owner: Record<string, any>;
  assistant: AssistantEntry | null;
  activityId: string;
  // the unit's docs, oldest first
  docs: QueryDocumentSnapshot[];
}

export interface LostEvent {
  conversation: Conversation;
  owner: Record<string, any>;
  // the pending delivery's request id, when it has one
  requestId?: string;
  // the triggering log's time
  turnAt: number;
}

export interface ActivityDoc {
  conversation: Conversation;
  owner: Record<string, any>;
  doc: QueryDocumentSnapshot;
  learnerId: string;
  // false when the provider only tracks the conversation's activity: it records the move and prepares
  // nothing
  routed: boolean;
  // the doc's assistant entry, when routed
  assistant?: AssistantEntry | null;
  // when the drain started, as atIdle's startedAt
  drainStartedAt: number;
}

export interface IdleInput {
  conversation: Conversation;
  owner: Record<string, any>;
  // set on every hand-off of the rest of the queue to a wake, so the wake's drain does the idle work
  turnPending: boolean;
  // ms, when the drain started
  startedAt: number;
  // set before a recorded delivery's write or the fence's release: no event check runs, so the failure
  // is not held for one
  failing: boolean;
  // whether a doc a student waits on is queued, so idle work stops for the drain to take its turn; never
  // on a failure, whose queue is held
  studentWaiting: () => Promise<boolean>;
}

// Builds each provider on first use only: a function holds only the secrets it declares, so a
// provider is never constructed for a turn that does not need it.
export function createProviderRegistry(factories: Record<string, () => TutorProvider>) {
  const built = new Map<string, TutorProvider>();
  return {
    get(id: string): TutorProvider | null {
      if (!Object.prototype.hasOwnProperty.call(factories, id)) {
        return null;
      }
      let p = built.get(id);
      if (!p) {
        p = factories[id]();
        built.set(id, p);
      }
      return p;
    },
  };
}
export type ProviderRegistry = ReturnType<typeof createProviderRegistry>;

// The recovery hook for a provider that never writes delivery records: no control can match one.
export const noDeliveryRecovery = async (): Promise<RecoveryResult> => ({ disposition: "stale_or_invalid" });
