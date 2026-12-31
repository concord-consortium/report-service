import * as fs from "fs";
import * as path from "path";

import { SseParser } from "./sse";
import {
  MAX_CONTEXT_BYTES, MAX_SAVED_BEFORE_MS, MAX_UNSAVED_ANSWERS, MAX_UNSAVED_BYTES, contextBytes, unsavedBytes, validateContext,
  validateOpportunityReceipt, validateResponse,
} from "./validate";

const fixtures = path.join(__dirname, "__fixtures__");
const readJson = (rel: string) => JSON.parse(fs.readFileSync(path.join(fixtures, rel), "utf8"));
const context = () => readJson("requests/corrected-chat.json").context;

const event = (details: Record<string, unknown>) => ({
  event_id: "e1", observation_cursor: "1", name: "run_started", actor: "student",
  occurred_at: "2026-12-04T00:00:00Z", run_id: null, details,
});

describe("validateContext", () => {
  it.each(["corrected-chat.json", "hosted-interactive-chat.sanitized.json", "system-event-chat.sanitized.json"])(
    "accepts ForeverLearning's example %s", file => {
      expect(validateContext(readJson(`requests/${file}`).context)).toEqual({ ok: true, errors: [] });
    });

  it("refuses a task_prompt over 1500 characters, naming the path", () => {
    const c = context();
    c.activity_context.task_prompt = "x".repeat(1501);
    const v = validateContext(c);
    expect(v.ok).toBe(false);
    expect(v.errors.some(e => e.includes(".activity_context.task_prompt"))).toBe(true);
  });

  it("refuses an event detail string over 64 characters", () => {
    const c = context();
    c.between_turn_activity.events = [event({ wind: "x".repeat(65) })];
    const v = validateContext(c);
    expect(v.ok).toBe(false);
    expect(v.errors.some(e => e.includes(".between_turn_activity.events[0].details"))).toBe(true);
  });

  it("refuses an object as an event detail", () => {
    const c = context();
    c.between_turn_activity.events = [event({ wind: { speed: 10 } })];
    const v = validateContext(c);
    expect(v.ok).toBe(false);
    expect(v.errors.some(e => e.includes(".between_turn_activity.events[0].details"))).toBe(true);
  });

  it("accepts one valid event, so the event cases fail only on what they change", () => {
    const c = context();
    c.between_turn_activity.events = [event({ wind: "north" })];
    expect(validateContext(c).ok).toBe(true);
  });

  it("refuses a packet without between_turn_activity", () => {
    const c = context();
    delete c.between_turn_activity;
    const v = validateContext(c);
    expect(v.ok).toBe(false);
    expect(v.errors.some(e => e.includes("between_turn_activity"))).toBe(true);
  });

  it("refuses 13 events", () => {
    const c = context();
    c.between_turn_activity.events = Array.from({ length: 13 }, (_, i) => ({ ...event({}), event_id: `e${i}` }));
    const v = validateContext(c);
    expect(v.ok).toBe(false);
    expect(v.errors.some(e => e.includes(".between_turn_activity.events"))).toBe(true);
  });

  const answers = (count: number, length: number) =>
    Array.from({ length: count }, (_, i) => ({ question_id: `q${i}`, text: "a".repeat(length), saved_before_ms: i }));

  it("refuses unsaved_answers over their own byte limit", () => {
    const c = { ...context(), unsaved_answers: answers(5, 3_500) };
    expect(validateContext(c)).toEqual({ ok: false, errors: [expect.stringContaining(`over ${MAX_UNSAVED_BYTES}`)] });
  });

  // Five answers whose JSON is exactly `bytes` long.
  const answersOf = (bytes: number) => {
    const list = answers(5, 0);
    const room = bytes - unsavedBytes(list);
    list.forEach((a, i) => {
      a.text = "a".repeat(Math.floor(room / 5) + (i < room % 5 ? 1 : 0));
    });
    expect(unsavedBytes(list)).toBe(bytes);
    return list;
  };

  it("takes unsaved_answers of exactly their byte limit, and refuses one byte more", () => {
    expect(validateContext({ ...context(), unsaved_answers: answersOf(MAX_UNSAVED_BYTES) })).toEqual({ ok: true, errors: [] });
    expect(validateContext({ ...context(), unsaved_answers: answersOf(MAX_UNSAVED_BYTES + 1) }))
      .toEqual({ ok: false, errors: [`unsaved_answers is ${MAX_UNSAVED_BYTES + 1} bytes, over ${MAX_UNSAVED_BYTES}`] });
  });

  it("passes a context of exactly its byte limit on to the schema, and refuses one byte more before it", () => {
    const sized = (bytes: number) => {
      const c = context();
      c.padding = "";
      c.padding = "x".repeat(bytes - contextBytes(c));
      expect(contextBytes(c)).toBe(bytes);
      return c;
    };
    const atLimit = validateContext(sized(MAX_CONTEXT_BYTES));
    expect(atLimit.errors.length).toBeGreaterThan(0);
    expect(atLimit.errors.some(e => e.includes("bytes, over"))).toBe(false);
    expect(validateContext(sized(MAX_CONTEXT_BYTES + 1)))
      .toEqual({ ok: false, errors: [`context is ${MAX_CONTEXT_BYTES + 1} bytes, over ${MAX_CONTEXT_BYTES}`] });
  });

  it("takes unsaved_answers that bring the whole packet over the context's byte limit", () => {
    const c = context();
    const details = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, "d".repeat(60)]));
    c.between_turn_activity.events = Array.from({ length: 12 }, (_, i) => ({ ...event(details), event_id: `e${i}` }));
    c.unsaved_answers = answers(4, 3_900);
    expect(Buffer.byteLength(JSON.stringify(c), "utf8")).toBeGreaterThan(MAX_CONTEXT_BYTES);
    expect(validateContext(c)).toEqual({ ok: true, errors: [] });
  });

  it("limits the list to 20 items and saved_before_ms to one day", () => {
    expect(MAX_UNSAVED_ANSWERS).toBe(20);
    expect(MAX_SAVED_BEFORE_MS).toBe(86_400_000);
  });

  it.each(["place-spark", "set-wind-speed"])("accepts the %s example's context and its next context", name => {
    const example = readJson(`setting-changes/${name}.synthetic.json`);
    expect(validateContext(example.context)).toEqual({ ok: true, errors: [] });
    expect(validateContext(example.result_in_next_context)).toEqual({ ok: true, errors: [] });
  });

  it("refuses a setting whose kind is not number, choice or toggle", () => {
    const c = readJson("setting-changes/set-wind-speed.synthetic.json").context;
    expect(validateContext(c).ok).toBe(true);
    c.interactive_context.capabilities.settings[0].kind = "slider";
    expect(validateContext(c).ok).toBe(false);
  });

  it("refuses a packet over the byte limit before validating it", () => {
    const c = context();
    c.padding = "x".repeat(MAX_CONTEXT_BYTES);
    expect(validateContext(c)).toEqual({ ok: false, errors: [expect.stringContaining(`over ${MAX_CONTEXT_BYTES}`)] });
  });
});

describe("validateResponse", () => {
  const replays = fs.readdirSync(path.join(fixtures, "replays")).filter(f => f.endsWith(".sse"));

  it("finds the replays", () => {
    expect(replays.length).toBeGreaterThan(10);
  });

  it.each(replays.filter(f => f !== "injected-post-publication-error.sse"))("accepts the display packet of %s", f => {
    const parser = new SseParser();
    const text = fs.readFileSync(path.join(fixtures, "replays", f), "utf8");
    const displays = [...parser.push(text), ...parser.end()]
      .filter(e => e.type === "content" && e.part === "display");
    expect(displays).toHaveLength(1);
    const v = validateResponse(JSON.parse(displays[0].text as string));
    expect(v).toEqual({ ok: true, errors: [] });
  });

  it.each(["place-spark", "set-wind-speed"])("accepts the %s example's reply", name => {
    expect(validateResponse(readJson(`setting-changes/${name}.synthetic.json`).packet)).toEqual({ ok: true, errors: [] });
  });

  it("refuses a packet missing delivery", () => {
    const parser = new SseParser();
    const text = fs.readFileSync(path.join(fixtures, "replays", "hosted-new-http-1.sse"), "utf8");
    const display = parser.push(text).find(e => e.part === "display");
    const packet = JSON.parse(display!.text as string);
    delete packet.delivery;
    expect(validateResponse(packet).ok).toBe(false);
  });
});

describe("validateOpportunityReceipt", () => {
  const receipt = JSON.parse(fs.readFileSync(path.join(__dirname, "__fixtures__", "probes", "opportunity-receipt-suppressed.json"), "utf8"));

  it("accepts the probe's suppressed receipt and refuses it without accepted_activity", () => {
    expect(validateOpportunityReceipt(receipt)).toEqual({ ok: true, errors: [] });
    const { accepted_activity, ...without } = receipt;
    expect(validateOpportunityReceipt(without).ok).toBe(false);
  });
});
