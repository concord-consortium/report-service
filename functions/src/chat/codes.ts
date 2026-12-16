import { DeliveryFailure } from "./fl/errors";
import { PermanentUnitError } from "./permanent-error";
import type { ClassWrite } from "./provider";

// The errorCode values the backend writes on a parent with status:"error". AP shows any code
// verbatim and never branches on it, so a new code is an addition, not a contract change.
export type ChatErrorCode =
  | "ACTIVITY_FETCH_FAILED"
  | "PAGE_NOT_FOUND"
  | "PAGE_NOT_ENABLED"
  | "CONTEXT_INVALID"
  | "CATALOG_MISMATCH"
  | "SESSION_BUSY"
  | "PROVIDER_ERROR"
  | "PROVIDER_UNAVAILABLE"
  | "INTERNAL_ERROR"
  // written only on an assistant doc, never on the parent
  | "TEXT_REQUIRED";

// A failed turn that a retry may fix: the drain propagates it and leaves the cursor in place.
export class ChatTurnError extends Error {
  // the provider state a quiet settle saves
  turnState?: Record<string, unknown>;
  // the class writes a quiet settle commits
  classWrites?: ClassWrite[];
  constructor(public readonly code: ChatErrorCode, message: string) {
    super(message);
    this.name = "ChatTurnError";
    Object.setPrototypeOf(this, ChatTurnError.prototype);
  }
}

export function errorCodeOf(e: unknown): ChatErrorCode {
  if (e instanceof ChatTurnError) {
    return e.code;
  }
  if (e instanceof PermanentUnitError && e.code) {
    return e.code;
  }
  return "INTERNAL_ERROR";
}

// The provider state a failed turn carries for a quiet settle to save, when it carries one.
export function turnStateOf(e: unknown): Record<string, unknown> | undefined {
  const state = (e as { turnState?: unknown } | null)?.turnState;
  return state !== null && typeof state === "object" && !Array.isArray(state) ? state as Record<string, unknown> : undefined;
}

// The class writes a failed turn carries for a quiet settle to commit, when it carries any.
export function classWritesOf(e: unknown): ClassWrite[] | undefined {
  const writes = (e as { classWrites?: unknown } | null)?.classWrites;
  return Array.isArray(writes) ? writes as ClassWrite[] : undefined;
}

// A coded error or a delivery failure as it is; anything else as PROVIDER_ERROR with the same message.
export function asChatError(e: any): ChatTurnError | PermanentUnitError | DeliveryFailure {
  if (e instanceof ChatTurnError || e instanceof PermanentUnitError || e instanceof DeliveryFailure) {
    return e;
  }
  return new ChatTurnError("PROVIDER_ERROR", String(e?.message || e));
}

// Runs a provider call, its failure coded by asChatError.
export async function asProviderError<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw asChatError(e);
  }
}
