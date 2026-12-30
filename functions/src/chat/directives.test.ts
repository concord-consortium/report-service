import { Advertised, mapDirectives } from "./directives";
import focusReply from "./fixtures/fl-reply-focus.json";

const focusDirective = focusReply.directives[0];
const advertised = (over: Partial<Advertised> = {}): Advertised => ({
  interactiveId: "probe-interactive", targetIds: ["terrain-wind", "run-button"],
  operations: ["highlight", "focus", "tour"], settings: [], actions: [], ...over,
});
const basis = { state_epoch: "epoch-1", state_cursor: "3" };
const highlight = (over: Record<string, unknown> = {}) => ({
  directive_id: "h-1", tier: "observe", basis, op: "highlight", label: "Run button",
  target: { interactive_id: "probe-interactive", target_id: "run-button" }, ...over,
});
const tour = (over: Record<string, unknown> = {}) => ({
  directive_id: "t-1", tier: "observe", basis, op: "tour",
  steps: [
    { step_id: "s-1", caption: "Set the **wind**.", target: { interactive_id: "probe-interactive", target_id: "terrain-wind" } },
    { step_id: "s-2", caption: "Then run it.", target: { interactive_id: "probe-interactive", target_id: "run-button" } },
  ],
  ...over,
});

describe("mapDirectives", () => {
  it("maps the recorded focus directive to one highlight with every field", () => {
    const out = mapDirectives(focusReply.directives, advertised());
    expect(out).toEqual({
      highlights: [{
        label: "Wind speed control", op: "focus", interactiveId: "probe-interactive", targetId: "terrain-wind",
        directiveId: "wind-speed-location",
        basis: { stateEpoch: focusDirective.basis.state_epoch, stateCursor: "0" }, order: 0,
      }],
      tours: [],
      dropped: [],
    });
  });

  it.each([
    ["an undeclared target", highlight({ target: { interactive_id: "probe-interactive", target_id: "hidden" } }), "target_not_advertised"],
    ["another interactive", highlight({ target: { interactive_id: "other", target_id: "run-button" } }), "target_not_advertised"],
    ["an op not advertised", highlight(), "op_not_advertised", advertised({ operations: ["focus"] })],
  ])("drops a highlight on %s", (_label, directive, reason, adv = advertised()) => {
    const out = mapDirectives([directive], adv as Advertised);
    expect(out.highlights).toEqual([]);
    expect(out.dropped).toEqual([{ directiveId: "h-1", reason }]);
  });

  it("drops every directive as no_context without advertised targets", () => {
    const out = mapDirectives([highlight(), tour()], null);
    expect(out.highlights).toEqual([]);
    expect(out.tours).toEqual([]);
    expect(out.dropped).toEqual([{ directiveId: "h-1", reason: "no_context" }, { directiveId: "t-1", reason: "no_context" }]);
  });

  it("keeps a two-step tour in the runner's format", () => {
    const out = mapDirectives([tour()], advertised());
    expect(out.tours).toEqual([{
      tourId: "t-1", basis: { stateEpoch: "epoch-1", stateCursor: "3" }, order: 0,
      steps: [
        { interactiveId: "probe-interactive", targetId: "terrain-wind", text: "Set the **wind**.", advance: "button", receiptStepId: "s-1" },
        { interactiveId: "probe-interactive", targetId: "run-button", text: "Then run it.", advance: "button", receiptStepId: "s-2" },
      ],
    }]);
  });

  it("gives each kept directive its index in the reply's list", () => {
    const dropped = highlight({ directive_id: "h-0", target: { interactive_id: "x", target_id: "y" } });
    const out = mapDirectives([dropped, highlight(), tour()], advertised());
    expect(out.dropped).toEqual([{ directiveId: "h-0", reason: "target_not_advertised" }]);
    expect(out.highlights.map(h => h.order)).toEqual([1]);
    expect(out.tours.map(t => t.order)).toEqual([2]);
  });

  it("drops a tour whole when one step's target is not advertised", () => {
    const steps = tour().steps.map((s, i) => (i === 1 ? { ...s, target: { interactive_id: "probe-interactive", target_id: "hidden" } } : s));
    const out = mapDirectives([tour({ steps })], advertised());
    expect(out.tours).toEqual([]);
    expect(out.dropped).toEqual([{ directiveId: "t-1", reason: "target_not_advertised" }]);
  });
});
