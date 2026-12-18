import { betweenTurnActivity, newBuffer } from "./activity-buffer";
import { ChatAnswer, FlClient, FlRequestError } from "./client";
import { DeliveryFailure, RequestInProgress, refusalFailure, unconfirmed } from "./errors";
import { CheckResult, EventCheck, Leased, check, checkFromRequest, recheckWait, release } from "./event-recovery";
import { buildContext } from "./packet";
import receiptSchema from "./schemas/ap.opportunity-receipt.v1.schema.json";
import { catalogFixture, loadActivity, pageOf } from "./test-activity";

const activity = loadActivity(14384);
const page = pageOf(activity, 164319);

const bodyWith = (trigger: Record<string, unknown>, interactiveContext: unknown) => JSON.stringify({
  session_id: "s1",
  prompt: "",
  context: buildContext({
    catalog: catalogFixture(),
    activity,
    page,
    doc: { activityId: "14384", pageId: "164319", pageVisitId: "pv-9", activityUrl: "" },
    lessonId: "https://authoring.concord.org/api/v1/activities/14384.json",
    trace: { clientRequestId: "req-1", investigationId: "inv-1", turn: 2 },
    between: betweenTurnActivity({ ...newBuffer(), captureEpoch: "epoch-1" }),
    trigger: trigger as any,
    interactiveContext: interactiveContext as any,
  }),
});

const WILDFIRE = { interactive_id: "WILDFIRE", kind: "simulation" };
const eventBody = () => bodyWith(
  { kind: "system_event", origin: "activity_player", opportunity_id: "o1", reason: "run_completed" }, WILDFIRE);
const interactiveBody = () => bodyWith(
  { kind: "learner_help", origin: "interactive", target: { interactive_id: "WILDFIRE", target_id: "t1" } }, WILDFIRE);

const T0 = Date.UTC(2026, 11, 16, 12);
const byId = (overrides: Partial<EventCheck> = {}): EventCheck =>
  ({ ...checkFromRequest(eventBody(), "req_1", "s1", T0, "k1", "sources/x/chats/c1"), ...overrides });
const resendForm = (): EventCheck => checkFromRequest(eventBody(), null, "s1", T0, "k1", "sources/x/chats/c1");

const direct = (timeoutMs: number): Leased => call => call(timeoutMs);

const fake = (parts: Partial<FlClient>) => parts as FlClient;

let log: jest.SpyInstance;
let error: jest.SpyInstance;
beforeEach(() => {
  log = jest.spyOn(console, "log").mockImplementation(() => undefined);
  error = jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe("checkFromRequest", () => {
  it("binds an interactive-origin request to its interactive, with the body's page visit", () => {
    expect(checkFromRequest(interactiveBody(), "req_1", "s1", T0, "k1", "c").binding)
      .toEqual({ page_visit_id: "pv-9", interactive_id: "WILDFIRE", basis: null });
  });

  it("binds an event request to no interactive, though its context names one", () => {
    expect(byId().binding).toEqual({ page_visit_id: "pv-9", interactive_id: null, basis: null });
  });

  it("keeps the saved body and key only when the request id was never known", () => {
    expect(byId().resend).toBeUndefined();
    expect(resendForm()).toMatchObject({ requestId: null, resend: { key: "k1", bodyJson: eventBody() },
      conversation: "sources/x/chats/c1", checks: 0, dueAt: T0 + 67_000 });
  });

  it("keeps the record key and the Idempotency-Key the tutor request is marked under", () => {
    expect(checkFromRequest(eventBody(), "req_1", "s1", T0, "k1", "c", "r1:14384")).toMatchObject({ recordKey: "r1:14384", key: "k1" });
    expect(byId().recordKey).toBeUndefined();
  });
});

describe("recheckWait", () => {
  it("waits 67, 193, 251, 317 and again 317 seconds", () => {
    expect([0, 1, 2, 3, 4].map(recheckWait)).toEqual([67_000, 193_000, 251_000, 317_000, 317_000]);
  });
});

describe("check by request id", () => {
  const recovering = (answer: () => Promise<{ status: string }>) => {
    const recover = jest.fn(answer);
    return { recover, client: fake({ recover }) };
  };

  it.each([
    ["committed", "release"],
    ["in_progress", "stay"],
    ["recoverable", "done"],
    ["retired", "done"],
    ["failed", "done"],
    ["suppressed", "done"],
    ["something_new", "done"],
  ])("maps %s to %s", async (status, outcome) => {
    const { recover, client } = recovering(async () => ({ status }));
    const result = await check(client, "ap-1", byId(), direct(5_000));
    expect(result.outcome).toBe(outcome);
    expect(recover).toHaveBeenCalledWith("ap-1", "s1", "req_1", { timeoutMs: 5_000 });
    expect(log.mock.calls[0][0]).toBe(`[fl] event recovery sources/x/chats/c1 session s1 request req_1 `
      + `turn ${new Date(T0).toISOString()}: ${status}`);
  });

  it.each([
    ["no answer", new FlRequestError("timed out")],
    ["a 408", new FlRequestError("x", 408)],
    ["a 429", new FlRequestError("x", 429)],
    ["a 503", new FlRequestError("x", 503)],
  ])("stays on %s", async (_, e) => {
    const { client } = recovering(async () => {
      throw e;
    });
    expect((await check(client, "ap-1", byId(), direct(5_000))).outcome).toBe("stay");
  });

  it("stays on a failure of its own, such as the lease's transaction", async () => {
    const { client } = recovering(async () => {
      throw new Error("ABORTED");
    });
    expect((await check(client, "ap-1", byId(), direct(5_000))).outcome).toBe("stay");
  });

  it("ends on a refusal", async () => {
    const { client } = recovering(async () => {
      throw new FlRequestError("x", 403);
    });
    expect((await check(client, "ap-1", byId(), direct(5_000))).outcome).toBe("done");
  });

  it("names only a suppressed answer suppressed", async () => {
    const suppressed = await check(recovering(async () => ({ status: "suppressed" })).client, "ap-1", byId(), direct(5_000));
    const retired = await check(recovering(async () => ({ status: "retired" })).client, "ap-1", byId(), direct(5_000));
    expect(suppressed).toEqual({ outcome: "done", suppressed: true });
    expect(retired).toEqual({ outcome: "done" });
  });
});

describe("check in its resend form", () => {
  const resending = (answer: () => Promise<ChatAnswer>) => {
    const chat = jest.fn(answer);
    const recover = jest.fn();
    return { chat, recover, client: fake({ chat, recover }) };
  };
  const run = (client: FlClient) => check(client, "ap-1", resendForm(), direct(9_000));

  it("sends the saved body under the saved key and asks no /recover; a stored reply releases its request", async () => {
    const { chat, recover, client } = resending(async () =>
      ({ requestId: "req_7", packet: { disposition: "reply" }, sessionEnded: false }));
    expect(await run(client)).toEqual({ outcome: "release", requestId: "req_7" });
    expect(chat).toHaveBeenCalledWith("ap-1", "k1", eventBody(), expect.any(Function), { timeoutMs: 9_000 });
    expect(recover).not.toHaveBeenCalled();
  });

  const receipts: Array<[string, CheckResult]> = [
    ["suppressed", { outcome: "done", suppressed: true }],
    ["committed", { outcome: "release", requestId: "req_7" }],
    ["in_progress", { outcome: "stay", requestId: "req_7" }],
    ["recoverable", { outcome: "stay", requestId: "req_7" }],
    ["claimed", { outcome: "stay", requestId: "req_7" }],
    ["retired", { outcome: "done" }],
    ["failed", { outcome: "done" }],
    ["unavailable", { outcome: "done" }],
  ];

  it("covers every receipt status the schema lists", () => {
    expect(receipts.map(([status]) => status).sort()).toEqual([...receiptSchema.properties.status.enum].sort());
  });

  it.each(receipts)("answers a %s receipt under the receipt's request id", async (status, result) => {
    expect(await run(resending(async () =>
      ({ opportunity: { request_id: "req_7", status } as any })).client)).toEqual(result);
  });

  it("ends on a stored no_reply", async () => {
    expect(await run(resending(async () =>
      ({ requestId: "req_7", packet: { disposition: "no_reply" }, sessionEnded: false })).client)).toEqual({ outcome: "done" });
  });

  it("releases a stored reply whose display part does not parse", async () => {
    expect(await run(resending(async () => {
      throw new DeliveryFailure("failed", "RESPONSE_INVALID", "req_7");
    }).client)).toEqual({ outcome: "release", requestId: "req_7" });
  });

  it.each<[string, string, Error]>([
    ["REQUEST_IN_PROGRESS", "stay", new RequestInProgress("REQUEST_IN_PROGRESS")],
    ["a stream cut short", "stay", unconfirmed("req_7")],
    ["a 503", "stay", refusalFailure(503, undefined)],
    ["a 429 with a retryable code", "stay", refusalFailure(429, "DEVELOPER_MISUSE_COOLDOWN")],
    ["REQUEST_FAILED", "done", refusalFailure(409, "REQUEST_FAILED")],
    ["DEVELOPER_OPERATION_REFUSED", "done", refusalFailure(403, "DEVELOPER_OPERATION_REFUSED")],
  ])("maps %s to %s", async (_, outcome, e) => {
    expect((await run(resending(async () => {
      throw e;
    }).client)).outcome).toBe(outcome);
  });

  it("moves to /recover under the request id a stream cut short named", async () => {
    expect(await run(resending(async () => {
      throw unconfirmed("req_7");
    }).client)).toEqual({ outcome: "stay", requestId: "req_7" });
  });

  it("stays in its resend form when a refusal at the door names a request", async () => {
    expect(await run(resending(async () => {
      throw refusalFailure(503, undefined, "req_7");
    }).client)).toEqual({ outcome: "stay" });
  });

  it("ends on IDEMPOTENCY_KEY_REUSED, logged as an error", async () => {
    const reused = refusalFailure(422, "IDEMPOTENCY_KEY_REUSED") as DeliveryFailure;
    expect((await run(resending(async () => {
      throw reused;
    }).client)).outcome).toBe("done");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("the resend's key was refused as reused"));
  });
});

describe("release", () => {
  const releasing = (...answers: Array<"ok" | Error>) => {
    const delivery = jest.fn(async () => {
      const next = answers.shift() ?? "ok";
      if (next !== "ok") {
        throw next;
      }
      return { mayPresent: false };
    });
    const requestResult = jest.fn();
    return { delivery, requestResult, client: fake({ delivery, requestResult }) };
  };
  const deadline = () => Date.now() + 60_000;

  it("reports the message reserved then stale, with the same binding and no GET", async () => {
    const { delivery, requestResult, client } = releasing();
    expect(await release(client, "ap-1", byId(), { deadline: deadline() })).toBe("done");
    const binding = { page_visit_id: "pv-9", interactive_id: null, basis: null };
    expect(delivery.mock.calls.map(c => (c as any[])[2])).toEqual([
      { request_id: "req_1", component: "message", step_id: "", status: "reserved", binding },
      { request_id: "req_1", component: "message", step_id: "", status: "stale", binding },
    ]);
    expect(requestResult).not.toHaveBeenCalled();
  });

  it("sends no stale after a 403 on the reservation", async () => {
    const { delivery, client } = releasing(new FlRequestError("x", 403));
    expect(await release(client, "ap-1", byId(), { deadline: deadline() })).toBe("done");
    expect(delivery).toHaveBeenCalledTimes(1);
  });

  it("ends on a 400, logged as an error", async () => {
    const { client } = releasing(new FlRequestError("x", 400));
    expect(await release(client, "ap-1", byId(), { deadline: deadline() })).toBe("done");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("reserved refused as invalid"));
  });

  it.each<[string, Error]>([
    ["unanswered", new FlRequestError("timed out")],
    ["a 503", new FlRequestError("x", 503)],
    ["409 REQUEST_IN_PROGRESS", new FlRequestError("x", 409, "REQUEST_IN_PROGRESS")],
  ])("stays when stale goes %s", async (_, e) => {
    const { client } = releasing("ok", e);
    expect(await release(client, "ap-1", byId(), { deadline: deadline() })).toBe("stay");
  });

  it("stays when the reservation is answered 409 REQUEST_IN_PROGRESS, sending no stale", async () => {
    const { delivery, client } = releasing(new FlRequestError("x", 409, "REQUEST_IN_PROGRESS"));
    expect(await release(client, "ap-1", byId(), { deadline: deadline() })).toBe("stay");
    expect(delivery).toHaveBeenCalledTimes(1);
  });

  it.each([403, 422])("ends on a %s to stale", async status => {
    const { client } = releasing("ok", new FlRequestError("x", status));
    expect(await release(client, "ap-1", byId(), { deadline: deadline() })).toBe("done");
  });

  it("makes no call once the deadline has passed", async () => {
    const { delivery, client } = releasing();
    expect(await release(client, "ap-1", byId(), { deadline: Date.now() - 1 })).toBe("stay");
    expect(delivery).not.toHaveBeenCalled();
  });
});
