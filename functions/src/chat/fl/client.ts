import { ChatTurnError } from "../codes";
import { ApCatalog } from "./catalog";
import { FL_API_VERSION, FL_CHAT_TIMEOUT_MS, FL_REQUEST_TIMEOUT_MS } from "./constants";
import {
  DeliveryFailure, IN_PROGRESS_CODES, RequestInProgress, SessionRefused, refusalFailure, streamFailure, unconfirmed,
} from "./errors";
import { SseEvent, SseParser } from "./sse";
import { validateOpportunityReceipt } from "./validate";

export interface FlConfig {
  baseUrl: string;
  assignmentId: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  chatTimeoutMs?: number;
  requestTimeoutMs?: number;
  memory?: { apiKey: string; assignmentId: string };
  // makes a fetch dispatcher of its own, for a second try that must not reuse a pooled connection
  freshDispatcher?: () => Dispatcher;
}

// A fetch dispatcher (an undici Agent), destroyed after its one request.
export interface Dispatcher {
  destroy(): Promise<unknown>;
}

// body is undefined when the answer has no JSON body.
export interface UploadAnswer {
  status: number;
  body: any;
  retryAfterSeconds?: number;
}

export interface CollectedTurn {
  requestId: string;
  // the parsed display part, not yet validated
  packet: unknown;
  sessionEnded: boolean;
}

// ap.opportunity_receipt.v1: ForeverLearning's account of an event turn it did not answer with a stream.
export interface OpportunityReceipt {
  schema: "ap.opportunity_receipt.v1";
  status: string;
  session_id: string;
  request_id: string;
  accepted_activity: { capture_epoch: string; from_revision: string; to_revision: string } | null;
  reason?: string;
}

// A chat answered with a receipt in place of a stream.
export interface OpportunityAnswer {
  opportunity: OpportunityReceipt;
}

export type ChatAnswer = CollectedTurn | OpportunityAnswer;

export const isOpportunity = (answer: ChatAnswer): answer is OpportunityAnswer => "opportunity" in answer;

// A /recover answer: its status, and the receipt for a suppressed opportunity.
export interface Recovery {
  status: string;
  receipt?: OpportunityReceipt;
}

export interface ApDeliveryRequest {
  request_id: string;
  component: string;
  step_id: string;
  status: string;
  binding: {
    page_visit_id: string;
    interactive_id: string | null;
    basis: Record<string, unknown> | null;
  };
}

// "unanswered" when no answer came (a network error, a timeout, a 408, a 429 or a 5xx); "unknown"
// for an answer that names neither status, a refusal included.
export type SessionStatus = "active" | "closed" | "unknown" | "unanswered";

export interface Prepared {
  sessionId: string;
  status?: string;
  contentRelease?: string;
  expiresAt?: string;
}

// An end or discard's answer: "refused" is a 403, "in_progress" a 409 REQUEST_IN_PROGRESS.
export type CloseResult = "completed" | "pending" | "refused" | "in_progress";

// For a call that is safe to repeat: with no answer (a network error or a timeout), it is made once more on a
// new connection when that try can end by retryUntil.
export interface RetryOpts {
  retryUntil?: number;
}

export interface FlClient {
  prepare(userId: string, key: string, setup: object, opts?: RetryOpts): Promise<Prepared>;
  end(userId: string, sessionId: string, operationId: string): Promise<CloseResult>;
  discard(userId: string, sessionId: string, operationId: string): Promise<CloseResult>;
  catalog(userId: string, sessionId: string, opts?: RetryOpts): Promise<ApCatalog>;
  sessionStatus(userId: string, sessionId: string, opts?: { timeoutMs?: number } & RetryOpts): Promise<SessionStatus>;
  // Sends a saved body under its saved key; onRequestId runs as soon as the request's id is known. A
  // timeoutMs can shorten the client's chat timeout, never lengthen it.
  chat(userId: string, key: string, body: string, onRequestId: (id: string) => Promise<void>,
       opts?: { timeoutMs?: number }): Promise<ChatAnswer>;
  recover(userId: string, sessionId: string, requestId: string, opts?: { timeoutMs?: number }): Promise<Recovery>;
  // The stored result of a request: a pending or mismatched result is unconfirmed, and a refusal goes
  // through the refusal table.
  requestResult(userId: string, requestId: string, opts?: { timeoutMs?: number }): Promise<CollectedTurn>;
  delivery(userId: string, sessionId: string, request: ApDeliveryRequest,
           opts?: { timeoutMs?: number }): Promise<{ mayPresent: boolean }>;
  // POST /v1/attention/events on the Memory key with `body` as given; any HTTP answer is returned, and no
  // answer, a timeout or no Memory key throws an FlRequestError.
  uploadEvents(userId: string, key: string, body: string, timeoutMs?: number): Promise<UploadAnswer>;
}

const readJson = async (res: Response): Promise<any> => {
  try {
    return await res.json();
  } catch (e) {
    return undefined;
  }
};

// An end's answer: the stream of the session's last turn, complete once it says the session ended and is
// done, or a refusal's JSON.
const readEnd = async (res: Response): Promise<any> => {
  if (!(res.headers.get("Content-Type") ?? "").includes("text/event-stream")) {
    return readJson(res);
  }
  const parser = new SseParser();
  const types = [...parser.push(await res.text()), ...parser.end()].map(e => e.type);
  return types.includes("session_ended") && types.includes("done") ? { status: "completed" } : undefined;
};

// A failed request other than chat. status is the HTTP status of an answer that was not ok, and
// undefined when no usable answer came: a network error or a timeout, an answer the call cannot use
// (no status, no may_present, an invalid receipt, a closed session prepared twice), or no Memory key
// to send with; flCode is its error body's code.
export class FlRequestError extends ChatTurnError {
  constructor(message: string, public readonly status?: number, public readonly flCode?: string) {
    super("PROVIDER_ERROR", message);
    this.name = "FlRequestError";
    Object.setPrototypeOf(this, FlRequestError.prototype);
  }
}

// A refusal is ForeverLearning answering no to the request itself (400, 403, 422 and the like):
// repeating it changes nothing. A timeout, a network error, a 408, a 429 and any 5xx may not have
// been decided, so the identical call can be repeated.
export const isRefusal = (e: unknown): boolean =>
  e instanceof FlRequestError && e.status !== undefined && e.status >= 400 && e.status < 500
  && e.status !== 408 && e.status !== 429;

const logRefusal = (path: string, status: number, json: any) => {
  console.warn(`[fl] ${path} refused: ${status} ${json?.code ?? ""}`
    + (json?.field ? ` field=${json.field}` : "") + (json?.issue ? ` issue=${json.issue}` : ""));
};

export function createFlClient(config: FlConfig): FlClient {
  const fetchImpl = config.fetchImpl ?? fetch;
  const chatTimeoutMs = config.chatTimeoutMs ?? FL_CHAT_TIMEOUT_MS;
  const requestTimeoutMs = config.requestTimeoutMs ?? FL_REQUEST_TIMEOUT_MS;
  const base = config.baseUrl.replace(/\/+$/, "");

  const headers = (userId: string, extra: Record<string, string> = {}) => ({
    "Authorization": `Bearer ${config.apiKey}`,
    "X-Assignment-Id": config.assignmentId,
    "X-User-Id": userId,
    "FL-API-Version": FL_API_VERSION,
    ...extra,
  });

  // One try of a request: no answer, or one whose body did not arrive in time, throws an FlRequestError
  // with no status. A dispatcher of its own sends it on a new connection, never a pooled one that may
  // have gone stale while idle.
  const send = async (method: string, path: string, userId: string, timeoutMs: number,
                      opts: { body?: object; key?: string; read?: (res: Response) => Promise<any> },
                      dispatcher?: Dispatcher) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const extra: Record<string, string> = {};
      if (opts.body !== undefined) {
        extra["Content-Type"] = "application/json";
      }
      if (opts.key !== undefined) {
        extra["Idempotency-Key"] = opts.key;
      }
      let res: Response;
      let json: any;
      try {
        res = await fetchImpl(`${base}${path}`, {
          method,
          headers: headers(userId, extra),
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
          signal: controller.signal,
          ...dispatcher ? { dispatcher } : {},
        } as RequestInit);
        json = await (opts.read ?? readJson)(res);
      } catch (e: any) {
        throw new FlRequestError(`ForeverLearning ${path} failed: ${e?.name ?? e}`);
      }
      if (controller.signal.aborted) {
        throw new FlRequestError(`ForeverLearning ${path} failed: AbortError`);
      }
      return { res, json };
    } finally {
      clearTimeout(timer);
    }
  };

  // A request other than chat: any failure, a refusal included, throws an FlRequestError, which is
  // PROVIDER_ERROR.
  const request = async (method: string, path: string, userId: string,
                         opts: { body?: object; key?: string; timeoutMs?: number;
                                 read?: (res: Response) => Promise<any> } & RetryOpts = {}) => {
    const timeoutMs = opts.timeoutMs ?? requestTimeoutMs;
    let answer: { res: Response; json: any };
    try {
      answer = await send(method, path, userId, timeoutMs, opts);
    } catch (e: any) {
      if (opts.retryUntil === undefined || Date.now() + timeoutMs > opts.retryUntil) {
        throw e;
      }
      console.warn(`[fl] ${e.message}; trying once more on a new connection`);
      const dispatcher = config.freshDispatcher?.();
      try {
        answer = await send(method, path, userId, timeoutMs, opts, dispatcher);
      } finally {
        dispatcher?.destroy().catch(() => undefined);
      }
    }
    const { res, json } = answer;
    if (!res.ok) {
      logRefusal(path, res.status, json);
      throw new FlRequestError(`ForeverLearning ${path} answered ${res.status} ${json?.code ?? ""}`.trim(), res.status,
        typeof json?.code === "string" ? json.code : undefined);
    }
    return json;
  };

  // An end or discard: no answer, a 5xx or another refusal throws.
  const close = async (op: "end" | "discard", userId: string, sessionId: string,
                       operationId: string): Promise<CloseResult> => {
    let json: any;
    try {
      json = await request("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/${op}`, userId,
        { body: { operation_id: operationId }, read: op === "end" ? readEnd : readJson });
    } catch (e) {
      if (e instanceof FlRequestError && e.status === 403) {
        return "refused";
      }
      if (e instanceof FlRequestError && e.status === 409 && e.flCode === "REQUEST_IN_PROGRESS") {
        return "in_progress";
      }
      throw e;
    }
    if (json?.status === "completed" || json?.status === "pending") {
      return json.status;
    }
    throw new FlRequestError(`ForeverLearning ${op} answered without a status`);
  };

  return {
    async prepare(userId, key, setup, opts = {}) {
      const json = await request("POST", "/v1/quest/sessions", userId, { body: { setup }, key, retryUntil: opts.retryUntil });
      if (typeof json?.session_id !== "string") {
        throw new ChatTurnError("PROVIDER_ERROR", "ForeverLearning prepared no session id");
      }
      const optional = (v: unknown) => typeof v === "string" ? v : undefined;
      return {
        sessionId: json.session_id,
        status: optional(json.status),
        contentRelease: optional(json.content_release),
        expiresAt: optional(json.expires_at),
      };
    },

    end: (userId, sessionId, operationId) => close("end", userId, sessionId, operationId),
    discard: (userId, sessionId, operationId) => close("discard", userId, sessionId, operationId),

    async catalog(userId, sessionId, opts = {}) {
      const json = await request("GET", `/v1/activity-player/sessions/${encodeURIComponent(sessionId)}/catalog`, userId,
        { retryUntil: opts.retryUntil });
      if (!Array.isArray(json?.registry?.activities)) {
        throw new ChatTurnError("PROVIDER_ERROR", "ForeverLearning sent a catalog with no activities");
      }
      return json as ApCatalog;
    },

    async sessionStatus(userId, sessionId, opts = {}) {
      try {
        const json = await request("GET", `/v1/session/status?session_id=${encodeURIComponent(sessionId)}`, userId,
          { timeoutMs: opts.timeoutMs, retryUntil: opts.retryUntil });
        const status = json?.session?.status;
        return status === "active" || status === "closed" ? status : "unknown";
      } catch (e) {
        return isRefusal(e) ? "unknown" : "unanswered";
      }
    },

    async delivery(userId, sessionId, body, opts = {}) {
      const json = await request("POST", `/v1/activity-player/sessions/${encodeURIComponent(sessionId)}/delivery`,
        userId, { body, timeoutMs: opts.timeoutMs });
      // An answer cut short, or read past its timeout, says nothing about the reservation: an error
      // with no status, so the identical call is made again.
      if (typeof json?.may_present !== "boolean") {
        throw new FlRequestError("ForeverLearning delivery answered without may_present");
      }
      return { mayPresent: json.may_present };
    },

    async recover(userId, sessionId, requestId, opts = {}) {
      const json = await request("POST", `/v1/activity-player/sessions/${encodeURIComponent(sessionId)}/recover`, userId,
        { body: { request_id: requestId }, timeoutMs: opts.timeoutMs });
      if (typeof json?.status !== "string") {
        throw new FlRequestError("ForeverLearning recover answered without a status");
      }
      if (json.status !== "suppressed") {
        return { status: json.status };
      }
      if (!validateOpportunityReceipt(json).ok) {
        throw new FlRequestError("ForeverLearning recover answered an invalid receipt");
      }
      return { status: json.status, receipt: json as OpportunityReceipt };
    },

    async requestResult(userId, requestId, opts = {}) {
      let json: any;
      try {
        json = await request("GET", `/v1/requests/${encodeURIComponent(requestId)}`, userId, { timeoutMs: opts.timeoutMs });
      } catch (e) {
        if (e instanceof FlRequestError && e.status !== undefined) {
          throw refusalFailure(e.status, e.flCode, requestId);
        }
        throw unconfirmed(requestId);
      }
      const parts = json?.result?.parts;
      const displays = Array.isArray(parts) ? parts.filter((p: any) => p?.part === "display") : [];
      if (json?.status !== "committed" || json.request_id !== requestId || typeof json.session_id !== "string"
          || displays.length !== 1 || typeof displays[0].text !== "string"
          || typeof json.result.session_ended !== "boolean") {
        throw unconfirmed(requestId);
      }
      let packet: unknown;
      try {
        packet = JSON.parse(displays[0].text);
      } catch (e) {
        throw new DeliveryFailure("failed", "RESPONSE_INVALID", requestId);
      }
      return { requestId, packet, sessionEnded: json.result.session_ended };
    },

    async chat(userId, key, body, onRequestId, opts = {}) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(opts.timeoutMs ?? chatTimeoutMs, chatTimeoutMs));
      let requestId: string | undefined;
      try {
        let res: Response;
        try {
          res = await fetchImpl(`${base}/v1/chat`, {
            method: "POST",
            headers: headers(userId, {
              "Content-Type": "application/json",
              "Accept": "application/json, text/event-stream",
              "Idempotency-Key": key,
            }),
            body,
            signal: controller.signal,
          });
        } catch (e) {
          const failure = unconfirmed();
          failure.noAnswer = true;
          throw failure;
        }
        if (!res.ok) {
          const json = await readJson(res);
          logRefusal("/v1/chat", res.status, json);
          if (res.status === 409 && IN_PROGRESS_CODES.has(json?.code)) {
            throw new RequestInProgress(json.code, typeof json?.request_id === "string" ? json.request_id : undefined);
          }
          throw refusalFailure(res.status, typeof json?.code === "string" ? json.code : undefined,
            typeof json?.request_id === "string" ? json.request_id : undefined);
        }
        const headerId = res.headers.get("X-Request-Id");
        if (headerId) {
          requestId = headerId;
          await onRequestId(requestId);
        }
        if ((res.headers.get("Content-Type") ?? "").includes("application/json")) {
          const json = await readJson(res);
          if (!validateOpportunityReceipt(json).ok) {
            throw unconfirmed(requestId);
          }
          return { opportunity: json as OpportunityReceipt };
        }

        const displays: string[] = [];
        const seen = new Set<string>();
        let sessionEnded = false;
        const handle = async (events: SseEvent[]) => {
          for (const e of events) {
            seen.add(e.type);
            if (e.type === "metadata" && typeof e.request_id === "string" && e.request_id !== requestId) {
              if (requestId) {
                console.warn(`[fl] chat metadata names ${e.request_id}, its X-Request-Id ${requestId}`);
              }
              requestId = e.request_id;
              await onRequestId(requestId);
            } else if (e.type === "content" && e.part === "display" && typeof e.text === "string") {
              displays.push(e.text);
            } else if (e.type === "session_ended") {
              sessionEnded = true;
            } else if (e.type === "error") {
              throw streamFailure(e.code, requestId);
            }
          }
        };

        try {
          if (!res.body) {
            throw unconfirmed(requestId);
          }
          const parser = new SseParser();
          const decoder = new TextDecoder();
          for await (const chunk of res.body as any) {
            await handle(parser.push(decoder.decode(chunk, { stream: true })));
          }
          await handle(parser.push(decoder.decode()));
          await handle(parser.end());
        } catch (e) {
          if (e instanceof DeliveryFailure || e instanceof SessionRefused) {
            throw e;
          }
          throw unconfirmed(requestId);
        }

        const complete = ["display_complete", "safety_status", "quest_receipt", "done"].every(t => seen.has(t));
        if (!requestId || displays.length !== 1 || !complete) {
          throw unconfirmed(requestId);
        }
        let packet: unknown;
        try {
          packet = JSON.parse(displays[0]);
        } catch (e) {
          throw new DeliveryFailure("failed", "RESPONSE_INVALID", requestId);
        }
        return { requestId, packet, sessionEnded };
      } finally {
        clearTimeout(timer);
      }
    },

    async uploadEvents(userId, key, body, timeoutMs = requestTimeoutMs) {
      const memory = config.memory;
      if (!memory?.apiKey || !memory.assignmentId) {
        throw new FlRequestError("ForeverLearning Attention has no Memory key");
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, requestTimeoutMs));
      try {
        const res = await fetchImpl(`${base}/v1/attention/events`, {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${memory.apiKey}`,
            "X-Assignment-Id": memory.assignmentId,
            "X-User-Id": userId,
            "FL-API-Version": FL_API_VERSION,
            "Idempotency-Key": key,
            "Content-Type": "application/json",
          },
          body,
          signal: controller.signal,
        });
        const answerBody = await readJson(res);
        const retryAfter = Number(res.headers.get("Retry-After"));
        return {
          status: res.status,
          body: answerBody,
          ...(res.headers.has("Retry-After") && Number.isFinite(retryAfter) ? { retryAfterSeconds: retryAfter } : {}),
        };
      } catch (e: any) {
        throw new FlRequestError(`ForeverLearning /v1/attention/events failed: ${e?.name ?? e}`);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
