import { TurnFailure } from "../permanent-error";

export type DeliveryState = "retryable" | "unknown" | "blocked" | "failed" | "closed";

// A turn whose outcome the conversation records as a delivery. For a turn the student is waiting on,
// the drain writes it on the parent with a notice and stops draining; a quiet turn's failure is settled
// and the drain steps over it.
export class DeliveryFailure extends TurnFailure {
  // set on a request refused with an HTTP status before any stream began
  atDoor?: boolean;
  // set on a chat that got no HTTP answer at all
  noAnswer?: boolean;
  // the HTTP status of a request refused before any stream began
  httpStatus?: number;
  constructor(public readonly state: DeliveryState, public readonly code: string,
              public readonly requestId?: string) {
    super(`ForeverLearning delivery ${state} (${code})`);
    this.name = "DeliveryFailure";
    Object.setPrototypeOf(this, DeliveryFailure.prototype);
  }
}

// A reply ForeverLearning committed under its request id that could not be read: a display part that
// does not parse, or a packet that fails ap.response.v1.
export const unreadableReply = (e: unknown): e is DeliveryFailure & { requestId: string } =>
  e instanceof DeliveryFailure && e.code === "RESPONSE_INVALID" && !!e.requestId;

// A chat answered 409 because another request in its session is unsettled: the same body under the
// same key may be sent again once.
export class RequestInProgress extends Error {
  constructor(public readonly code: string, public readonly requestId?: string) {
    super(`ForeverLearning chat in progress (${code})`);
    this.name = "RequestInProgress";
    Object.setPrototypeOf(this, RequestInProgress.prototype);
  }
}

export const IN_PROGRESS_CODES = new Set(["DEVELOPER_REQUEST_IN_PROGRESS", "REQUEST_IN_PROGRESS"]);

// DEVELOPER_OPERATION_REFUSED, as a 403 or an `error` event: closed or blocked by the status check's
// answer, unknown when it gets none. ForeverLearning answers a closed session and an unknown session
// id with the same 403, so only the status check tells them apart.
export class SessionRefused extends Error {
  // set on a request refused with an HTTP status before any stream began
  atDoor?: boolean;
  constructor(public readonly requestId?: string) {
    super("ForeverLearning refused the session (DEVELOPER_OPERATION_REFUSED)");
    this.name = "SessionRefused";
    Object.setPrototypeOf(this, SessionRefused.prototype);
  }
}

// Resending the same body is refused again, so these are failed, never retried: the student
// continues past the message instead.
const FAILED = new Set(["DEVELOPER_POLICY_BLOCKED", "DEVELOPER_INVALID_REQUEST"]);
// Nothing was accepted, so the saved message can be sent again once the cause clears on
// ForeverLearning's side: a workspace not ready, or a misuse pause on the student.
const RETRYABLE = new Set([
  "DEVELOPER_WORKLOAD_REVIEW_REQUIRED", "REQUEST_FAILED", "DEVELOPER_WORKSPACE_NOT_READY",
  "DEVELOPER_MISUSE_COOLDOWN", "DEVELOPER_MISUSE_REVIEW_REQUIRED",
]);
const UNKNOWN = new Set(["REQUEST_IN_PROGRESS", "DEVELOPER_UNAVAILABLE"]);
const BLOCKED = new Set(["IDEMPOTENCY_KEY_REUSED"]);

// A refusal answered with an error body before any stream began: mapped by ForeverLearning's code;
// the HTTP status decides a 402 (a used-up balance or key budget, which accepted nothing) and a code
// that is missing or outside the table.
export function refusalFailure(status: number, code: string | undefined, requestId?: string): DeliveryFailure | SessionRefused {
  if (code === "DEVELOPER_OPERATION_REFUSED") {
    const refused = new SessionRefused(requestId);
    refused.atDoor = true;
    return refused;
  }
  const failure = doorFailure(status, code, requestId);
  failure.atDoor = true;
  failure.httpStatus = status;
  return failure;
}

function doorFailure(status: number, code: string | undefined, requestId?: string): DeliveryFailure {
  if (code && FAILED.has(code)) {
    return new DeliveryFailure("failed", code, requestId);
  }
  if (status === 402) {
    return new DeliveryFailure("retryable", code ?? "HTTP_402", requestId);
  }
  if (code && BLOCKED.has(code)) {
    return new DeliveryFailure("blocked", code, requestId);
  }
  if (code && UNKNOWN.has(code)) {
    return new DeliveryFailure("unknown", code, requestId);
  }
  if (code && (RETRYABLE.has(code) || status < 500)) {
    return new DeliveryFailure("retryable", code, requestId);
  }
  return new DeliveryFailure("unknown", code ?? `HTTP_${status}`, requestId);
}

export const unconfirmed = (requestId?: string) => new DeliveryFailure("unknown", "DELIVERY_UNCONFIRMED", requestId);

// An `error` event after the stream began, mapped by its code as a refusal is; a code outside the
// table leaves the outcome unconfirmed.
export function streamFailure(code: unknown, requestId?: string): DeliveryFailure | SessionRefused {
  if (code === "DEVELOPER_OPERATION_REFUSED") {
    return new SessionRefused(requestId);
  }
  if (typeof code === "string") {
    for (const [state, codes] of [["failed", FAILED], ["blocked", BLOCKED], ["unknown", UNKNOWN], ["retryable", RETRYABLE]] as const) {
      if (codes.has(code)) {
        return new DeliveryFailure(state, code, requestId);
      }
    }
  }
  return unconfirmed(requestId);
}
