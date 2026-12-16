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
  | { json: string; status?: number; delayMs?: number }
  | { cutAfter: "metadata"; sse?: string; delayMs?: number }
  | { hang: true };

export type Route = "prepare" | "chat" | "catalog" | "status" | "delivery" | "end" | "discard";

export interface RecordedRequest {
  route: Route | "unknown";
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  start: number;
  end?: number;
}

const DEFAULTS: Record<Route, Answer> = {
  prepare: { json: "replays/hosted-new-http-0.response.json" },
  chat: { sse: "replays/hosted-new-http-1.sse" },
  catalog: { json: "probes/catalog.json" },
  status: { json: "probes/status-active.json" },
  delivery: { json: "probes/delivery-reserved.json" },
  end: { json: "synthetic/close-completed.json" },
  discard: { json: "synthetic/close-completed.json" },
};

const routeOf = (method: string, url: string): Route | "unknown" => {
  const p = url.split("?")[0];
  if (method === "POST" && p === "/v1/quest/sessions") {
    return "prepare";
  }
  if (method === "POST" && p === "/v1/chat") {
    return "chat";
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
  const close = /^\/v1\/sessions\/[^/]+\/(end|discard)$/.exec(p);
  if (method === "POST" && close) {
    return close[1] as "end" | "discard";
  }
  return "unknown";
};

const read = (rel: string) => fs.readFileSync(path.join(FIXTURES, rel), "utf8");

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

export interface FlStub {
  url: string;
  requests: RecordedRequest[];
  // Answers queued per route, used in order; a route with none left gives its default.
  script(route: Route, ...answers: Answer[]): void;
  // Replaces a route's default answer.
  setDefault(route: Route, answer: Answer): void;
  close(): Promise<void>;
}

export async function startFlStub(port = 0): Promise<FlStub> {
  const queues = new Map<Route, Answer[]>();
  const defaults = { ...DEFAULTS };
  const requests: RecordedRequest[] = [];
  // Prepares answer one session per Idempotency-Key, as ForeverLearning does.
  const sessionForKey = new Map<string, string>();
  const open = new Set<http.ServerResponse>();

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
      const answer = queues.get(route)?.shift() ?? defaults[route];
      if ("hang" in answer) {
        return;
      }
      if (answer.delayMs) {
        await sleep(answer.delayMs);
      }
      if ("json" in answer) {
        let body = read(answer.json);
        if (route === "prepare" && (answer.status ?? 200) < 300) {
          const key = String(req.headers["idempotency-key"] ?? "");
          const parsed = JSON.parse(body);
          if (!sessionForKey.has(key)) {
            sessionForKey.set(key, sessionForKey.size === 0 ? parsed.session_id : `stub-session-${sessionForKey.size}`);
          }
          body = JSON.stringify({ ...parsed, session_id: sessionForKey.get(key) });
        }
        res.writeHead(answer.status ?? 200, { "Content-Type": "application/json" }).end(body);
        return;
      }
      const sse = "sseText" in answer ? answer.sseText : acceptSent(read(answer.sse ?? "replays/hosted-new-http-1.sse"), recorded.body);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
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
