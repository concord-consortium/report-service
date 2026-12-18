// Later checks of an event turn whose outcome was left unsettled. ForeverLearning holds automatic help
// on the page visit until such a turn is accounted for, so it is checked again with /recover (or, when
// its request id was never known, the identical resend) until it settles; a committed one is reserved
// and reported stale, which releases the hold without showing the reply.
import * as admin from "firebase-admin";

import { ChatTurnError } from "../codes";
import { FlClient, FlRequestError, isOpportunity, isRefusal } from "./client";
import {
  FL_CHAT_TIMEOUT_MS, FL_EVENT_RECHECK_MAX_MS, FL_EVENT_RECHECK_MS, FL_REQUEST_TIMEOUT_MS,
} from "./constants";
import { DeliveryFailure, RequestInProgress, SessionRefused, unreadableReply } from "./errors";
import { withClassLease } from "./lease";
import { unmarkTutorRequest } from "./session";

type DocumentReference = admin.firestore.DocumentReference;
type DocumentSnapshot = admin.firestore.DocumentSnapshot;

export interface EventCheck {
  // null: the turn's id was never known, so a check is the identical resend
  requestId: string | null;
  // present exactly when requestId is null
  resend?: { key: string; bodyJson: string };
  sessionId: string;
  // the class doc's record and the Idempotency-Key the turn's tutor request is marked under; without
  // both, a suppressed answer unmarks nothing
  recordKey?: string;
  key?: string;
  // the conversation's path; atIdle runs the checks its conversation made
  conversation: string;
  // ms, the event turn's start, or its log's createdAt for a turn a dead drain lost
  turnAt: number;
  binding: { page_visit_id: string; interactive_id: string | null; basis: null };
  // checks made so far
  checks: number;
  dueAt: number;
  // a check answered committed; the reservation and stale are still to make
  committed?: boolean;
  // a drain running the check holds it until then
  claimedUntil?: number;
}

// suppressed: ForeverLearning answered the request with a suppressed opportunity, which is no tutor request.
// A stay naming a request id moves a resend-form check to /recover under that id.
export type CheckResult = { outcome: "done"; suppressed?: boolean } | { outcome: "stay"; requestId?: string }
  | { outcome: "release"; requestId: string };

const checksPath = (...segments: string[]) =>
  new admin.firestore.FieldPath("providerState", "foreverlearning", "eventChecks", ...segments);

export const eventChecksOf = (snap: DocumentSnapshot): Record<string, EventCheck> =>
  snap.get(checksPath()) ?? {};

// The wait after `made` checks, the last one repeated.
export const recheckWait = (made: number) => FL_EVENT_RECHECK_MS[Math.min(made, FL_EVENT_RECHECK_MS.length - 1)];

// The check for a saved request: page_visit_id from its activity_context, interactive_id only for an
// interactive-origin trigger.
export function checkFromRequest(bodyJson: string, requestId: string | null, sessionId: string, turnAt: number,
                                 key: string, conversation: string, recordKey?: string): EventCheck {
  const context = JSON.parse(bodyJson).context ?? {};
  const interactiveId = context.trigger?.origin === "interactive" ? context.interactive_context?.interactive_id : null;
  return {
    requestId,
    ...(requestId === null ? { resend: { key, bodyJson } } : {}),
    sessionId,
    ...(recordKey ? { recordKey } : {}),
    key,
    conversation,
    turnAt,
    binding: {
      page_visit_id: String(context.activity_context?.page_visit_id ?? ""),
      interactive_id: typeof interactiveId === "string" ? interactiveId : null,
      basis: null,
    },
    checks: 0,
    dueAt: turnAt + recheckWait(0),
  };
}

// Whether the stored check is still the one `c` names.
const same = (stored: EventCheck | undefined, c: EventCheck) => !!stored && (c.requestId !== null
  ? stored.requestId === c.requestId
  : stored.requestId === null && stored.resend?.key === c.resend?.key);

// The check in its /recover form under `requestId`.
const byId = <T extends EventCheck>(c: T, requestId: string): Omit<T, "resend"> => {
  const { resend, ...rest } = c;
  return { ...rest, requestId };
};

// Records the check for its session, replacing any earlier one there.
export async function recordCheck(classRef: DocumentReference, c: EventCheck): Promise<void> {
  await classRef.update(checksPath(c.sessionId), c);
}

// The session's check, claimed for this drain, or null when there is none, another drain holds it, or
// it is due after `dueBy`.
export async function claimCheck(classRef: DocumentReference, sessionId: string, now: number,
                                 dueBy = Infinity): Promise<EventCheck | null> {
  return classRef.firestore.runTransaction(async tx => {
    const c = eventChecksOf(await tx.get(classRef))[sessionId];
    if (!c || (c.claimedUntil ?? 0) > now || c.dueAt > dueBy) {
      return null;
    }
    const claimedUntil = now + 2 * (c.requestId === null ? FL_CHAT_TIMEOUT_MS : FL_REQUEST_TIMEOUT_MS)
      + 2 * FL_REQUEST_TIMEOUT_MS;
    tx.update(classRef, checksPath(sessionId, "claimedUntil"), claimedUntil);
    return { ...c, claimedUntil };
  });
}

export type Settlement = "done" | "stay" | "unclaim" | { stay: string } | { committed: string; dueNow?: boolean };

// Saves a check's result while the stored check is still `c`: done deletes it, stay moves it to its next
// wait (in its /recover form under the id a stay names), unclaim only lets it go, and committed keeps it,
// named by its request id, for the receipts.
export async function settleCheck(classRef: DocumentReference, c: EventCheck, result: Settlement,
                                  now = Date.now()): Promise<void> {
  await classRef.firestore.runTransaction(async tx => {
    const stored = eventChecksOf(await tx.get(classRef))[c.sessionId];
    if (!same(stored, c)) {
      return;
    }
    const { claimedUntil, ...unclaimed } = stored;
    const later = { checks: stored.checks + 1, dueAt: now + recheckWait(stored.checks + 1) };
    if (result === "done") {
      tx.update(classRef, checksPath(c.sessionId), admin.firestore.FieldValue.delete());
    } else if (result === "stay") {
      tx.update(classRef, checksPath(c.sessionId), { ...unclaimed, ...later });
    } else if (result === "unclaim") {
      tx.update(classRef, checksPath(c.sessionId), unclaimed);
    } else if ("stay" in result) {
      tx.update(classRef, checksPath(c.sessionId), { ...byId(unclaimed, result.stay), ...later });
    } else {
      tx.update(classRef, checksPath(c.sessionId), {
        ...byId(result.dueNow ? unclaimed : stored, result.committed), committed: true,
        ...(result.dueNow ? { dueAt: now } : {}),
      });
    }
  });
}

const logCheck = (c: EventCheck, requestId: string | null, answer: string) => {
  console.log(`[fl] event recovery ${c.conversation} session ${c.sessionId} request ${requestId ?? "(resend)"} `
    + `turn ${new Date(c.turnAt).toISOString()}: ${answer}`);
};

// A chat failure that leaves the request's outcome open: an unknown outcome, or a 408, 429 or 5xx.
export const outcomeOpen = (e: unknown) => e instanceof DeliveryFailure
  && (e.state === "unknown" || e.httpStatus === 408 || e.httpStatus === 429 || (e.httpStatus ?? 0) >= 500);

// Runs a call under a lease, handing it the timeout it has left.
export type Leased = <T>(call: (timeoutMs: number) => Promise<T>) => Promise<T>;

// The class lease for one call: the wait for it and the call share `timeoutMs`.
export const classLease = (classRef: DocumentReference, timeoutMs: number): Leased => call => {
  const end = Date.now() + timeoutMs;
  return withClassLease(classRef, "lease", timeoutMs, { deadline: end }, () => call(Math.max(1, end - Date.now())));
};

// A resend's receipt names its request: a committed one is released, one still open is checked again by
// its id, and any other ends the check.
const receiptOutcome = (status: string, requestId: string): CheckResult => {
  if (status === "suppressed") {
    return { outcome: "done", suppressed: true };
  }
  if (status === "committed") {
    return { outcome: "release", requestId };
  }
  if (status === "in_progress" || status === "recoverable" || status === "claimed") {
    return { outcome: "stay", requestId };
  }
  return { outcome: "done" };
};

// One check, its call made under `leased`.
export async function check(client: FlClient, learnerId: string, c: EventCheck, leased: Leased): Promise<CheckResult> {
  if (c.requestId !== null) {
    const requestId = c.requestId;
    try {
      const { status } = await leased(timeoutMs => client.recover(learnerId, c.sessionId, requestId, { timeoutMs }));
      logCheck(c, requestId, status);
      if (status === "committed") {
        return { outcome: "release", requestId };
      }
      if (status === "suppressed") {
        return { outcome: "done", suppressed: true };
      }
      return { outcome: status === "in_progress" ? "stay" : "done" };
    } catch (e) {
      const refused = isRefusal(e);
      logCheck(c, requestId, refused ? "refused" : "no answer");
      return { outcome: refused ? "done" : "stay" };
    }
  }
  const resend = c.resend as { key: string; bodyJson: string };
  try {
    const answer = await leased(timeoutMs => client.chat(learnerId, resend.key, resend.bodyJson, async () => undefined,
      { timeoutMs }));
    if (isOpportunity(answer)) {
      const receipt = answer.opportunity;
      logCheck(c, receipt.request_id, `receipt ${receipt.status}`);
      return receiptOutcome(receipt.status, receipt.request_id);
    }
    logCheck(c, answer.requestId, "stored reply");
    return (answer.packet as { disposition?: unknown })?.disposition === "no_reply"
      ? { outcome: "done" }
      : { outcome: "release", requestId: answer.requestId };
  } catch (e) {
    if (e instanceof RequestInProgress || (e instanceof ChatTurnError && e.code === "SESSION_BUSY")) {
      logCheck(c, null, "in progress");
      return { outcome: "stay" };
    }
    if (e instanceof DeliveryFailure && e.code === "IDEMPOTENCY_KEY_REUSED") {
      logCheck(c, e.requestId ?? null, "key reused");
      console.error(`[fl] event recovery ${c.conversation} session ${c.sessionId}: the resend's key was refused as reused`);
      return { outcome: "done" };
    }
    if (unreadableReply(e)) {
      logCheck(c, e.requestId, "unreadable reply");
      return { outcome: "release", requestId: e.requestId };
    }
    // An open outcome is checked again, by /recover once a stream that began named its request; any other
    // refusal ends the check.
    if (e instanceof DeliveryFailure && outcomeOpen(e) && e.requestId && !e.atDoor) {
      logCheck(c, e.requestId, "no answer");
      return { outcome: "stay", requestId: e.requestId };
    }
    const refused = e instanceof SessionRefused || (e instanceof DeliveryFailure && !outcomeOpen(e));
    logCheck(c, e instanceof DeliveryFailure ? e.requestId ?? null : null, refused ? "refused" : "no answer");
    return { outcome: refused ? "done" : "stay" };
  }
}

// The reservation of the committed turn's message, then its stale report, each once, inside `deadline`.
export async function release(client: FlClient, learnerId: string, c: EventCheck,
                              opts: { deadline: number }): Promise<"done" | "stay"> {
  const requestId = c.requestId as string;
  const report = async (status: "reserved" | "stale"): Promise<"ok" | "done" | "stay"> => {
    const timeoutMs = Math.min(FL_REQUEST_TIMEOUT_MS, opts.deadline - Date.now());
    if (timeoutMs <= 0) {
      return "stay";
    }
    try {
      await client.delivery(learnerId, c.sessionId,
        { request_id: requestId, component: "message", step_id: "", status, binding: c.binding }, { timeoutMs });
      return "ok";
    } catch (e) {
      if (!isRefusal(e) || (e as FlRequestError).flCode === "REQUEST_IN_PROGRESS") {
        return "stay";
      }
      if ((e as FlRequestError).status === 400) {
        console.error(`[fl] event recovery ${c.conversation} session ${c.sessionId}: ${status} refused as invalid`);
      }
      return "done";
    }
  };
  const reserved = await report("reserved");
  if (reserved !== "ok") {
    return reserved;
  }
  const stale = await report("stale");
  return stale === "stay" ? "stay" : "done";
}

// One check and, when it answers committed, the receipts, each saved as it ends. Each call is skipped
// when less than its timeout is left before `deadline`, unless `cut`, which cuts the check's timeout to
// what is left. Without `receipts` a committed check is saved due now, so a later idle drain makes them.
export async function runCheck(client: FlClient, classRef: DocumentReference, learnerId: string, claimed: EventCheck,
                               deadline: number, opts: { receipts: boolean; cut?: boolean } = { receipts: true },
                               ): Promise<"done" | "stay" | "committed" | "skipped"> {
  let c = claimed;
  if (Date.now() > c.turnAt + FL_EVENT_RECHECK_MAX_MS) {
    console.warn(`[fl] event recovery ${c.conversation} session ${c.sessionId} ended unsettled after 24 hours`);
    await settleCheck(classRef, c, "done");
    return "done";
  }
  if (!c.committed) {
    const full = c.requestId === null ? FL_CHAT_TIMEOUT_MS : FL_REQUEST_TIMEOUT_MS;
    const left = deadline - Date.now();
    if (opts.cut ? left <= 0 : left < full) {
      await settleCheck(classRef, c, "unclaim");
      return "skipped";
    }
    const timeoutMs = Math.min(full, left);
    const result = await check(client, learnerId, c, classLease(classRef, timeoutMs));
    if (result.outcome === "done" && result.suppressed && c.recordKey && c.key) {
      await unmarkTutorRequest(classRef, c.recordKey, c.sessionId, c.key);
    }
    if (result.outcome === "stay" && result.requestId) {
      await settleCheck(classRef, c, { stay: result.requestId });
      return "stay";
    }
    if (result.outcome !== "release") {
      await settleCheck(classRef, c, result.outcome);
      return result.outcome;
    }
    await settleCheck(classRef, c, { committed: result.requestId, dueNow: !opts.receipts });
    c = { ...byId(c, result.requestId), committed: true };
    if (!opts.receipts) {
      return "committed";
    }
  }
  if (deadline - Date.now() < FL_REQUEST_TIMEOUT_MS) {
    await settleCheck(classRef, c, "unclaim");
    return "skipped";
  }
  const outcome = await release(client, learnerId, c, { deadline });
  await settleCheck(classRef, c, outcome);
  return outcome;
}
