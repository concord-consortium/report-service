// A local ForeverLearning that answers from recorded captures: the emulator tests script it per
// route, and `npm run fl-stub -- --port 5055` serves a normal reply to every turn for local runs.
import * as fs from "fs";
import * as http from "http";
import { AddressInfo } from "net";
import * as path from "path";
import { setTimeout as sleep } from "timers/promises";

// The same folder whether this runs from src under jest or from lib once built.
const FIXTURES = path.resolve(__dirname, "..", "..", "..", "src", "chat", "fl", "__fixtures__");

export type Answer =
  | { sse: string; delayMs?: number }
  | { sseText: string; delayMs?: number }
  | { json: string; status?: number; delayMs?: number; headers?: Record<string, string> }
  | { body: Record<string, unknown>; status?: number; delayMs?: number; headers?: Record<string, string> }
  // the receipt of the Attention example whose request body was sent, else a 202 accepting every event
  | { attention: true; delayMs?: number }
  | { recover: RecoverStatus; delayMs?: number }
  // the stored reply of the request asked for, as a CommittedReplay, or 404 for one never answered
  | { stored: true; delayMs?: number }
  | { cutAfter: "metadata"; sse?: string; delayMs?: number }
  | { hang: true };

export type RecoverStatus = "committed" | "recoverable" | "in_progress" | "retired" | "failed" | "suppressed";

export type Route = "prepare" | "chat" | "catalog" | "status" | "delivery" | "end" | "discard" | "recover" | "requests"
  | "attention";

export interface RecordedRequest {
  route: Route | "unknown";
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  start: number;
  end?: number;
  // the request id a chat's reply stream named
  requestId?: string;
}

const DEFAULT_REPLY = "replays/hosted-new-http-1.sse";

const DEFAULTS: Record<Route, Answer> = {
  prepare: { json: "replays/hosted-new-http-0.response.json" },
  chat: { sse: DEFAULT_REPLY },
  catalog: { json: "probes/catalog.json" },
  status: { json: "probes/status-active.json" },
  delivery: { json: "probes/delivery-reserved.json" },
  end: { json: "synthetic/close-completed.json" },
  discard: { json: "synthetic/close-completed.json" },
  recover: { recover: "committed" },
  requests: { stored: true },
  attention: { attention: true },
};

const routeOf = (method: string, url: string): Route | "unknown" => {
  const p = url.split("?")[0];
  if (method === "POST" && p === "/v1/quest/sessions") {
    return "prepare";
  }
  if (method === "POST" && p === "/v1/chat") {
    return "chat";
  }
  if (method === "POST" && p === "/v1/attention/events") {
    return "attention";
  }
  if (method === "GET" && /^\/v1\/activity-player\/sessions\/[^/]+\/catalog$/.test(p)) {
    return "catalog";
  }
  if (method === "GET" && p === "/v1/session/status") {
    return "status";
  }
  if (method === "POST" && /^\/v1\/activity-player\/sessions\/[^/]+\/delivery$/.test(p)) {
    return "delivery";
  }
  if (method === "POST" && /^\/v1\/activity-player\/sessions\/[^/]+\/recover$/.test(p)) {
    return "recover";
  }
  if (method === "GET" && /^\/v1\/requests\/[^/]+$/.test(p)) {
    return "requests";
  }
  const close = /^\/v1\/sessions\/[^/]+\/(end|discard)$/.exec(p);
  if (method === "POST" && close) {
    return close[1] as "end" | "discard";
  }
  return "unknown";
};

const read = (rel: string) => fs.readFileSync(path.join(FIXTURES, rel), "utf8");

const parse = (text: string): any => {
  try {
    return JSON.parse(text);
  } catch (e) {
    return undefined;
  }
};

const ATTENTION_EXAMPLES = fs.readdirSync(path.join(FIXTURES, "attention"))
  .map(f => JSON.parse(fs.readFileSync(path.join(FIXTURES, "attention", f), "utf8")))
  .filter(example => example.request?.path === "/v1/attention/events" && example.receipt);

const attentionReceipt = (requestBody: string) => {
  const sent = parse(requestBody);
  const example = ATTENTION_EXAMPLES.find(e => JSON.stringify(e.request.body) === JSON.stringify(sent));
  return example?.receipt ?? {
    status: 202,
    body: {
      accepted: Array.isArray(sent?.events) ? sent.events.length : 0, dropped_fields: 0, dropped_events: [],
      duplicate: false, safety: null, usage: { unit: "none", units: 0, charged: false, mode: "test", allowance_remaining: null },
      request_id: `req_stub_attention_${Date.now()}`,
    },
  };
};

const metadataId = (sse: string) => /"type":"metadata"[^\n]*?"request_id":"([^"]+)"/.exec(sse)?.[1];

// The display part of a reply stream, as a CommittedReplay's result.
const replayOf = (sse: string, requestId: string) => {
  let display: string | undefined;
  let sessionId = "";
  let sessionEnded = false;
  for (const block of sse.split("\n\n")) {
    const event = block.startsWith("data: ") ? parse(block.slice("data: ".length)) : undefined;
    if (event?.type === "metadata") {
      sessionId = event.sessionId ?? event.session_id ?? "";
    } else if (event?.type === "content" && event.part === "display") {
      display = event.text;
    } else if (event?.type === "session_ended") {
      sessionEnded = true;
    }
  }
  return {
    status: "committed", request_id: requestId, session_id: sessionId,
    result: {
      parts: [{ part: "display", text: display ?? "" }], safety_status: "clear", stop_reason: "end_turn",
      session_ended: sessionEnded, commercial: {},
    },
  };
};

// The interval a request sent, as a receipt accepts it.
const acceptedOf = (requestBody: string) => {
  const between = parse(requestBody)?.context?.between_turn_activity;
  return typeof between?.capture_epoch === "string"
    ? { capture_epoch: between.capture_epoch, from_revision: between.from_revision, to_revision: between.to_revision }
    : null;
};

// A recorded reply accepts the interval its request sent, as ForeverLearning does.
const acceptSent = (sse: string, requestBody: string) => {
  let between;
  try {
    between = JSON.parse(requestBody).context?.between_turn_activity;
  } catch (e) {
    return sse;
  }
  if (typeof between?.capture_epoch !== "string" || typeof between.to_revision !== "string") {
    return sse;
  }
  const accepted = JSON.stringify(JSON.stringify({ capture_epoch: between.capture_epoch, to_revision: between.to_revision })).slice(1, -1);
  return sse.replace(/\\"accepted_activity\\":\{[^}]*\}/g, () => `\\"accepted_activity\\":${accepted}`);
};

// The default reply's request id made one of its own for each Idempotency-Key, so chats under different keys
// name different requests; a stream a test names keeps the id the test expects.
const distinctId = (sse: string, n: number) => {
  const id = metadataId(sse);
  return id ? sse.split(id).join(`${id.slice(0, 40)}_${n}`) : sse;
};

export interface FlStub {
  url: string;
  requests: RecordedRequest[];
  // Answers queued per route, used in order; a route with none left gives its default.
  script(route: Route, ...answers: Answer[]): void;
  // Replaces a route's default answer.
  setDefault(route: Route, answer: Answer): void;
  // Every chat, delivery, end and discard answers 409 REQUEST_IN_PROGRESS until a /recover answers
  // anything but in_progress.
  lock(): void;
  close(): Promise<void>;
}

export async function startFlStub(port = 0): Promise<FlStub> {
  const queues = new Map<Route, Answer[]>();
  const defaults = { ...DEFAULTS };
  const requests: RecordedRequest[] = [];
  // Prepares answer one session per Idempotency-Key, as ForeverLearning does.
  const sessionForKey = new Map<string, string>();
  // Every reply stream served, by its request id, for GET /v1/requests.
  const served = new Map<string, string>();
  const open = new Set<http.ServerResponse>();
  let locked = false;
  // Each chat's Idempotency-Key, numbered as first seen, since a resend under one key is the same request.
  const chatKeys = new Map<string, number>();
  const keyNumber = (key: unknown) => {
    const k = String(key ?? "");
    if (!chatKeys.has(k)) {
      chatKeys.set(k, chatKeys.size + 1);
    }
    return chatKeys.get(k) as number;
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c));
    req.on("end", async () => {
      const method = req.method ?? "GET";
      const route = routeOf(method, req.url ?? "/");
      const recorded: RecordedRequest = {
        route, method, path: req.url ?? "/", headers: req.headers, body: Buffer.concat(chunks).toString("utf8"),
        start: Date.now(),
      };
      requests.push(recorded);
      res.on("close", () => {
        recorded.end = Date.now();
        open.delete(res);
      });
      open.add(res);
      if (route === "unknown") {
        res.writeHead(404, { "Content-Type": "application/json" }).end("{\"error\":\"not found\"}");
        return;
      }
      if (locked && (route === "chat" || route === "delivery" || route === "end" || route === "discard")) {
        res.writeHead(409, { "Content-Type": "application/json" })
          .end(read("synthetic/refusal-409-request-in-progress.json"));
        return;
      }
      const answer = queues.get(route)?.shift() ?? defaults[route];
      if ("hang" in answer) {
        return;
      }
      if (answer.delayMs) {
        await sleep(answer.delayMs);
      }
      const sendJson = (status: number, body: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
      };
      if ("recover" in answer && route === "recover") {
        const asked = parse(recorded.body)?.request_id;
        const sessionId = decodeURIComponent((req.url ?? "").split("/")[4] ?? "");
        const base = answer.recover === "committed" ? parse(read("probes/recover-committed.json"))
          : answer.recover === "suppressed" ? parse(read("probes/opportunity-receipt-suppressed.json"))
          : { schema: "ap.opportunity_receipt.v1", status: answer.recover };
        // A suppressed opportunity accepts the interval of the last chat request sent.
        const lastChat = [...requests].reverse().find(r => r.route === "chat");
        if (answer.recover !== "in_progress") {
          locked = false;
        }
        sendJson(200, {
          ...base, session_id: sessionId, request_id: asked,
          ...(answer.recover === "suppressed" && lastChat ? { accepted_activity: acceptedOf(lastChat.body) } : {}),
        });
        return;
      }
      if ("attention" in answer) {
        const receipt = attentionReceipt(recorded.body);
        sendJson(receipt.status, receipt.body);
        return;
      }
      if ("stored" in answer) {
        const asked = decodeURIComponent((req.url ?? "").split("?")[0].split("/")[3] ?? "");
        const stored = served.get(asked);
        if (stored) {
          sendJson(200, replayOf(stored, asked));
        } else {
          sendJson(404, { error: true, code: "DEVELOPER_REQUEST_NOT_FOUND", message: "Request not found", request_id: asked });
        }
        return;
      }
      if ("body" in answer || "json" in answer) {
        let body = "body" in answer ? answer.body : parse(read((answer as { json: string }).json));
        const status = answer.status ?? 200;
        if (route === "prepare" && status < 300) {
          const key = String(req.headers["idempotency-key"] ?? "");
          if (!sessionForKey.has(key)) {
            sessionForKey.set(key, sessionForKey.size === 0 ? body.session_id : `stub-session-${sessionForKey.size}`);
          }
          body = { ...body, session_id: sessionForKey.get(key) };
        }
        // A receipt answering a chat accepts the interval its request sent, on its session.
        if (route === "chat" && status < 300 && body?.schema === "ap.opportunity_receipt.v1") {
          body = { ...body, session_id: parse(recorded.body)?.session_id ?? body.session_id, accepted_activity: acceptedOf(recorded.body) };
        }
        const id = route === "chat" && status < 300 && typeof body?.request_id === "string" ? body.request_id : undefined;
        sendJson(status, body, { ...(id ? { "X-Request-Id": id } : {}), ...answer.headers });
        return;
      }
      if ("recover" in answer) {
        throw new Error(`a recover answer scripted on ${route}`);
      }
      const file = "sseText" in answer ? undefined : (answer as { sse?: string }).sse ?? DEFAULT_REPLY;
      const sse = file === undefined ? (answer as { sseText: string }).sseText
        : file === DEFAULT_REPLY ? distinctId(acceptSent(read(file), recorded.body), keyNumber(req.headers["idempotency-key"]))
        : acceptSent(read(file), recorded.body);
      const requestId = metadataId(sse);
      recorded.requestId = requestId;
      if (requestId) {
        served.set(requestId, sse);
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", ...(requestId ? { "X-Request-Id": requestId } : {}) });
      if ("cutAfter" in answer) {
        // Destroyed once the first event is flushed, so the client reads it before the connection drops.
        res.write(sse.slice(0, sse.indexOf("\n\n") + 2), () => setTimeout(() => res.destroy(), 20));
        return;
      }
      res.end(sse);
    });
  });
  await new Promise<void>(resolve => server.listen(port, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    script: (route, ...answers) => {
      queues.set(route, [...(queues.get(route) ?? []), ...answers]);
    },
    setDefault: (route, answer) => {
      defaults[route] = answer;
    },
    lock: () => {
      locked = true;
    },
    close: () => new Promise<void>(resolve => {
      for (const res of open) {
        res.destroy();
      }
      server.close(() => resolve());
    }),
  };
}

if (require.main === module) {
  const flag = process.argv.indexOf("--port");
  const port = flag >= 0 ? Number(process.argv[flag + 1]) : 5055;
  startFlStub(port)
    .then(stub => console.log(`ForeverLearning stub on ${stub.url}`))
    .catch(e => {
      console.error(e);
      process.exit(1);
    });
}
