import { createHash, randomUUID } from "crypto";
import { createdAtDate } from "../drain";
import { MAX_SNAPSHOT_STRING, SnapshotValue, flattenContext, textLength } from "../interactive-context";
import { MAX_CONTEXT_BYTES, contextBytes } from "./validate";

// The logs a ForeverLearning conversation forwards between its turns, kept as events of one capture
// epoch per activity session. Every turn sends the events ForeverLearning has not yet accepted.

export const ADAPTER_VERSION = "report-service-fl-1";
export const MAX_EVENTS = 12;
export const MAX_FOLDED = 200;
const MAX_EVENT_ID = 128;
const MAX_NAME = 80;
const MAX_RUN_ID = 128;

export interface Flags {
  collection_active: boolean;
  unknown_periods: boolean;
  dropped: number;
}
// The completeness of a turn with no observation: with collection_active and unknown_periods,
// ForeverLearning suppresses automatic help and leaves Help available.
export const NO_OBSERVATION: Flags = { collection_active: true, unknown_periods: true, dropped: 0 };

export interface BufferedEvent {
  event_id: string;
  observation_cursor: string;
  name: string;
  actor: "student" | "system";
  occurred_at: string;
  run_id: string | null;
  details: Record<string, SnapshotValue>;
  // a tutor suggestion's outcome record only
  initiated_by?: "tutor";
  directive_id?: string;
  command_id?: string;
  authorization_ref?: string;
  outcome?: "applied" | "rejected" | "failed" | "unknown";
}

// Which events fold first when the buffer is full: setting changes, then other logs, then a run's own event,
// and a tutor suggestion's outcome only when nothing else is left.
export type FoldKind = "setting" | "other" | "run" | "outcome";
export const SETTING_ACTIONS = ["WindUpdated", "ZoneUpdated", "ZonesCountChanged"];
export const RUN_ACTIONS = ["SimulationEnded"];
export const FEEDBACK_ACTIONS = ["HazbotFeedbackShown", "HazbotTourCompleted", "HazbotTourDismissed"];
// The Activity Player's record of how a tutor suggestion ended, for a setting and for an action.
export const OUTCOME_EVENTS = ["setting_change", "action_result"];
const OUTCOMES = ["applied", "rejected", "failed", "unknown"];
const MAX_OUTCOME_ID = 128;

// A log the interactive wrote for a change the tutor suggested: the student-control events Wildfire logs with
// assisted: true after an applied change, and its AssistedChange summary when the tutor asked.
export const tutorAssisted = (action: unknown, data: any): boolean =>
  data?.assisted === true || (action === "AssistedChange" && data?.source === "tutor");

export interface BufferEntry {
  event: BufferedEvent;
  fold: FoldKind;
}

export interface FoldedEvent {
  logId: string;
  run: boolean;
  revision: number;
}

export type ActivityBuffer = BufferFields & (NoFoldOverflow | FoldOverflow);

interface BufferFields {
  // the activity session the events were collected in
  sessionId?: string;
  // the activity record a buffer of no session was collected in, until its session takes it
  recordKey?: string;
  captureEpoch: string;
  // the last revision ForeverLearning accepted for this epoch
  acceptedRevision: number;
  // the revision the next event takes
  nextCursor: number;
  coalesced: number;
  // oldest first, at most MAX_EVENTS
  entries: BufferEntry[];
  // folds an accepted interval has not covered yet, at most MAX_FOLDED
  folded: FoldedEvent[];
}

interface NoFoldOverflow {
  foldOverflow?: undefined;
  foldOverflowTo?: undefined;
}

interface FoldOverflow {
  // folds past MAX_FOLDED, counted in coalesced but not named
  foldOverflow: number;
  // the highest revision among those folds
  foldOverflowTo: number;
}

export interface AcceptedActivity {
  capture_epoch: string;
  to_revision: string;
}

export const newBuffer = (sessionId?: string, recordKey?: string): ActivityBuffer => ({
  ...(sessionId ? { sessionId } : recordKey ? { recordKey } : {}),
  captureEpoch: randomUUID(), acceptedRevision: 0, nextCursor: 1, coalesced: 0, entries: [], folded: [],
});

// The conversation state's buffer; a saved `interval` with no `buffer` keeps its epoch and revision.
export function bufferOf(state: { buffer?: ActivityBuffer; interval?: unknown }): ActivityBuffer {
  if (state.buffer) {
    return state.buffer;
  }
  const interval = state.interval as { captureEpoch?: unknown; acceptedRevision?: unknown } | undefined;
  if (typeof interval?.captureEpoch === "string" && Number.isInteger(interval.acceptedRevision)) {
    const revision = interval.acceptedRevision as number;
    return { captureEpoch: interval.captureEpoch, acceptedRevision: revision, nextCursor: revision + 1, coalesced: 0, entries: [], folded: [] };
  }
  return newBuffer();
}

const sameActivity = (buffer: ActivityBuffer, recordKey: string) =>
  buffer.recordKey === undefined || buffer.recordKey === recordKey;

// The buffer when it belongs to sessionId, or to no session yet and no other activity record; else a new
// epoch for sessionId.
export function forSession(buffer: ActivityBuffer, sessionId: string, recordKey: string): ActivityBuffer {
  if (buffer.sessionId === sessionId) {
    return buffer;
  }
  if (buffer.sessionId === undefined && sameActivity(buffer, recordKey)) {
    const { recordKey: _held, ...rest } = buffer;
    return { ...rest, sessionId } as ActivityBuffer;
  }
  return newBuffer(sessionId);
}

// The buffer for logs of an activity with no session: the buffer when it belongs to no session and no other
// activity record, else a new one for recordKey.
export function forUnprepared(buffer: ActivityBuffer, recordKey: string): ActivityBuffer {
  if (buffer.sessionId === undefined && sameActivity(buffer, recordKey)) {
    return { ...buffer, recordKey };
  }
  return newBuffer(undefined, recordKey);
}

export const eventId = (docId: string) => docId.length <= MAX_EVENT_ID
  ? docId
  : `h-${createHash("sha256").update(docId).digest("hex").slice(0, 40)}`;

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value !== "";

function foldKindOf(data: Record<string, any>): FoldKind {
  if (OUTCOME_EVENTS.includes(data.action)) {
    return "outcome";
  }
  if (data.observation?.completedRun === true || RUN_ACTIONS.includes(data.action)) {
    return "run";
  }
  return SETTING_ACTIONS.includes(data.action) ? "setting" : "other";
}

const detailValue = (v: unknown) => v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))
  || (typeof v === "string" && v !== "" && textLength(v) <= MAX_SNAPSHOT_STRING);
const outcomeId = (v: unknown): v is string => typeof v === "string" && v !== "" && textLength(v) <= MAX_OUTCOME_ID;

// An outcome log's event fields from its data, or undefined when they do not make the contract's event.
function outcomeFields(action: string, data: any): Partial<BufferedEvent> | undefined {
  const keys = action === "setting_change" ? ["target_id", "requested", "from", "to"] : ["target_id", "requested"];
  const d = data?.details;
  if (!outcomeId(data?.directive_id) || !outcomeId(data?.command_id) || !outcomeId(data?.authorization_ref)
      || !OUTCOMES.includes(data?.outcome) || !d || typeof d !== "object" || Array.isArray(d)
      || Object.keys(d).length !== keys.length || !keys.every(k => k in d)
      || typeof d.target_id !== "string" || !keys.every(k => detailValue(d[k]))) {
    return undefined;
  }
  if (action === "setting_change" && (data.outcome === "rejected" || data.outcome === "failed") && d.to !== d.from) {
    return undefined;
  }
  return {
    initiated_by: "tutor", directive_id: data.directive_id, command_id: data.command_id,
    authorization_ref: data.authorization_ref, outcome: data.outcome,
    details: Object.fromEntries(keys.map(k => [k, d[k]])),
  };
}

function eventOfLog(id: string, data: Record<string, any>, cursor: number): BufferedEvent | undefined {
  const outcome = OUTCOME_EVENTS.includes(data.action) ? outcomeFields(data.action, data.data) : undefined;
  if (OUTCOME_EVENTS.includes(data.action) && !outcome) {
    console.warn(`[fl] outcome log ${id} left out: not the contract's ${data.action}`);
    return undefined;
  }
  const event: BufferedEvent = {
    event_id: eventId(id),
    observation_cursor: String(cursor),
    name: nonEmpty(data.action) ? Array.from(data.action).slice(0, MAX_NAME).join("") : "InteractiveLog",
    actor: FEEDBACK_ACTIONS.includes(data.action) || tutorAssisted(data.action, data.data) ? "system" : "student",
    occurred_at: createdAtDate(data.createdAt).toISOString(),
    run_id: nonEmpty(data.runId) && data.runId.length <= MAX_RUN_ID ? data.runId : null,
    details: flattenContext({ value: data.value, data: data.data }).snapshot,
  };
  return outcome ? { ...event, actor: "system", ...outcome } : event;
}

// The entry to fold next: the oldest setting change, else the oldest other log, else the oldest run's event,
// else the oldest.
export function foldOne(entries: { fold: FoldKind }[]): number {
  for (const kind of ["setting", "other", "run"] as FoldKind[]) {
    const i = entries.findIndex(e => e.fold === kind);
    if (i >= 0) {
      return i;
    }
  }
  return 0;
}

// Folds one entry into coalesced, naming it among the folds.
function foldEntry(buffer: ActivityBuffer): ActivityBuffer {
  if (buffer.entries.length === 0) {
    return buffer;
  }
  const i = foldOne(buffer.entries);
  const { event, fold } = buffer.entries[i];
  const entries = buffer.entries.filter((_, j) => j !== i);
  const record = { logId: event.event_id, run: fold === "run", revision: Number(event.observation_cursor) };
  const full = buffer.folded.length >= MAX_FOLDED;
  const overflow = full
    ? { foldOverflow: (buffer.foldOverflow ?? 0) + 1, foldOverflowTo: Math.max(buffer.foldOverflowTo ?? 0, record.revision) }
    : {};
  return {
    ...buffer,
    entries,
    coalesced: buffer.coalesced + 1,
    folded: full ? buffer.folded : [...buffer.folded, record],
    ...overflow,
  };
}

// One event per log doc, in order; past MAX_EVENTS, foldOne's choice is folded into coalesced.
export function addLogs(buffer: ActivityBuffer, docs: { id: string; data: Record<string, any> }[]): ActivityBuffer {
  let next = buffer;
  for (const doc of docs) {
    const event = eventOfLog(doc.id, doc.data, next.nextCursor);
    if (!event) {
      continue;
    }
    next = {
      ...next,
      nextCursor: next.nextCursor + 1,
      entries: [...next.entries, { event, fold: foldKindOf(doc.data) }],
    };
    while (next.entries.length > MAX_EVENTS) {
      next = foldEntry(next);
    }
  }
  return next;
}

// The buffer a sent body's interval belongs to: the conversation's own when the epochs match, else one
// rebuilt from the body, whose events the body already carries. With `carry`, events the conversation
// buffered for the same session since the body was built follow the body's interval, renumbered after
// it. An event turn's buffer in another epoch than its body's holds only the turn's own logs, which the
// body carries, so an event turn carries nothing.
export function sentBuffer(buffer: ActivityBuffer, sessionId: unknown, between: any, carry = true): ActivityBuffer {
  if (typeof between?.capture_epoch !== "string" || between.capture_epoch === buffer.captureEpoch
      || !/^\d+$/.test(between.from_revision) || !/^\d+$/.test(between.to_revision)) {
    return buffer;
  }
  const to = Number(between.to_revision);
  const rebuilt: BufferFields = {
    ...(typeof sessionId === "string" ? { sessionId } : {}),
    captureEpoch: between.capture_epoch, acceptedRevision: Number(between.from_revision),
    nextCursor: to + 1, coalesced: 0, entries: [], folded: [],
  };
  if (!carry || typeof sessionId !== "string" || buffer.sessionId !== sessionId) {
    return rebuilt;
  }
  const shift = to - buffer.acceptedRevision;
  const overflow: NoFoldOverflow | FoldOverflow = buffer.foldOverflow === undefined ? {}
    : { foldOverflow: buffer.foldOverflow, foldOverflowTo: buffer.foldOverflowTo + shift };
  return {
    ...rebuilt,
    nextCursor: buffer.nextCursor + shift,
    coalesced: buffer.coalesced,
    entries: buffer.entries.map(e => ({
      ...e, event: { ...e.event, observation_cursor: String(Number(e.event.observation_cursor) + shift) },
    })),
    folded: buffer.folded.map(f => ({ ...f, revision: f.revision + shift })),
    ...overflow,
  };
}

// The interval runs to the last revision taken, so an event folded away, even the newest, is inside it
// and counted in coalesced, and its acceptance covers every event the buffer holds.
export function betweenTurnActivity(buffer: ActivityBuffer, flags: Flags = NO_OBSERVATION) {
  const from = String(buffer.acceptedRevision);
  return {
    capture_epoch: buffer.captureEpoch,
    from_revision: from,
    to_revision: String(buffer.nextCursor - 1),
    events: buffer.entries.map(e => e.event),
    provenance: { producer: "concord.activity-player" as const, capture: "observed" as const, adapter_version: ADAPTER_VERSION },
    completeness: { ...flags, coalesced: buffer.coalesced },
  };
}

// The folds ForeverLearning did not get another way: each run's own event, each other log not accepted
// as an upload, and the folds past MAX_FOLDED.
function unreceived(buffer: ActivityBuffer, acceptedLogs: ReadonlySet<string>): number {
  return buffer.folded.filter(f => f.run || !acceptedLogs.has(f.logId)).length + (buffer.foldOverflow ?? 0);
}

// An event turn's interval: the buffer's events and the observation, which takes the next revision and
// ends the interval, with one more event folded when the buffer is full.
export function eventInterval(buffer: ActivityBuffer, flags: Flags, acceptedLogs: ReadonlySet<string>,
                              observation: (cursor: string) => BufferedEvent) {
  const room = buffer.entries.length >= MAX_EVENTS ? foldEntry(buffer) : buffer;
  const cursor = String(room.nextCursor);
  const between = betweenTurnActivity({ ...room, nextCursor: room.nextCursor + 1 },
    { ...flags, dropped: flags.dropped + unreceived(room, acceptedLogs) });
  return { ...between, events: [...between.events, observation(cursor)] };
}

// Drops the events and folds at or below an accepted to_revision of this epoch, so coalesced counts
// only the folds still unaccepted; the unnamed folds go only once the revision covers the newest of
// them. Any other answer changes nothing.
export function acceptInterval(buffer: ActivityBuffer, accepted: AcceptedActivity | null | undefined): ActivityBuffer {
  if (!accepted || accepted.capture_epoch !== buffer.captureEpoch || !/^\d+$/.test(accepted.to_revision)) {
    return buffer;
  }
  const revision = Number(accepted.to_revision);
  const folded = buffer.folded.filter(f => f.revision > revision);
  const { foldOverflow, foldOverflowTo, ...rest } = buffer;
  const overflow: NoFoldOverflow | FoldOverflow = foldOverflow !== undefined && revision < foldOverflowTo
    ? { foldOverflow, foldOverflowTo } : {};
  return {
    ...rest,
    coalesced: folded.length + (overflow.foldOverflow ?? 0),
    acceptedRevision: Math.max(buffer.acceptedRevision, revision),
    nextCursor: Math.max(buffer.nextCursor, revision + 1),
    entries: buffer.entries.filter(e => Number(e.event.observation_cursor) > revision),
    folded,
    ...overflow,
  };
}

// Folds events one at a time by foldOne until the context fits MAX_CONTEXT_BYTES or none is left; the
// buffer returned holds the events the context was built with.
export function fitToBytes<C extends object>(
  buffer: ActivityBuffer, build: (buffer: ActivityBuffer) => C,
): { context: C; buffer: ActivityBuffer } {
  let current = buffer;
  for (;;) {
    const context = build(current);
    if (contextBytes(context) <= MAX_CONTEXT_BYTES || current.entries.length === 0) {
      return { context, buffer: current };
    }
    current = foldEntry(current);
  }
}
