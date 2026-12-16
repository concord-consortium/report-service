import type { ChatErrorCode } from "./codes";
import type { ClassWrite } from "./provider";

// A failed turn, with what it carries for the drain to keep when it settles the failure quietly.
export abstract class TurnFailure extends Error {
  // the provider state a quiet settle saves
  turnState?: Record<string, unknown>;
  // the class writes a quiet settle commits
  classWrites?: ClassWrite[];
}

// A unit failure that will fail identically on every retry.
//
// The drain's cursor only advances past a unit on SUCCESS, which is what makes a deterministic
// failure at the queue HEAD block that conversation forever: each trigger re-reads the same message,
// throws the same error, and never reaches the messages queued behind it. Observed in production on
// 2026-08-04, where a client sent an activityUrl whose host is not on the AUTHORING_HOSTS allowlist;
// the conversation stayed wedged even after a corrected client sent a well-formed message, because
// the poisoned doc still sat at the head.
//
// Throwing THIS type marks a failure as "retrying cannot help", which lets processAndDrain skip the
// unit and keep draining. On a typed turn every other error propagates and is retried, because a
// transient failure (OpenAI 5xx, cold-start timeout, network) MUST be retried rather than skipped:
// skipping one would silently swallow a student's message with no reply and no error, which is worse
// than a visible stuck state. A quiet turn settles any failure without a retry. Only throw this where
// the input itself is the problem.
export class PermanentUnitError extends TurnFailure {
  constructor(message: string, public readonly code?: ChatErrorCode) {
    super(message);
    this.name = "PermanentUnitError";
    // Error subclassing across the TS/ES5 target boundary breaks `instanceof` without this.
    Object.setPrototypeOf(this, PermanentUnitError.prototype);
  }
}
