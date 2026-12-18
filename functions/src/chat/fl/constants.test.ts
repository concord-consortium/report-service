import * as fs from "fs";
import * as path from "path";

import {
  AP_REPLY_TIMEOUT_MS, CHAT_FUNCTION_TIMEOUT_S, DEAD_RELAY_WINDOW_MS, FL_CHAT_TIMEOUT_MS, FL_DELIVERY_BUDGET_MS, FL_LEASE_WAIT_MS,
  FL_ATTENTION_RETENTION_DAYS_DEFAULT, FL_ATTENTION_WAIT_MS, FL_EVENT_RECHECK_MS, FL_EVENT_TURN_DEADLINE_MS, FL_REQUEST_TIMEOUT_MS, FL_TURN_BUDGET_MS,
  FL_UPLOAD_SPACING_MS, STALE_LOCK_MS,
} from "./constants";

describe("Attention retention", () => {
  it.each([".env.report-service-dev", ".env.report-service-pro"])("%s sets the default's number of days", file => {
    const text = fs.readFileSync(path.join(__dirname, "../../..", file), "utf8");
    const line = text.split(/\r?\n/).find(l => l.startsWith("FL_ATTENTION_RETENTION_DAYS="));
    expect(line).toBe(`FL_ATTENTION_RETENTION_DAYS=${FL_ATTENTION_RETENTION_DAYS_DEFAULT}`);
  });
});

describe("Attention uploads", () => {
  it("stay inside ForeverLearning's 12 uploads a minute for one student", () => {
    expect(60_000 / FL_UPLOAD_SPACING_MS).toBeLessThanOrEqual(12);
  });
});

describe("the timeout chain", () => {
  it("ends a turn inside AP's wait", () => {
    expect(FL_TURN_BUDGET_MS).toBeLessThan(AP_REPLY_TIMEOUT_MS);
  });

  it("lets a turn that never waits start its chat before the lease deadline", () => {
    expect(FL_TURN_BUDGET_MS - FL_CHAT_TIMEOUT_MS).toBeLessThan(FL_LEASE_WAIT_MS);
  });

  it("keeps a turn that waits for the upload before its request inside AP's wait and the lease deadline", () => {
    expect(FL_TURN_BUDGET_MS + FL_ATTENTION_WAIT_MS).toBeLessThan(AP_REPLY_TIMEOUT_MS);
    expect(FL_TURN_BUDGET_MS - FL_CHAT_TIMEOUT_MS + FL_ATTENTION_WAIT_MS).toBeLessThan(FL_LEASE_WAIT_MS);
  });

  it("keeps the turn below the function timeout, and that below the stale-lock window", () => {
    expect(FL_TURN_BUDGET_MS).toBeLessThan(CHAT_FUNCTION_TIMEOUT_S * 1000);
    expect(CHAT_FUNCTION_TIMEOUT_S * 1000).toBeLessThan(STALE_LOCK_MS);
  });

  it("answers a reservation inside AP's wait for it, and fits a reservation and its close in the function", () => {
    expect(FL_DELIVERY_BUDGET_MS).toBeLessThan(AP_REPLY_TIMEOUT_MS);
    expect(2 * FL_DELIVERY_BUDGET_MS).toBeLessThan(CHAT_FUNCTION_TIMEOUT_S * 1000);
  });

  it("leaves an event turn time for a result fetch or resend, inside the function timeout", () => {
    expect(FL_TURN_BUDGET_MS + FL_REQUEST_TIMEOUT_MS).toBeLessThan(FL_EVENT_TURN_DEADLINE_MS);
    expect(FL_EVENT_TURN_DEADLINE_MS).toBeLessThan(CHAT_FUNCTION_TIMEOUT_S * 1000);
  });

  it("leaves time for the receipt's own relay before relays that died are started", () => {
    expect(DEAD_RELAY_WINDOW_MS).toBeGreaterThanOrEqual(3 * FL_DELIVERY_BUDGET_MS);
  });
});

describe("the later checks of an unsettled event turn", () => {
  it("makes the first about a minute after the turn, and no wait a whole number of minutes", () => {
    expect(FL_EVENT_RECHECK_MS[0]).toBeLessThan(120_000);
    expect(FL_EVENT_RECHECK_MS.length).toBeGreaterThan(0);
    for (const wait of FL_EVENT_RECHECK_MS) {
      expect(wait % 60_000).not.toBe(0);
    }
  });
});
