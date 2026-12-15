import * as fs from "fs";
import * as path from "path";

import { DeliveryFailure } from "./errors";
import { toReply } from "./reply";
import { SseParser } from "./sse";

const fixtures = path.join(__dirname, "__fixtures__");

const packetOf = (rel: string): any => {
  const parser = new SseParser();
  const events = [...parser.push(fs.readFileSync(path.join(fixtures, rel), "utf8")), ...parser.end()];
  const display = events.find(e => e.type === "content" && e.part === "display");
  if (!display) {
    throw new Error(`no display part in ${rel}`);
  }
  return JSON.parse(display.text as string);
};

const replyOf = (rel: string) => toReply(packetOf(rel), "req_1", "s1", "pv-1");

const CLOSEOUTS = ["replays/hosted-end-http-0.sse", "replays/hosted-end-new-http-0.sse", "replays/hosted-replay-end-http-0.sse"];

describe("toReply", () => {
  it("turns a reply into reserved text with its record", () => {
    const parts = replyOf("replays/hosted-new-http-1.sse");
    expect(parts.reply).toEqual({
      userText: expect.stringMatching(/^I can help you find it\./), needsReservation: true,
    });
    expect(parts.record).toEqual({
      requestId: "req_1", sessionId: "s1", pageVisitId: "pv-1", disposition: "reply", triggerKind: "learner_text",
      directives: {},
    });
  });

  it("writes a no_reply as silent and unreserved", () => {
    const parts = replyOf("replays/local-v3-no-reply.sse");
    expect(parts.reply).toEqual({ userText: null });
    expect(parts.record.triggerKind).toBe("system_event");
    expect(parts.accepted).toEqual({ capture_epoch: "http-epoch", to_revision: "1" });
  });

  it("writes a focus directive as a highlight and records its binding", () => {
    const parts = replyOf("replays/hosted-interactive-http-0.sse");
    expect(parts.reply.highlights).toEqual([{ label: "Wind direction control", op: "focus" }]);
    expect(parts.record.directives).toEqual({
      "focus-wind-direction": {
        op: "focus", interactive_id: "reference-interactive",
        basis: { state_epoch: "5d2caa6c-f96a-4964-b253-fc0763e69f5a", state_cursor: "0" },
      },
    });
  });

  it("writes a highlight directive with its op", () => {
    expect(replyOf("replays/local-v3-highlight.sse").reply.highlights).toEqual([{ label: "Wind controls", op: "highlight" }]);
  });

  it("records a tour's steps and writes no highlight for it", () => {
    const parts = replyOf("synthetic/tour-reply.sse");
    expect(parts.reply.highlights).toBeUndefined();
    expect(parts.record.directives).toEqual({
      "tour-wind": {
        op: "tour", interactive_id: "reference-interactive",
        basis: { state_epoch: "5d2caa6c-f96a-4964-b253-fc0763e69f5a", state_cursor: "0" },
        steps: {
          "step-terrain": { interactive_id: "reference-interactive" },
          "step-wind": { interactive_id: "wind-interactive" },
        },
      },
    });
  });

  it.each(CLOSEOUTS)("marks the closeout %s history-only", rel => {
    expect(replyOf(rel).reply.historyOnly).toBe(true);
  });

  it("leaves historyOnly off every other replay", () => {
    const others = fs.readdirSync(path.join(fixtures, "replays"))
      .filter(f => f.endsWith(".sse") && f !== "injected-post-publication-error.sse")
      .map(f => `replays/${f}`)
      .filter(rel => !CLOSEOUTS.includes(rel));
    expect(others.length).toBeGreaterThanOrEqual(8);
    for (const rel of others) {
      expect(replyOf(rel).reply.historyOnly).toBeUndefined();
    }
  });

  it("refuses a packet that fails the schema as failed RESPONSE_INVALID", () => {
    const packet = packetOf("replays/hosted-new-http-1.sse");
    delete packet.delivery;
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    let error: unknown;
    try {
      toReply(packet, "req_1", "s1", "pv-1");
    } catch (e) {
      error = e;
    }
    warn.mockRestore();
    expect(error).toBeInstanceOf(DeliveryFailure);
    expect(error).toMatchObject({ state: "failed", code: "RESPONSE_INVALID", requestId: "req_1" });
  });
});
