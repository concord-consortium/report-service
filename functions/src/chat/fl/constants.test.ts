import { FETCH_TIMEOUT_MS } from "../fetch-activity";
import {
  AP_REPLY_TIMEOUT_MS, CHAT_FUNCTION_TIMEOUT_S, FL_CHAT_TIMEOUT_MS, FL_LEASE_WAIT_MS, FL_TURN_BUDGET_MS,
  STALE_LOCK_MS,
} from "./constants";

describe("the timeout chain", () => {
  it("adds the activity fetch's own timeout to the turn budget", () => {
    expect(FETCH_TIMEOUT_MS).toBe(8_000);
  });

  it("ends a turn inside AP's wait", () => {
    expect(FL_CHAT_TIMEOUT_MS).toBeLessThan(FL_TURN_BUDGET_MS);
    expect(FL_TURN_BUDGET_MS).toBeLessThan(AP_REPLY_TIMEOUT_MS);
  });

  it("lets a turn that never waits start its chat before the lease deadline", () => {
    expect(FL_TURN_BUDGET_MS - FL_CHAT_TIMEOUT_MS).toBeLessThan(FL_LEASE_WAIT_MS);
  });

  it("ends a chat started at the lease deadline inside AP's wait", () => {
    expect(FL_LEASE_WAIT_MS + FL_CHAT_TIMEOUT_MS).toBeLessThan(AP_REPLY_TIMEOUT_MS);
  });

  it("keeps the turn below the function timeout, and that below the stale-lock window", () => {
    expect(FL_TURN_BUDGET_MS).toBeLessThan(CHAT_FUNCTION_TIMEOUT_S * 1000);
    expect(CHAT_FUNCTION_TIMEOUT_S * 1000).toBeLessThan(STALE_LOCK_MS);
  });
});
