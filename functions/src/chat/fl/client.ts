import { ChatTurnError } from "../codes";
import { ApCatalog } from "./catalog";
import { FL_API_VERSION, FL_CHAT_TIMEOUT_MS, FL_REQUEST_TIMEOUT_MS } from "./constants";
import {
  DeliveryFailure, IN_PROGRESS_CODES, RequestInProgress, SessionRefused, refusalFailure, streamFailure, unconfirmed,
} from "./errors";
import { SseEvent, SseParser } from "./sse";

export interface FlConfig {
  baseUrl: string;
  assignmentId: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  chatTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface CollectedTurn {
  requestId: string;
  // the parsed display part, not yet validated
  packet: unknown;
  sessionEnded: boolean;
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

export interface FlClient {
  prepare(userId: string, key: string, setup: object): Promise<Prepared>;
  end(userId: string, sessionId: string, operationId: string): Promise<CloseResult>;
  discard(userId: string, sessionId: string, operationId: string): Promise<CloseResult>;
  catalog(userId: string, sessionId: string): Promise<ApCatalog>;
  sessionStatus(userId: string, sessionId: string): Promise<SessionStatus>;
  // Sends a saved body under its saved key; onRequestId runs as soon as the metadata event arrives.
  chat(userId: string, key: string, body: string, onRequestId: (id: string) => Promise<void>,
       timeoutMs?: number): Promise<CollectedTurn>;
  delivery(userId: string, sessionId: string, request: ApDeliveryRequest): Promise<{ mayPresent: boolean }>;
}

const readJson = async (res: Response): Promise<any> => {
  try {
    return await res.json();
  } catch (e) {
    return undefined;
  }
};

// A failed request other than chat. status is the HTTP status of an answer that was not ok, and
// undefined when no answer came (a network error or a timeout); flCode is its error body's code.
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

  // A request other than chat: any failure, a refusal included, throws an FlRequestError, which is
  // PROVIDER_ERROR.
  const request = async (method: string, path: string, userId: string, opts: { body?: object; key?: string } = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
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
        });
        json = await readJson(res);
      } catch (e: any) {
        throw new FlRequestError(`ForeverLearning ${path} failed: ${e?.name ?? e}`);
      }
      if (!res.ok) {
        logRefusal(path, res.status, json);
        throw new FlRequestError(`ForeverLearning ${path} answered ${res.status} ${json?.code ?? ""}`.trim(), res.status,
          typeof json?.code === "string" ? json.code : undefined);
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  };

  // An end or discard: no answer, a 5xx or another refusal throws, so the close is sent again later.
  const close = async (op: "end" | "discard", userId: string, sessionId: string,
                       operationId: string): Promise<CloseResult> => {
    let json: any;
    try {
      json = await request("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/${op}`, userId,
        { body: { operation_id: operationId } });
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
    async prepare(userId, key, setup) {
      const json = await request("POST", "/v1/quest/sessions", userId, { body: { setup }, key });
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

    async catalog(userId, sessionId) {
      const json = await request("GET", `/v1/activity-player/sessions/${encodeURIComponent(sessionId)}/catalog`, userId);
      if (!Array.isArray(json?.registry?.activities)) {
        throw new ChatTurnError("PROVIDER_ERROR", "ForeverLearning sent a catalog with no activities");
      }
      return json as ApCatalog;
    },

    async sessionStatus(userId, sessionId) {
      try {
        const json = await request("GET", `/v1/session/status?session_id=${encodeURIComponent(sessionId)}`, userId);
        const status = json?.session?.status;
        return status === "active" || status === "closed" ? status : "unknown";
      } catch (e) {
        return isRefusal(e) ? "unknown" : "unanswered";
      }
    },

    async delivery(userId, sessionId, body) {
      const json = await request("POST", `/v1/activity-player/sessions/${encodeURIComponent(sessionId)}/delivery`,
        userId, { body });
      // An answer cut short, or read past its timeout, says nothing about the reservation: an error
      // with no status, so the identical call is made again.
      if (typeof json?.may_present !== "boolean") {
        throw new FlRequestError("ForeverLearning delivery answered without may_present");
      }
      return { mayPresent: json.may_present };
    },

    async chat(userId, key, body, onRequestId, timeoutMs = chatTimeoutMs) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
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
          throw unconfirmed();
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

        const displays: string[] = [];
        const seen = new Set<string>();
        let sessionEnded = false;
        const handle = async (events: SseEvent[]) => {
          for (const e of events) {
            seen.add(e.type);
            if (e.type === "metadata" && typeof e.request_id === "string" && !requestId) {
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
            throw unconfirmed();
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
  };
}
