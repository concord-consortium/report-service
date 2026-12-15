import { DeliveryFailure, SessionRefused, refusalFailure, streamFailure, unconfirmed } from "./errors";

const failure = (status: number, code?: string) => refusalFailure(status, code, "req_1");

describe("refusalFailure", () => {
  it.each([
    [403, "DEVELOPER_POLICY_BLOCKED", "failed"],
    [400, "DEVELOPER_INVALID_REQUEST", "failed"],
    [403, "DEVELOPER_WORKLOAD_REVIEW_REQUIRED", "retryable"],
    [409, "REQUEST_FAILED", "retryable"],
    [409, "REQUEST_IN_PROGRESS", "unknown"],
    [503, "DEVELOPER_UNAVAILABLE", "unknown"],
    [503, "DEVELOPER_WORKSPACE_NOT_READY", "retryable"],
    [429, "DEVELOPER_MISUSE_COOLDOWN", "retryable"],
    [403, "DEVELOPER_MISUSE_REVIEW_REQUIRED", "retryable"],
    [402, "DEVELOPER_BALANCE_EXHAUSTED", "retryable"],
    [402, "KEY_BUDGET_EXHAUSTED", "retryable"],
    [422, "IDEMPOTENCY_KEY_REUSED", "blocked"],
    [400, "SOMETHING_ELSE", "retryable"],
    [429, "DEVELOPER_CAPACITY_LIMIT", "retryable"],
    [500, "SOMETHING_ELSE", "unknown"],
  ] as Array<[number, string, string]>)("maps %i %s to %s, keeping the code and request id", (status, code, state) => {
    const f = failure(status, code);
    expect(f).toBeInstanceOf(DeliveryFailure);
    expect(f).toMatchObject({ state, code, requestId: "req_1" });
  });

  it("maps a 500 with no code to unknown HTTP_500", () => {
    expect(failure(500)).toMatchObject({ state: "unknown", code: "HTTP_500" });
  });

  it("maps a 403 with no code to unknown HTTP_403", () => {
    expect(failure(403)).toMatchObject({ state: "unknown", code: "HTTP_403" });
  });

  it("maps a 402 with no code to retryable HTTP_402", () => {
    expect(failure(402)).toMatchObject({ state: "retryable", code: "HTTP_402" });
  });

  it("keeps a 402 whose code is a failed one failed", () => {
    expect(failure(402, "DEVELOPER_POLICY_BLOCKED")).toMatchObject({ state: "failed" });
  });

  it("leaves DEVELOPER_OPERATION_REFUSED to the session check", () => {
    const f = failure(403, "DEVELOPER_OPERATION_REFUSED");
    expect(f).toBeInstanceOf(SessionRefused);
    expect(f.requestId).toBe("req_1");
  });
});

describe("streamFailure", () => {
  it.each([
    ["DEVELOPER_POLICY_BLOCKED", "failed"],
    ["IDEMPOTENCY_KEY_REUSED", "blocked"],
    ["DEVELOPER_UNAVAILABLE", "unknown"],
    ["REQUEST_FAILED", "retryable"],
    ["DEVELOPER_WORKSPACE_NOT_READY", "retryable"],
    ["DEVELOPER_MISUSE_COOLDOWN", "retryable"],
    ["DEVELOPER_MISUSE_REVIEW_REQUIRED", "retryable"],
  ] as Array<[string, string]>)("keeps %s's state, %s", (code, state) => {
    expect(streamFailure(code, "req_1")).toMatchObject({ state, code, requestId: "req_1" });
  });

  it("leaves DEVELOPER_OPERATION_REFUSED to the session check", () => {
    const f = streamFailure("DEVELOPER_OPERATION_REFUSED", "req_1");
    expect(f).toBeInstanceOf(SessionRefused);
    expect(f.requestId).toBe("req_1");
  });

  it("makes any other code unconfirmed", () => {
    expect(streamFailure("SOMETHING_ELSE", "req_1"))
      .toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED", requestId: "req_1" });
    expect(streamFailure(undefined)).toMatchObject({ code: "DELIVERY_UNCONFIRMED" });
  });
});

describe("unconfirmed", () => {
  it("is unknown DELIVERY_UNCONFIRMED", () => {
    expect(unconfirmed("req_2")).toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED", requestId: "req_2" });
  });
});
