import { Highlight, Reply } from "../provider";
import { DeliveryFailure } from "./errors";
import { AcceptedActivity } from "./interval";
import { validateResponse } from "./validate";

interface Target {
  interactive_id: string;
  target_id: string;
}

interface Directive {
  directive_id: string;
  op: string;
  basis?: Record<string, unknown>;
  target?: Target;
  label?: string;
  steps?: Array<{ step_id: string; target: Target }>;
}

interface ResponsePacket {
  disposition: "reply" | "no_reply";
  learner_message?: { text: string } | null;
  directives?: Directive[];
  in_reply_to?: { trigger_kind?: string; accepted_activity?: AcceptedActivity | null };
  delivery?: { surface?: string };
}

export interface ReplyParts {
  reply: Reply;
  record: Record<string, unknown>;
  accepted: AcceptedActivity | null;
}

const highlightOf = (d: Directive): Highlight | null => {
  if (d.op !== "highlight" && d.op !== "focus") {
    return null;
  }
  return d.label ? { label: d.label, op: d.op } : null;
};

// What the receipt relay needs of each directive to bind a receipt: a tour binds to its first
// step's interactive, and each step to its own target's.
const recordOf = (d: Directive) => {
  if (d.op === "tour") {
    const steps = d.steps ?? [];
    return {
      op: d.op,
      interactive_id: steps[0]?.target.interactive_id ?? null,
      basis: d.basis ?? null,
      steps: Object.fromEntries(steps.map(s => [s.step_id, { interactive_id: s.target.interactive_id }])),
    };
  }
  return { op: d.op, interactive_id: d.target?.interactive_id ?? null, basis: d.basis ?? null };
};

// A committed packet that fails ap.response.v1 is failed, since resending replays the same packet.
export function toReply(packet: unknown, requestId: string, sessionId: string, pageVisitId: string): ReplyParts {
  const validation = validateResponse(packet);
  if (!validation.ok) {
    console.warn(`[fl] response ${requestId} is invalid: ${validation.errors.join("; ")}`);
    throw new DeliveryFailure("failed", "RESPONSE_INVALID", requestId);
  }
  const p = packet as ResponsePacket;
  const directives = p.directives ?? [];
  const reply: Reply = { userText: p.disposition === "reply" ? p.learner_message?.text ?? null : null };
  const highlights = directives.map(highlightOf).filter((h): h is Highlight => h !== null);
  if (highlights.length > 0) {
    reply.highlights = highlights;
  }
  if (p.disposition === "reply") {
    reply.needsReservation = true;
  }
  // delivery.fallback is "history_only" on every ap.response.v1 reply, so only surface "none" (the
  // closeout reply) marks a reply that is shown nowhere.
  if (p.delivery?.surface === "none") {
    reply.historyOnly = true;
  }
  return {
    reply,
    record: {
      requestId, sessionId, pageVisitId, disposition: p.disposition,
      triggerKind: p.in_reply_to?.trigger_kind ?? null,
      directives: Object.fromEntries(directives.map(d => [d.directive_id, recordOf(d)])),
    },
    accepted: p.in_reply_to?.accepted_activity ?? null,
  };
}
