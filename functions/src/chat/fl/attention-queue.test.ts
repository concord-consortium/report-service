import { attentionOn, attentionSwitches, queueId } from "./attention-queue";
import type { Signal } from "./attention-signals";

const signal = (type: string, fields: Record<string, unknown>, eventId = "e/1", actor = "user") =>
  ({ type, eventId, actor, fields } as unknown as Signal);

describe("queueId", () => {
  it("keys a setting change by session, interactive and setting, each part one id segment", () => {
    expect(queueId("s/1", signal("setting_changed", { interactive_id: "a/b", setting: "wind_speed" })))
      .toBe("setting:s%2F1:a%2Fb:wind_speed");
  });

  it("keys a system setting change apart from the student's, so neither replaces the other", () => {
    const wind = { interactive_id: "a", setting: "wind_speed" };
    expect(queueId("s", signal("setting_changed", wind, "e1"))).toBe(queueId("s", signal("setting_changed", wind, "e2")));
    expect(queueId("s", signal("setting_changed", wind, "e1", "system"))).toBe("setting:s:a:wind_speed:system");
    expect(queueId("s", signal("setting_changed", wind, "e1", "system")))
      .not.toBe(queueId("s", signal("setting_changed", wind, "e2")));
  });

  it("keys a saved answer by session and question", () => {
    expect(queueId("s/1", signal("answer_saved", { question_id: "q/2" }))).toBe("answer:s%2F1:q%2F2");
  });

  it("keys any other signal by session and event id", () => {
    expect(queueId("s/1", signal("sim_run", {}))).toBe("s%2F1:e%2F1");
  });
});

describe("attentionSwitches", () => {
  const entry = { uploadInteractiveLogs: true, uploadInteractiveState: true } as any;

  it("turns both off without a Memory key", () => {
    const switches = attentionSwitches(entry, false);
    expect(switches).toEqual({ logs: false, state: false });
    expect(attentionOn(switches)).toBe(false);
  });

  it("follows the entry's switches with a Memory key", () => {
    expect(attentionSwitches(entry, true)).toEqual({ logs: true, state: true });
    expect(attentionSwitches({ uploadInteractiveState: true } as any, true)).toEqual({ logs: false, state: true });
    expect(attentionSwitches(null, true)).toEqual({ logs: false, state: false });
  });
});
