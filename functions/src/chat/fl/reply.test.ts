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
      deliveryInteractiveId: null, directives: {},
    });
    expect(parts.packet).toEqual(packetOf("replays/hosted-new-http-1.sse"));
  });

  it("writes a no_reply as silent and unreserved", () => {
    const parts = replyOf("replays/local-v3-no-reply.sse");
    expect(parts.reply).toEqual({ userText: null });
    expect(parts.record.triggerKind).toBe("system_event");
    expect(parts.accepted).toEqual({ capture_epoch: "http-epoch", to_revision: "1" });
  });

  it("records a focus directive's binding and leaves its mapping to the caller", () => {
    const parts = replyOf("replays/hosted-interactive-http-0.sse");
    expect(parts.reply.highlights).toBeUndefined();
    expect(parts.packet.directives).toHaveLength(1);
    expect(parts.record.directives).toEqual({
      "focus-wind-direction": {
        op: "focus", interactive_id: "reference-interactive",
        basis: { state_epoch: "5d2caa6c-f96a-4964-b253-fc0763e69f5a", state_cursor: "0" },
      },
    });
  });

  it("records a tour's steps", () => {
    const parts = replyOf("synthetic/tour-reply.sse");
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

  it.each<[string, string, string]>([
    ["set", "synthetic/set-reply.sse", "set-wind-speed-1"],
    ["do", "synthetic/do-reply.sse", "do-place-spark-1"],
  ])("a reply with a %s directive is not RESPONSE_INVALID, and records its binding", (op, rel, directiveId) => {
    const parts = replyOf(rel);
    expect(parts.record.directives).toEqual({
      [directiveId]: {
        op, interactive_id: "reference-interactive",
        basis: { state_epoch: "state-epoch-synthetic-1", state_cursor: "4" },
      },
    });
  });

  it("records the packet's delivery interactive, null when the packet names none", () => {
    const packet = packetOf("replays/hosted-new-http-1.sse");
    packet.delivery.interactive_id = "106719-MwInteractive";
    expect(toReply(packet, "req_1", "s1", "pv-1").record.deliveryInteractiveId).toBe("106719-MwInteractive");
    expect(replyOf("replays/hosted-new-http-1.sse").record.deliveryInteractiveId).toBeNull();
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
