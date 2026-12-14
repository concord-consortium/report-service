import { validateContext } from "./validate";
import { ADAPTER_VERSION, acceptInterval, betweenTurnActivity, newInterval } from "./interval";
import { contextFixture } from "./test-activity";

describe("betweenTurnActivity", () => {
  it("reports an empty, unobserved interval at the accepted revision", () => {
    expect(betweenTurnActivity(newInterval("epoch-1"))).toEqual({
      capture_epoch: "epoch-1",
      from_revision: "0",
      to_revision: "0",
      events: [],
      provenance: { producer: "concord.activity-player", capture: "observed", adapter_version: ADAPTER_VERSION },
      completeness: { collection_active: true, coalesced: 0, dropped: 0, unknown_periods: true },
    });
  });

  it("validates inside a context packet", () => {
    const packet = { ...contextFixture(), between_turn_activity: betweenTurnActivity({ captureEpoch: "epoch-1", acceptedRevision: 3 }) };
    expect(validateContext(packet)).toEqual({ ok: true, errors: [] });
  });
});

describe("acceptInterval", () => {
  const interval = { captureEpoch: "epoch-1", acceptedRevision: 2 };

  it("advances to the accepted revision for the same epoch", () => {
    expect(acceptInterval(interval, { capture_epoch: "epoch-1", to_revision: "5" })).toEqual({ captureEpoch: "epoch-1", acceptedRevision: 5 });
  });

  it.each([
    ["another epoch", { capture_epoch: "epoch-2", to_revision: "5" }],
    ["no accepted interval", null],
    ["a revision that is not a count", { capture_epoch: "epoch-1", to_revision: "x" }],
  ] as Array<[string, { capture_epoch: string; to_revision: string } | null]>)("keeps the interval for %s", (_, accepted) => {
    expect(acceptInterval(interval, accepted)).toBe(interval);
  });
});
