import * as fs from "fs";
import * as path from "path";

import { ChatTurnError } from "../codes";
import { CollectedTurn, Dispatcher, FlRequestError, createFlClient, isRefusal } from "./client";
import { DeliveryFailure, RequestInProgress, SessionRefused } from "./errors";

const fixtures = path.join(__dirname, "__fixtures__");
const read = (rel: string) => fs.readFileSync(path.join(fixtures, rel), "utf8");

interface Call { url: string; init: RequestInit }

const sse = (text: string) => new Response(text, { status: 200, headers: { "Content-Type": "text/event-stream" } });
const json = (body: string, status = 200) => new Response(body, { status, headers: { "Content-Type": "application/json" } });

const setup = (answer: (call: Call) => Promise<Response> | Response,
               opts: { chatTimeoutMs?: number; requestTimeoutMs?: number; memory?: { apiKey: string; assignmentId: string };
                       freshDispatcher?: () => Dispatcher } = {},
               ) => {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const call = { url, init };
    calls.push(call);
    return answer(call);
  }) as unknown as typeof fetch;
  const client = createFlClient({
    baseUrl: "https://fl.test/", assignmentId: "asg_1", apiKey: "key_1", fetchImpl, ...opts,
  });
  return { client, calls };
};

const headersOf = (call: Call) => call.init.headers as Record<string, string>;
const chat = (client: ReturnType<typeof createFlClient>, ids: string[] = [], opts?: { timeoutMs?: number }) =>
  client.chat("ap-learner", "key-1", "{\"prompt\":\"hi\"}", async id => { ids.push(id); }, opts) as Promise<CollectedTurn>;

const hangs = ({ init }: Call) => new Promise<Response>((_, reject) => {
  init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
});

// The recorded normal reply with its events edited: blocks are separated by a blank line.
const reply = read("replays/hosted-new-http-1.sse");
const blocks = reply.split("\n\n").filter(b => b.trim() !== "");
const isType = (block: string, type: string) => block.includes(`{"type":"${type}"`);
const replyWith = (edit: (bs: string[]) => string[]) => edit(blocks).join("\n\n") + "\n\n";

const caught = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as any;
  }
  throw new Error("expected a rejection");
};

describe("chat", () => {
  it("collects a normal reply and sends the saved body and headers", async () => {
    const { client, calls } = setup(() => sse(read("replays/hosted-new-http-1.sse")));
    const ids: string[] = [];
    const turn = await chat(client, ids);
    expect(turn.requestId).toMatch(/^req_2f4e/);
    expect((turn.packet as any).disposition).toBe("reply");
    expect(turn.sessionEnded).toBe(false);
    expect(ids).toEqual([turn.requestId]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://fl.test/v1/chat");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.body).toBe("{\"prompt\":\"hi\"}");
    expect(headersOf(calls[0])).toMatchObject({
      "Authorization": "Bearer key_1",
      "X-Assignment-Id": "asg_1",
      "X-User-Id": "ap-learner",
      "FL-API-Version": "2026-12-01",
      "Idempotency-Key": "key-1",
      "Accept": "application/json, text/event-stream",
    });
  });

  it("collects a no_reply", async () => {
    const { client } = setup(() => sse(read("replays/local-v3-no-reply.sse")));
    expect(((await chat(client)).packet as any).disposition).toBe("no_reply");
  });

  it("marks session_ended", async () => {
    const { client } = setup(() => sse(read("replays/hosted-end-http-0.sse")));
    expect((await chat(client)).sessionEnded).toBe(true);
  });

  it("maps an error event to its state with the metadata's request id", async () => {
    const { client } = setup(() => sse(read("replays/injected-post-publication-error.sse")));
    const e = await caught(chat(client));
    expect(e).toBeInstanceOf(DeliveryFailure);
    expect(e).toMatchObject({ state: "unknown", code: "DEVELOPER_UNAVAILABLE", requestId: "synthetic-error-request" });
  });

  it("makes a body cut after metadata unknown, keeping the request id", async () => {
    const text = read("replays/hosted-new-http-1.sse");
    const metadata = text.slice(0, text.indexOf("\n\n") + 2);
    let pulls = 0;
    const { client } = setup(() => new Response(new ReadableStream({
      pull(controller) {
        if (pulls++ === 0) {
          controller.enqueue(new TextEncoder().encode(metadata));
        } else {
          controller.error(new Error("terminated"));
        }
      },
    }), { status: 200 }));
    const ids: string[] = [];
    const e = await caught(chat(client, ids));
    expect(e).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED" });
    expect(e.requestId).toMatch(/^req_2f4e/);
    expect(ids).toEqual([e.requestId]);
  });

  it("makes a stream that ends without its receipts unknown", async () => {
    const text = read("replays/hosted-new-http-1.sse");
    const cut = text.slice(0, text.indexOf("{\"type\":\"quest_receipt\"") - "data: ".length);
    const { client } = setup(() => sse(cut));
    expect(await caught(chat(client))).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED" });
  });

  it("accepts the recorded reply rebuilt from its blocks", async () => {
    const { client } = setup(() => sse(replyWith(bs => bs)));
    expect((await chat(client)).requestId).toMatch(/^req_2f4e/);
  });

  it.each(["display_complete", "safety_status", "quest_receipt", "done"])(
    "makes a stream missing only %s unknown, keeping the request id", async type => {
      expect(blocks.filter(b => isType(b, type))).toHaveLength(1);
      const { client } = setup(() => sse(replyWith(bs => bs.filter(b => !isType(b, type)))));
      const e = await caught(chat(client));
      expect(e).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED" });
      expect(e.requestId).toMatch(/^req_2f4e/);
    });

  it("makes a stream with no metadata unknown", async () => {
    const ids: string[] = [];
    const { client } = setup(() => sse(replyWith(bs => bs.filter(b => !isType(b, "metadata")))));
    expect(await caught(chat(client, ids))).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED", requestId: undefined });
    expect(ids).toEqual([]);
  });

  it("makes a stream with two display parts unknown", async () => {
    const { client } = setup(() => sse(replyWith(bs => bs.flatMap(b => isType(b, "content") ? [b, b] : [b]))));
    expect(await caught(chat(client))).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED" });
  });

  it("makes a complete reply whose display is not JSON failed RESPONSE_INVALID", async () => {
    const notJson = "data: {\"type\":\"content\",\"part\":\"display\",\"text\":\"not json\"}";
    const { client } = setup(() => sse(replyWith(bs => bs.map(b => isType(b, "content") ? notJson : b))));
    expect(await caught(chat(client))).toMatchObject({ state: "failed", code: "RESPONSE_INVALID" });
  });

  it("leaves an error event's DEVELOPER_OPERATION_REFUSED to the session check", async () => {
    const error = "data: {\"type\":\"error\",\"code\":\"DEVELOPER_OPERATION_REFUSED\"}";
    const { client } = setup(() => sse(replyWith(bs => [bs[0], error])));
    const e = await caught(chat(client));
    expect(e).toBeInstanceOf(SessionRefused);
    expect(e.requestId).toMatch(/^req_2f4e/);
  });

  it("makes a fetch that fails outright unknown", async () => {
    const { client } = setup(() => { throw new TypeError("fetch failed"); });
    expect(await caught(chat(client))).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED", requestId: undefined });
  });

  it("times out a fetch that never resolves as unknown", async () => {
    const { client } = setup(hangs, { chatTimeoutMs: 50 });
    expect(await caught(chat(client))).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED", requestId: undefined });
  });

  it.each([
    ["synthetic/refusal-409-request-failed.json", 409, "retryable", "REQUEST_FAILED"],
    ["synthetic/refusal-422-idempotency-key-reused.json", 422, "blocked", "IDEMPOTENCY_KEY_REUSED"],
    ["synthetic/refusal-429-capacity-limit.json", 429, "retryable", "DEVELOPER_CAPACITY_LIMIT"],
    ["synthetic/refusal-503-unavailable.json", 503, "unknown", "DEVELOPER_UNAVAILABLE"],
  ] as Array<[string, number, string, string]>)("maps the refusal %s", async (file, status, state, code) => {
    const { client } = setup(() => json(read(file), status));
    expect(await caught(chat(client))).toMatchObject({ state, code, requestId: `req_synthetic_${code.toLowerCase()}` });
  });

  it.each([
    ["synthetic/refusal-409-request-in-progress.json", "REQUEST_IN_PROGRESS"],
    ["synthetic/refusal-409-developer-request-in-progress.json", "DEVELOPER_REQUEST_IN_PROGRESS"],
  ])("answers the in-progress refusal %s as RequestInProgress, before the refusal table", async (file, code) => {
    const { client } = setup(() => json(read(file), 409));
    const e = await caught(chat(client));
    expect(e).toBeInstanceOf(RequestInProgress);
    expect(e).toMatchObject({ code });
  });

  it("marks a refusal at the door", async () => {
    const door = setup(() => json(read("synthetic/refusal-429-capacity-limit.json"), 429));
    expect(await caught(chat(door.client))).toMatchObject({ atDoor: true });
  });

  it("maps the 400 context refusal to failed and logs its field and issue", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const { client } = setup(() => json(read("probes/refusal-400-context.json"), 400));
    expect(await caught(chat(client))).toMatchObject({ state: "failed", code: "DEVELOPER_INVALID_REQUEST" });
    expect(warn.mock.calls.some(c => String(c[0]).includes("field=context") && String(c[0]).includes("issue=invalid_value")))
      .toBe(true);
    warn.mockRestore();
  });

  it("leaves the probe's 403 to the session check", async () => {
    const { client } = setup(() => json(read("probes/refusal-403.json"), 403));
    const e = await caught(chat(client));
    expect(e).toBeInstanceOf(SessionRefused);
    expect(e.requestId).toBe("cd48f106-c5c1-472d-8454-4d619cc793f4");
  });
});

describe("the other requests", () => {
  it("prepares a session with an idempotency key", async () => {
    const { client, calls } = setup(() => json(read("replays/hosted-new-http-0.response.json")));
    expect(await client.prepare("ap-learner", "prep-1", { posture: "guided" }))
      .toEqual({ sessionId: "fdb6bc14-0af3-4659-acfd-f3ee5530e3a3", status: "prepared",
        contentRelease: "ap-learn-contract-sanity-20261203", expiresAt: undefined });
    expect(calls[0].url).toBe("https://fl.test/v1/quest/sessions");
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ setup: { posture: "guided" } });
    expect(headersOf(calls[0])["Idempotency-Key"]).toBe("prep-1");
  });

  it("reads a prepared session's expiry", async () => {
    const answer = { ...JSON.parse(read("replays/hosted-new-http-0.response.json")), expires_at: "2027-01-15T00:00:00Z" };
    const { client } = setup(() => json(JSON.stringify(answer)));
    expect((await client.prepare("ap-learner", "prep-1", {})).expiresAt).toBe("2027-01-15T00:00:00Z");
  });

  it.each(["end", "discard"] as const)("sends %s with its operation id and no idempotency key", async op => {
    const { client, calls } = setup(() => json(read("synthetic/close-pending.json")));
    expect(await client[op]("ap-learner", "s 1", "op-1")).toBe("pending");
    expect(calls[0].url).toBe(`https://fl.test/v1/sessions/s%201/${op}`);
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ operation_id: "op-1" });
    expect(headersOf(calls[0])["Idempotency-Key"]).toBeUndefined();
    expect(headersOf(calls[0])["X-User-Id"]).toBe("ap-learner");
  });

  it.each([
    ["synthetic/close-completed.json", "completed", 200],
    ["probes/refusal-403.json", "refused", 403],
    ["synthetic/refusal-409-request-in-progress.json", "in_progress", 409],
  ] as Array<[string, string, number]>)("answers a close of %s as %s", async (file, result, status) => {
    const { client } = setup(() => json(read(file), status));
    expect(await client.discard("ap-learner", "s1", "op-1")).toBe(result);
  });

  const endStream = (text: string) =>
    new Response(text, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });

  it.each(["replays/hosted-end-http-0.sse", "replays/hosted-replay-end-http-0.sse"])(
    "reads the recorded end %s as completed", async file => {
      const { client } = setup(() => endStream(read(file)));
      expect(await client.end("ap-learner", "s1", "op-1")).toBe("completed");
    });

  it("reads an end's stream that closes without its last blank line as completed", async () => {
    const { client } = setup(() => endStream(read("replays/hosted-end-http-0.sse").trimEnd()));
    expect(await client.end("ap-learner", "s1", "op-1")).toBe("completed");
  });

  it.each(["session_ended", "done"])("throws for an end's stream without its %s, so it is sent again", async type => {
    const ended = read("replays/hosted-end-http-0.sse").split("\n\n").filter(b => b.trim() !== "");
    const cut = ended.filter(b => !isType(b, type));
    expect(cut).toHaveLength(ended.length - 1);
    const { client } = setup(() => endStream(cut.join("\n\n") + "\n\n"));
    expect(await caught(client.end("ap-learner", "s1", "op-1"))).toBeInstanceOf(FlRequestError);
  });

  it.each([
    ["a 5xx", () => json(read("synthetic/refusal-503-unavailable.json"), 503)],
    ["no answer", () => { throw new TypeError("fetch failed"); }],
    ["an answer with no status", () => json("{}")],
  ] as Array<[string, () => Response]>)("throws for a close answered with %s, so it is sent again", async (_label, answer) => {
    const { client } = setup(answer);
    expect(await caught(client.end("ap-learner", "s1", "op-1"))).toBeInstanceOf(FlRequestError);
  });

  it("reads the pinned catalog without an idempotency key", async () => {
    const { client, calls } = setup(() => json(read("probes/catalog.json")));
    const catalog = await client.catalog("ap-learner", "s 1");
    expect(catalog.registry.registry_version).toBe("wildfire-20261201-v2");
    expect(calls[0].url).toBe("https://fl.test/v1/activity-player/sessions/s%201/catalog");
    expect(headersOf(calls[0])["Idempotency-Key"]).toBeUndefined();
    expect(headersOf(calls[0])["X-User-Id"]).toBe("ap-learner");
  });

  it("turns a refused prepare or catalog into PROVIDER_ERROR", async () => {
    const { client } = setup(() => json(read("probes/refusal-403.json"), 403));
    expect(await caught(client.prepare("u", "k", {}))).toMatchObject({ code: "PROVIDER_ERROR" });
    expect(await caught(client.catalog("u", "s"))).toBeInstanceOf(ChatTurnError);
  });

  it("times out a request that never answers", async () => {
    const { client } = setup(hangs, { requestTimeoutMs: 50 });
    expect(await caught(client.prepare("u", "k", {}))).toMatchObject({ code: "PROVIDER_ERROR" });
    expect(await caught(client.catalog("u", "s"))).toMatchObject({ code: "PROVIDER_ERROR" });
    expect(await caught(client.delivery("u", "s", {
      request_id: "req_1", component: "message", step_id: "", status: "reserved",
      binding: { page_visit_id: "pv-1", interactive_id: null, basis: null },
    }))).toMatchObject({ code: "PROVIDER_ERROR" });
    expect(await client.sessionStatus("u", "s")).toBe("unanswered");
  });

  it("turns a fetch that fails outright into PROVIDER_ERROR", async () => {
    const { client } = setup(() => { throw new TypeError("fetch failed"); });
    expect(await caught(client.prepare("u", "k", {}))).toMatchObject({ code: "PROVIDER_ERROR" });
  });

  it("refuses a prepared session with no id and a catalog with no activities", async () => {
    expect(await caught(setup(() => json("{}")).client.prepare("u", "k", {}))).toMatchObject({ code: "PROVIDER_ERROR" });
    expect(await caught(setup(() => json("{\"registry\":{}}")).client.catalog("u", "s")))
      .toMatchObject({ code: "PROVIDER_ERROR" });
  });

  it("reads both session statuses, unknown on a refusal and unanswered on a 5xx", async () => {
    const active = setup(() => json(read("probes/status-active.json")));
    expect(await active.client.sessionStatus("u", "s1")).toBe("active");
    expect(active.calls[0].url).toBe("https://fl.test/v1/session/status?session_id=s1");
    expect(await setup(() => json(read("probes/status-closed.json"))).client.sessionStatus("u", "s1")).toBe("closed");
    expect(await setup(() => json(read("probes/refusal-403.json"), 403)).client.sessionStatus("u", "s1")).toBe("unknown");
    expect(await setup(() => json("{}", 503)).client.sessionStatus("u", "s1")).toBe("unanswered");
  });

  it.each([
    ["probes/delivery-reserved.json", true],
    ["probes/delivery-rendered.json", false],
    ["probes/delivery-reserved-after-rendered.json", false],
  ] as Array<[string, boolean]>)("posts a delivery receipt and reads may_present from %s", async (file, mayPresent) => {
    const { client, calls } = setup(() => json(read(file)));
    const request = {
      request_id: "req_1", component: "message", step_id: "", status: "reserved",
      binding: { page_visit_id: "pv-1", interactive_id: null, basis: null },
    };
    expect(await client.delivery("u", "s1", request)).toEqual({ mayPresent });
    expect(calls[0].url).toBe("https://fl.test/v1/activity-player/sessions/s1/delivery");
    expect(JSON.parse(calls[0].init.body as string)).toEqual(request);
    expect(headersOf(calls[0])["Idempotency-Key"]).toBeUndefined();
  });

  it.each([
    ["a body cut short", "{\"may_pres"],
    ["no may_present", "{}"],
  ])("retries a delivery answered 200 with %s", async (_, body) => {
    const { client } = setup(() => json(body));
    const error = await caught(client.delivery("u", "s1", {
      request_id: "req_1", component: "message", step_id: "", status: "reserved",
      binding: { page_visit_id: "pv-1", interactive_id: null, basis: null },
    }));
    expect(error).toBeInstanceOf(FlRequestError);
    expect(error.status).toBeUndefined();
    expect(isRefusal(error)).toBe(false);
  });

  it.each([
    [400, true], [403, true], [422, true], [408, false], [429, false], [500, false], [503, false],
  ] as Array<[number, boolean]>)("counts a delivery answered %i as a refusal: %s", async (status, refused) => {
    const { client } = setup(() => json("{}", status));
    const error = await caught(client.delivery("u", "s1", {
      request_id: "req_1", component: "message", step_id: "", status: "reserved",
      binding: { page_visit_id: "pv-1", interactive_id: null, basis: null },
    }));
    expect(error).toBeInstanceOf(FlRequestError);
    expect(error).toMatchObject({ code: "PROVIDER_ERROR", status });
    expect(isRefusal(error)).toBe(refused);
  });

  it("does not count a timeout or a failed fetch as a refusal", async () => {
    const timedOut = await caught(setup(hangs, { requestTimeoutMs: 50 }).client.catalog("u", "s"));
    const failed = await caught(setup(() => { throw new TypeError("fetch failed"); }).client.catalog("u", "s"));
    expect([timedOut, failed].map(e => [e instanceof FlRequestError, e.status, isRefusal(e)]))
      .toEqual([[true, undefined, false], [true, undefined, false]]);
  });
});

describe("a second try of a call that got no answer", () => {
  const catalogJson = read("probes/catalog.json");
  // Answers the calls in turn: "hang" never answers, "fail" throws as a network error does, a status a JSON error.
  const inTurn = (...answers: Array<"hang" | "fail" | number | (() => Response)>) => {
    let n = 0;
    return (call: Call) => {
      const a = answers[Math.min(n++, answers.length - 1)];
      if (a === "hang") {
        return hangs(call);
      }
      if (a === "fail") {
        throw new TypeError("fetch failed");
      }
      return typeof a === "number" ? json("{\"code\":\"UNAVAILABLE\"}", a) : a();
    };
  };
  const fresh = () => {
    const made: Array<{ destroyed: boolean }> = [];
    const freshDispatcher = () => {
      const d = { destroyed: false, destroy: async () => { d.destroyed = true; } };
      made.push(d);
      return d;
    };
    return { made, freshDispatcher };
  };
  const later = () => Date.now() + 60_000;
  const warns = () => jest.spyOn(console, "warn").mockImplementation(() => undefined);
  afterEach(() => jest.restoreAllMocks());

  it("reads the catalog on the second try after a timeout, on a dispatcher of its own that is destroyed", async () => {
    warns();
    const d = fresh();
    const { client, calls } = setup(inTurn("hang", () => json(catalogJson)), { requestTimeoutMs: 50, freshDispatcher: d.freshDispatcher });

    const catalog = await client.catalog("u", "s", { retryUntil: later() });

    expect(Array.isArray(catalog.registry.activities)).toBe(true);
    expect(calls).toHaveLength(2);
    expect((calls[0].init as any).dispatcher).toBeUndefined();
    expect(d.made).toHaveLength(1);
    expect((calls[1].init as any).dispatcher).toBe(d.made[0]);
    expect(d.made[0].destroyed).toBe(true);
  });

  it("gives the error of a call with no second try when both tries time out", async () => {
    warns();
    const once = await caught(setup(hangs, { requestTimeoutMs: 50 }).client.catalog("u", "s"));
    const { client, calls } = setup(hangs, { requestTimeoutMs: 50 });

    const twice = await caught(client.catalog("u", "s", { retryUntil: later() }));

    expect(calls).toHaveLength(2);
    expect(twice).toBeInstanceOf(FlRequestError);
    expect([twice.code, twice.status, twice.message]).toEqual([once.code, once.status, once.message]);
  });

  it("repeats a prepare that got no answer under the same idempotency key and body", async () => {
    warns();
    const { client, calls } = setup(inTurn("fail", () => json(read("replays/hosted-new-http-0.response.json"))));

    expect((await client.prepare("u", "prep-1", { posture: "guided" }, { retryUntil: later() })).sessionId)
      .toBe("fdb6bc14-0af3-4659-acfd-f3ee5530e3a3");

    expect(calls.map(c => [headersOf(c)["Idempotency-Key"], c.init.body]))
      .toEqual([["prep-1", "{\"setup\":{\"posture\":\"guided\"}}"], ["prep-1", "{\"setup\":{\"posture\":\"guided\"}}"]]);
  });

  it("checks a session's status again after a network error", async () => {
    warns();
    const { client, calls } = setup(inTurn("fail", () => json(read("probes/status-closed.json"))));
    expect(await client.sessionStatus("u", "s1", { retryUntil: later() })).toBe("closed");
    expect(calls).toHaveLength(2);
  });

  it("makes no second try without a retryUntil, or when the try could not end by it", async () => {
    const without = setup(inTurn("fail", () => json(catalogJson)));
    expect(await caught(without.client.catalog("u", "s"))).toMatchObject({ code: "PROVIDER_ERROR" });
    expect(without.calls).toHaveLength(1);

    const late = setup(inTurn("fail", () => json(catalogJson)), { requestTimeoutMs: 1_000 });
    expect(await caught(late.client.catalog("u", "s", { retryUntil: Date.now() + 900 }))).toMatchObject({ code: "PROVIDER_ERROR" });
    expect(late.calls).toHaveLength(1);
  });

  it("makes no second try after an answer, a 5xx included", async () => {
    const { client, calls } = setup(inTurn(503, () => json(catalogJson)));
    expect(await caught(client.catalog("u", "s", { retryUntil: later() }))).toMatchObject({ status: 503 });
    expect(calls).toHaveLength(1);
  });

  it("never tries a chat twice", async () => {
    const { client, calls } = setup(inTurn("fail", () => sse(read("replays/hosted-new-http-1.sse"))));
    expect(await caught(chat(client))).toBeInstanceOf(DeliveryFailure);
    expect(calls).toHaveLength(1);
  });
});

describe("event-turn requests", () => {
  const receipt = read("probes/opportunity-receipt-suppressed.json");
  const committed = (over: Record<string, unknown> = {}, parts?: unknown[]) => json(JSON.stringify({
    status: "committed", request_id: "req_1", session_id: "s1",
    result: {
      parts: parts ?? [{ part: "conversation", text: "hi" }, { part: "display", text: "{\"disposition\":\"no_reply\"}" }],
      safety_status: "clear", stop_reason: "end_turn", session_ended: true, commercial: {},
    },
    ...over,
  }));

  it("aborts a chat that never answers after its own timeout", async () => {
    const { client } = setup(hangs, { chatTimeoutMs: 60_000 });
    const started = Date.now();
    const e = await caught(chat(client, [], { timeoutMs: 100 }));
    expect(e).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED", noAnswer: true });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("never lets a chat's own timeout outlast the client's chat timeout", async () => {
    const { client } = setup(hangs, { chatTimeoutMs: 100 });
    const started = Date.now();
    const e = await caught(chat(client, [], { timeoutMs: 60_000 }));
    expect(e).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED", noAnswer: true });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("returns an opportunity receipt answered as JSON", async () => {
    const { client } = setup(() => json(receipt));
    expect(await client.chat("u", "k", "{}", async () => undefined)).toEqual({ opportunity: JSON.parse(receipt) });
  });

  it("treats a JSON answer that is not a valid receipt as unconfirmed", async () => {
    const { client } = setup(() => json(JSON.stringify({ ...JSON.parse(receipt), status: "maybe" })));
    expect(await caught(chat(client))).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED" });
  });

  it("names the request from X-Request-Id before the stream, and from a metadata id that differs", async () => {
    const dropped = new Response(new ReadableStream({
      start(c) {
        c.error(new Error("dropped"));
      },
    }), { status: 200, headers: { "Content-Type": "text/event-stream", "X-Request-Id": "req_header" } });
    const ids: string[] = [];
    expect(await caught(setup(() => dropped).client.chat("u", "k", "{}", async id => { ids.push(id); })))
      .toMatchObject({ state: "unknown", requestId: "req_header" });
    expect(ids).toEqual(["req_header"]);

    const other: string[] = [];
    const withHeader = new Response(reply, { status: 200, headers: { "Content-Type": "text/event-stream", "X-Request-Id": "req_header" } });
    const turn = await setup(() => withHeader).client.chat("u", "k", "{}", async id => { other.push(id); }) as CollectedTurn;
    expect(other).toEqual(["req_header", turn.requestId]);
    expect(turn.requestId).toMatch(/^req_2f4e/);
  });

  it("names the request from X-Request-Id on a 2xx stream answer with no body", async () => {
    const empty = new Response(null, { status: 200, headers: { "Content-Type": "text/event-stream", "X-Request-Id": "req_header" } });
    expect(empty.body).toBeNull();
    expect(await caught(setup(() => empty).client.chat("u", "k", "{}", async () => undefined)))
      .toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED", requestId: "req_header" });
  });

  it("posts a recover with the request id and no idempotency key", async () => {
    const { client, calls } = setup(() => json(JSON.stringify({ ...JSON.parse(receipt), status: "committed" })));
    expect(await client.recover("ap-learner", "s 1", "req_9")).toEqual({ status: "committed" });
    expect(calls[0].url).toBe("https://fl.test/v1/activity-player/sessions/s%201/recover");
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ request_id: "req_9" });
    expect(headersOf(calls[0])["Idempotency-Key"]).toBeUndefined();
  });

  it("returns a suppressed recover's receipt, and refuses one without a status", async () => {
    expect(await setup(() => json(receipt)).client.recover("u", "s", "r"))
      .toEqual({ status: "suppressed", receipt: JSON.parse(receipt) });
    expect(await caught(setup(() => json("{}")).client.recover("u", "s", "r"))).toBeInstanceOf(FlRequestError);
  });

  it("reads a committed request result by GET, with no key and no body", async () => {
    const { client, calls } = setup(() => committed());
    expect(await client.requestResult("ap-learner", "req_1")).toEqual({
      requestId: "req_1", packet: { disposition: "no_reply" }, sessionEnded: true,
    });
    expect(calls[0].url).toBe("https://fl.test/v1/requests/req_1");
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].init.body).toBeUndefined();
    expect(headersOf(calls[0])["Idempotency-Key"]).toBeUndefined();
  });

  it("reads the captured committed result of a probe's request", async () => {
    const capture = JSON.parse(read("probes/request-committed.json"));
    const display = capture.result.parts.find((p: any) => p.part === "display").text;

    const result = await setup(() => json(read("probes/request-committed.json"))).client.requestResult("u", capture.request_id);

    expect(result).toEqual({
      requestId: capture.request_id, packet: JSON.parse(display), sessionEnded: capture.result.session_ended,
    });
  });

  it.each([
    ["in_progress", () => json(JSON.stringify({ status: "in_progress", request_id: "req_1", session_id: "s1" }))],
    ["unavailable", () => json(JSON.stringify({ status: "unavailable", request_id: "req_1", session_id: "s1" }))],
    ["two display parts", () => committed({}, [{ part: "display", text: "{}" }, { part: "display", text: "{}" }])],
    ["another request's result", () => committed({ request_id: "req_2" })],
  ] as Array<[string, () => Response]>)("treats a result that is %s as unconfirmed", async (_label, answer) => {
    expect(await caught(setup(answer).client.requestResult("u", "req_1")))
      .toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED", requestId: "req_1" });
  });

  it("gives a broken display packet as RESPONSE_INVALID and a refusal through the refusal table", async () => {
    expect(await caught(setup(() => committed({}, [{ part: "display", text: "{not json" }])).client.requestResult("u", "req_1")))
      .toMatchObject({ state: "failed", code: "RESPONSE_INVALID" });
    expect(await caught(setup(() => json(read("probes/refusal-400-context.json"), 400)).client.requestResult("u", "req_1")))
      .toMatchObject({ state: "failed", requestId: "req_1" });
  });

  it("cuts a request result short at its own timeout", async () => {
    const { client } = setup(hangs, { requestTimeoutMs: 60_000 });
    expect(await caught(client.requestResult("u", "req_1", { timeoutMs: 100 })))
      .toMatchObject({ state: "unknown", requestId: "req_1" });
  });
});

describe("uploadEvents", () => {
  afterEach(() => jest.restoreAllMocks());
  const MEMORY = { apiKey: "memory_key_1", assignmentId: "asg_memory" };
  const example = JSON.parse(read("attention/ap-example-attention-01-open-activity.json"));
  const bytes = JSON.stringify(example.request.body);

  it("sends the body as given on the Memory key and assignment, with exactly the upload's headers", async () => {
    const { client, calls } = setup(() => json(JSON.stringify(example.receipt.body), 202), { memory: MEMORY });

    const answer = await client.uploadEvents("ap-learner", "b1:k1", bytes);

    expect(answer).toEqual({ status: 202, body: example.receipt.body });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://fl.test/v1/attention/events");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.body).toBe(bytes);
    expect(headersOf(calls[0])).toEqual({
      "Authorization": "Bearer memory_key_1", "X-Assignment-Id": "asg_memory", "X-User-Id": "ap-learner",
      "FL-API-Version": example.request.headers["FL-API-Version"], "Idempotency-Key": "b1:k1",
      "Content-Type": "application/json",
    });
  });

  it("returns a 429's Retry-After in seconds", async () => {
    const { client } = setup(() => new Response("{\"error\":true}", { status: 429, headers: { "Retry-After": "12" } }),
      { memory: MEMORY });

    expect(await client.uploadEvents("u", "k", bytes)).toEqual({ status: 429, body: { error: true }, retryAfterSeconds: 12 });
  });

  it("returns a refusal with no body as its status", async () => {
    const { client } = setup(() => new Response("", { status: 503 }), { memory: MEMORY });

    expect(await client.uploadEvents("u", "k", bytes)).toEqual({ status: 503, body: undefined });
  });

  it("throws after its timeout when no answer comes, logging no header", async () => {
    const log = jest.spyOn(console, "log");
    const warn = jest.spyOn(console, "warn");
    const { client } = setup(hangs, { memory: MEMORY, requestTimeoutMs: 100 });

    const e = await caught(client.uploadEvents("u", "k", bytes));

    expect(e).toBeInstanceOf(FlRequestError);
    expect(e.status).toBeUndefined();
    const logged = JSON.stringify([...log.mock.calls, ...warn.mock.calls, e.message]);
    expect(logged).not.toContain("memory_key_1");
  });

  it("ends the call at the timeout it is given when that is the shorter", async () => {
    const { client } = setup(hangs, { memory: MEMORY, requestTimeoutMs: 10_000 });
    const begun = Date.now();

    expect(await caught(client.uploadEvents("u", "k", bytes, 50))).toBeInstanceOf(FlRequestError);
    expect(Date.now() - begun).toBeLessThan(1_000);
  });

  it.each<[string, { apiKey: string; assignmentId: string } | undefined]>([
    ["no Memory config", undefined],
    ["an empty key", { apiKey: "", assignmentId: "asg_memory" }],
    ["an empty assignment", { apiKey: "memory_key_1", assignmentId: "" }],
  ])("throws without a call given %s", async (_, memory) => {
    const { client, calls } = setup(() => json("{}", 202), { memory });

    expect(await caught(client.uploadEvents("u", "k", bytes))).toBeInstanceOf(FlRequestError);
    expect(calls).toHaveLength(0);
  });
});
