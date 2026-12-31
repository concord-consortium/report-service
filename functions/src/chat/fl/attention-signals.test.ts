import Ajv from "ajv";
import { readFileSync } from "fs";
import { join } from "path";
import {
  LABEL_TABLES, MAX_PAGE_VISITS, MAX_RUNS, MAX_UNKNOWN_LABELS, Signal, SignalMemory, activityOpened, newSignalMemory, runOf,
  signalsForDoc,
} from "./attention-signals";
import { FEEDBACK_ACTIONS, RUN_ACTIONS, SETTING_ACTIONS } from "./activity-buffer";
import { CatalogIds, catalogIds } from "./staging-map";
import { stagingMapFixture } from "./test-activity";

const signalList = (name: string) =>
  JSON.parse(readFileSync(join(__dirname, "__fixtures__", "attention", `${name}.json`), "utf8")).events;
const EVENTS: Record<string, { fields: Record<string, any> }> = {
  ...signalList("ap-attention-signals"), ...signalList("ap-attention-signals-text"),
};

const fieldSchema = (kind: any): object => {
  if (kind === "id") {
    return { type: "string", minLength: 1, maxLength: 64 };
  }
  if (kind === "count" || kind === "duration") {
    return { type: "integer", minimum: 0 };
  }
  if (kind === "bool") {
    return { type: "boolean" };
  }
  if (kind.enum) {
    return { type: "string", enum: kind.enum };
  }
  if (kind.number) {
    return { type: "number", minimum: kind.number[0], maximum: kind.number[1] };
  }
  if (kind.text) {
    return { type: "string", maxLength: kind.text };
  }
  throw new Error(`unknown field kind ${JSON.stringify(kind)}`);
};
// The list leaves out a field with no value, so only the fields every signal built here has a value for are
// required: its identity, never the run's or the feedback's details, which a log may not carry.
const REQUIRED: Record<string, string[]> = {
  activity_opened: ["activity_id", "restored_answers"],
  page_opened: ["page_id"],
  setting_changed: ["interactive_id", "setting"],
  sim_run: [],
  feedback_shown: ["interactive_id", "kind"],
  answer_saved: ["question_id", "origin", "saved_before_ms", "over_length"],
};
const ajv = new Ajv({ allErrors: true });
const validators = Object.fromEntries(Object.entries(EVENTS).map(([type, { fields }]) => [type, ajv.compile({
  type: "object",
  additionalProperties: false,
  properties: Object.fromEntries(Object.entries(fields).map(([name, kind]) => [name, fieldSchema(kind)])),
  required: REQUIRED[type],
})]));

const expectValid = (signals: Signal[]) => {
  for (const signal of signals) {
    const validate = validators[signal.type];
    expect(validate).toBeDefined();
    expect({ type: signal.type, valid: validate(signal.fields), errors: validate.errors }).toMatchObject({ valid: true });
  }
  return signals;
};

const IDS: CatalogIds = {
  lessonId: "https://authoring.concord.org/api/v1/activities/14384.json", activityId: "14384", pageId: "164319",
  sequenceId: "855", taskId: "page:164319",
};
const T0 = Date.UTC(2026, 11, 16, 15, 0, 0);
const IID = "374866-ManagedInteractive";
let n = 0;
const log = (action: string, data: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  id: `log${++n}`,
  doc: {
    kind: "log", createdAt: T0 + n * 1000, activityId: "14384", pageId: "164319", pageVisitId: "visit-1",
    interactive_id: IID, interactive_url: "https://wildfire.concord.org/branch/master/index.html?preset=plainsTwoZone",
    action, data, ...extra,
  },
});
const onVisit = (): SignalMemory => ({ ...newSignalMemory(), pageVisits: ["visit-1"] });

function run(docs: Array<{ id: string; doc: any }>, from = onVisit()) {
  const signals: Signal[] = [];
  let memory = from;
  for (const { id, doc } of docs) {
    const out = signalsForDoc(doc, id, IDS, memory);
    signals.push(...expectValid(out.signals));
    memory = out.memory;
  }
  return { signals, memory };
}

const START = {
  zones: [
    { vegetation: "Grass", terrainType: "Plains", droughtLevel: "Mild Drought" },
    { vegetation: "Forest With Suppression", terrainType: "Mountains", droughtLevel: "No Drought" },
  ],
  wind: { speed: 2, direction: 270, scaleFactor: 0.2 },
  sparks: [{ x: 1, y: 2 }],
  fireLineMarkers: [],
  towns: [],
};
const OUTCOME = {
  durationMinutes: 540, durationHours: 9,
  zones: [{ zoneIndex: 0, burnPercentage: 37.5 }, { zoneIndex: 1, burnPercentage: 12 }],
  towns: [{ name: "A", burned: true }, { name: "B", burned: false }],
};

beforeEach(() => jest.spyOn(console, "warn").mockImplementation(() => undefined));
afterEach(() => jest.restoreAllMocks());

describe("signalsForDoc", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["WindUpdated", { speed: 12 }, "wind_speed"],
    ["WindUpdated", { angle: 90, direction: "E" }, "wind_direction"],
    ["ZoneUpdated", { zone: 0, moisture: "Severe Drought" }, "zone_drought"],
    ["ZonesCountChanged", { count: 3 }, "zone_count"],
  ])("gives setting_changed for %s %j", (action, data, setting) => {
    const { signals } = run([log(action, data)]);
    expect(signals).toEqual([{
      eventId: `log${n}`, type: "setting_changed", occurredAt: new Date(T0 + n * 1000).toISOString(), actor: "user",
      fields: { interactive_id: IID, setting },
    }]);
  });

  describe("a log the tutor's suggestion caused", () => {
    it("an assisted ZoneUpdated's setting_changed signals are the system's", () => {
      const { signals } = run([log("ZoneUpdated", { zone: 1, terrain: "Mountains", vegetation: "Shrub", assisted: true })]);
      expect(signals.map(s => [s.type, s.actor])).toEqual([["setting_changed", "system"], ["setting_changed", "system"]]);
    });

    it("an assisted SimulationEnded's sim_run is the system's", () => {
      const { signals } = run([log("SimulationStarted", START),
        log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME, assisted: true })]);
      expect(signals.map(s => [s.type, s.actor])).toEqual([["sim_run", "system"]]);
    });

    it("the student's own stay user", () => {
      const { signals } = run([log("WindUpdated", { speed: 12, assisted: false }), log("SimulationStarted", START),
        log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME })]);
      expect(signals.map(s => [s.type, s.actor])).toEqual([["setting_changed", "user"], ["sim_run", "user"]]);
    });
  });

  it("gives a ZoneUpdated with terrain and vegetation two signals with distinct event ids", () => {
    const { signals } = run([log("ZoneUpdated", { zone: 1, terrain: "Mountains", vegetation: "Shrub" })]);
    expect(signals.map(s => [s.eventId, s.fields.setting])).toEqual([
      [`log${n}:0`, "zone_terrain"], [`log${n}:1`, "zone_vegetation"],
    ]);
  });

  it("gives a sim_run with the run's setup and outcome", () => {
    const { signals, memory } = run([log("SimulationStarted", START), log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME },
      { runId: "run-1" })]);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ type: "sim_run", actor: "user", eventId: `log${n}` });
    expect(signals[0].fields).toEqual({
      interactive_id: IID, run_id: "run-1", ended_by: "burned_out", duration_ms: 1000, simulated_hours: 9,
      wind_speed_mph: 10, wind_direction_deg: 270, sparks: 1, zones: 2, towns_burned: 1,
      zone1_terrain: "plains", zone1_vegetation: "grass", zone1_drought: "mild", zone1_burn_percent: 37.5,
      zone2_terrain: "mountains", zone2_vegetation: "forest_with_suppression", zone2_drought: "none",
      zone2_burn_percent: 12,
    });
    expect(runOf(memory, IID)).toEqual({ ended: true });
  });

  it("gives the dial's MPH without floating-point noise", () => {
    const { signals } = run([log("SimulationStarted", { ...START, wind: { speed: 0.6000000000000001, direction: 0, scaleFactor: 0.2 } }),
      log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME })]);
    expect(signals[0].fields.wind_speed_mph).toBe(3);
  });

  it("leaves out the wind speed with no scale factor to convert it", () => {
    const { signals } = run([log("SimulationStarted", { ...START, wind: { speed: 2, direction: 270 } }),
      log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME })]);
    expect(signals[0].fields).not.toHaveProperty("wind_speed_mph");
    expect(signals[0].fields.wind_direction_deg).toBe(270);
  });

  it("gives one sim_run for a run that burns out and is then restarted, cleared or reloaded", () => {
    const { signals } = run([
      log("SimulationStarted", START), log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME }),
      log("SimulationEnded", { reason: "SimulationRestarted", outcome: OUTCOME }),
      log("SimulationEnded", { reason: "SimulationReloaded", outcome: OUTCOME }),
      log("SimulationStarted", START), log("SimulationEnded", { reason: "SimulationRestarted", outcome: OUTCOME }),
    ]);
    expect(signals.map(s => [s.fields.ended_by, s.fields.duration_ms])).toEqual([["burned_out", 1000], ["restarted", 1000]]);
  });

  it("gives nothing for a log from another interactive", () => {
    const sims = [log("SimulationStarted", START), log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME }),
      log("WindUpdated", { speed: 3 })];
    const others = sims.map(l => ({ ...l, doc: { ...l.doc, interactive_url: "https://lab.concord.org/embeddable.html" } }));
    expect(run(others).signals).toEqual([]);
    expect(run(sims).signals).toHaveLength(2);
  });

  it("leaves out built-in property names as labels and reasons, and keeps a __proto__ interactive's run", () => {
    const odd = { ...START, zones: [{ vegetation: "toString", terrainType: "constructor", droughtLevel: "__proto__" }] };
    const proto = (l: { id: string; doc: any }) => ({ ...l, doc: { ...l.doc, interactive_id: "__proto__" } });
    const { signals, memory } = run([
      proto(log("SimulationStarted", odd)), proto(log("SimulationEnded", { reason: "toString", outcome: OUTCOME })),
    ]);
    expect(signals[0].fields).toEqual({
      interactive_id: "__proto__", duration_ms: 1000, simulated_hours: 9, towns_burned: 1, wind_speed_mph: 10,
      wind_direction_deg: 270, sparks: 1, zones: 1, zone1_burn_percent: 37.5, zone2_burn_percent: 12,
    });
    expect(runOf(memory, "__proto__")).toEqual({ ended: true });
  });

  it("leaves out an interactive_id or ruleSetId over 64 characters", () => {
    const long = "x".repeat(65);
    const { signals, memory } = run([
      log("SimulationStarted", START, { interactive_id: long }),
      log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME }, { interactive_id: long }),
      log("HazbotFeedbackShown", { ruleSetId: long, categoryId: 1, feedbackLevel: 1 }),
    ]);
    expect(signals[0].fields).not.toHaveProperty("interactive_id");
    expect(signals[0].fields.duration_ms).toBe(1000);
    expect(runOf(memory, long)).toEqual({ ended: true });
    expect(signals[1].fields).toEqual({ interactive_id: IID, kind: "feedback", category: 1, level: 1 });
  });

  it("logs at most MAX_UNKNOWN_LABELS unknown labels", () => {
    const warn = console.warn as jest.Mock;
    const docs = Array.from({ length: MAX_UNKNOWN_LABELS + 1 }, (_, i) => [
      log("SimulationStarted", { ...START, zones: [{ terrainType: `odd-${i}` }] }),
      log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME }),
    ]).flat();
    const { memory } = run(docs);
    expect(memory.unknownLabels).toHaveLength(MAX_UNKNOWN_LABELS);
    expect(warn).toHaveBeenCalledTimes(MAX_UNKNOWN_LABELS);
  });

  it.each([
    ["ByItself", "burned_out"], ["SimulationRestarted", "restarted"], ["SimulationReloaded", "reloaded"],
    ["TopBarReloadButtonClicked", "reloaded"],
  ])("gives ended_by for reason %s", (reason, endedBy) => {
    const { signals } = run([log("SimulationStarted", START), log("SimulationEnded", { reason, outcome: OUTCOME })]);
    expect(signals[0].fields.ended_by).toBe(endedBy);
  });

  it("times a paused and resumed run from its first start and takes the later setup", () => {
    const resumed = { ...START, wind: { speed: 6, direction: 90, scaleFactor: 0.2 } };
    const { signals } = run([
      log("SimulationStarted", START), log("SimulationStopped", { outcome: OUTCOME }), log("SimulationStarted", resumed),
      log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME }),
      log("SimulationStarted", START), log("SimulationEnded", { reason: "SimulationRestarted", outcome: OUTCOME }),
    ]);
    expect(signals.map(s => [s.fields.duration_ms, s.fields.wind_speed_mph])).toEqual([[3000, 30], [1000, 10]]);
  });

  it("keeps each interactive's run apart", () => {
    const other = (action: string, data: Record<string, unknown>) => {
      const l = log(action, data);
      return { ...l, doc: { ...l.doc, interactive_id: "other-interactive" } };
    };
    const { signals } = run([
      log("SimulationStarted", START), other("SimulationStarted", { ...START, sparks: [] }),
      log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME }),
    ]);
    expect(signals[0].fields).toMatchObject({ interactive_id: IID, sparks: 1, duration_ms: 2000 });
  });

  it("leaves out a runId over 64 characters", () => {
    const { signals } = run([log("SimulationStarted", START),
      log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME }, { runId: "r".repeat(65) })]);
    expect(signals[0].fields).not.toHaveProperty("run_id");
    expect(signals[0].fields.ended_by).toBe("burned_out");
  });

  it("gives nothing for a reload's SimulationEnded before any run", () => {
    const reload = { reason: "TopBarReloadButtonClicked", outcome: { ...OUTCOME, durationHours: 0 } };
    expect(run([log("SimulationEnded", reload)]).signals).toEqual([]);
  });

  it("begins a new run at a start in another page visit", () => {
    const { signals } = run([
      log("SimulationStarted", START), log("SimulationStopped", { outcome: OUTCOME }),
      log("SimulationStarted", START, { pageVisitId: "visit-2" }),
      log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME }, { pageVisitId: "visit-2" }),
    ]);
    expect(signals.find(s => s.type === "sim_run")?.fields.duration_ms).toBe(1000);
  });

  it("leaves a run of an earlier page visit out of an end in a later one", () => {
    const later = (reason: string, durationHours: number) =>
      log("SimulationEnded", { reason, outcome: { ...OUTCOME, durationHours } }, { pageVisitId: "visit-2" });
    expect(run([log("SimulationStarted", START), later("TopBarReloadButtonClicked", 0)]).signals
      .filter(s => s.type === "sim_run")).toEqual([]);
    const { signals } = run([log("SimulationStarted", START), later("ByItself", 9)]);
    expect(signals.find(s => s.type === "sim_run")?.fields).toEqual({
      interactive_id: IID, ended_by: "burned_out", simulated_hours: 9, towns_burned: 1,
      zone1_burn_percent: 37.5, zone2_burn_percent: 12,
    });
  });

  it("writes burn percents only for the first three zones, by position when a zone has no index", () => {
    const outcome = { ...OUTCOME, zones: [{ burnPercentage: 4 }, { zoneIndex: 7, burnPercentage: 5 }, { zoneIndex: 2, burnPercentage: 6 }] };
    const { signals } = run([log("SimulationStarted", START), log("SimulationEnded", { reason: "ByItself", outcome })]);
    expect(Object.entries(signals[0].fields).filter(([k]) => k.endsWith("_burn_percent")))
      .toEqual([["zone1_burn_percent", 4], ["zone3_burn_percent", 6]]);
  });

  it("gives a run with no start before it only the outcome's fields", () => {
    const { signals } = run([log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME })]);
    expect(signals[0].fields).toEqual({
      interactive_id: IID, ended_by: "burned_out", simulated_hours: 9, towns_burned: 1,
      zone1_burn_percent: 37.5, zone2_burn_percent: 12,
    });
  });

  it("leaves out an unknown label, logging it once", () => {
    const warn = console.warn as jest.Mock;
    const odd = { ...START, zones: [{ vegetation: "Cactus", terrainType: "Plains", droughtLevel: "Mild Drought" }] };
    const { signals } = run([
      log("SimulationStarted", odd), log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME }),
      log("SimulationStarted", odd), log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME }),
    ]);
    expect(signals).toHaveLength(2);
    expect(signals[0].fields).toMatchObject({ zone1_terrain: "plains", zone1_drought: "mild" });
    expect(signals[0].fields).not.toHaveProperty("zone1_vegetation");
    expect(warn.mock.calls.filter(c => String(c[0]).includes("Cactus"))).toHaveLength(1);
  });

  it("leaves out values outside their ranges", () => {
    const wild = { ...START, wind: { speed: 900, direction: -5, scaleFactor: 1 } };
    const outcome = { ...OUTCOME, durationHours: 20_000, zones: [{ zoneIndex: 0, burnPercentage: 101 }] };
    const { signals } = run([log("SimulationStarted", wild), log("SimulationEnded", { reason: "Other", outcome })]);
    expect(Object.keys(signals[0].fields).filter(k =>
      ["wind_speed_mph", "wind_direction_deg", "simulated_hours", "zone1_burn_percent", "ended_by"].includes(k))).toEqual([]);
  });

  it.each([
    ["HazbotFeedbackShown", "feedback"], ["HazbotTourCompleted", "walkthrough_finished"],
    ["HazbotTourDismissed", "walkthrough_closed"],
  ])("gives feedback_shown for %s", (action, kind) => {
    const { signals } = run([log(action, { ruleSetId: "rules-1", categoryId: 4, feedbackLevel: 2, source: "x" })]);
    expect(signals).toEqual([{
      eventId: `log${n}`, type: "feedback_shown", occurredAt: new Date(T0 + n * 1000).toISOString(), actor: "system",
      fields: { interactive_id: IID, rule_set_id: "rules-1", kind, category: 4, level: 2 },
    }]);
  });

  it("leaves out a category of 2,000 and a level of 5", () => {
    const { signals } = run([log("HazbotFeedbackShown", { ruleSetId: "rules-1", categoryId: 2000, feedbackLevel: 5 })]);
    expect(signals[0].fields).toEqual({ interactive_id: IID, rule_set_id: "rules-1", kind: "feedback" });
  });

  it.each(["SimulationStopped", "FireLineButtonClicked", "Helitack", "SimulationStarted"])(
    "gives nothing for %s", action => {
      expect(run([log(action, START)]).signals).toEqual([]);
    });

  it("gives page_opened only for a new pageVisitId, before the doc's own signals", () => {
    const first = log("WindUpdated", { speed: 5 }, { pageVisitId: "visit-2" });
    const second = log("WindUpdated", { speed: 6 }, { pageVisitId: "visit-2" });
    const user = { id: "user1", doc: { kind: "user", createdAt: T0, pageVisitId: "visit-3", text: "hi" } };
    const { signals, memory } = run([first, second, user]);
    expect(signals.map(s => [s.type, s.eventId])).toEqual([
      ["page_opened", `${first.id}:page`], ["setting_changed", first.id], ["setting_changed", second.id],
      ["page_opened", "user1:page"],
    ]);
    expect(signals[0].fields).toEqual({ page_id: "164319" });
    expect(memory.pageVisits).toEqual(["visit-1", "visit-2", "visit-3"]);
  });

  it("gives page_opened once for a visit seen before, as a late answer from the last page", () => {
    const on = (visit: string) => log("WindUpdated", { speed: 1 }, { pageVisitId: visit });
    const { signals } = run([on("visit-2"), on("visit-1"), on("visit-2")]);
    expect(signals.filter(s => s.type === "page_opened")).toHaveLength(1);
  });

  it("remembers the latest MAX_PAGE_VISITS visits", () => {
    const docs = Array.from({ length: MAX_PAGE_VISITS + 1 }, (_, i) => log("WindUpdated", { speed: 1 }, { pageVisitId: `v${i}` }));
    const { memory } = run(docs, newSignalMemory());
    expect(memory.pageVisits).toEqual(docs.slice(1).map(d => d.doc.pageVisitId));
  });

  it("translates staging page 3146 of activity 1533 to page 164319", () => {
    const ids = catalogIds(stagingMapFixture(), {
      lessonId: "https://authoring.lara.staging.concord.org/api/v1/activities/1533.json", activityId: "1533", pageId: "3146",
    });
    const doc = { kind: "user", createdAt: T0, pageVisitId: "visit-9" };
    expect(expectValid(signalsForDoc(doc, "u", ids, newSignalMemory()).signals)[0].fields).toEqual({ page_id: "164319" });
  });

  it("leaves the memory it was given unchanged", () => {
    const memory = onVisit();
    const odd = { ...START, zones: [{ terrainType: "Mesa" }] };
    const started = signalsForDoc(log("SimulationStarted", odd).doc, "x", IDS, memory).memory;
    const startedCopy = JSON.parse(JSON.stringify(started));
    const sameVisit = signalsForDoc(log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME }).doc, "z", IDS, started);
    expect(expectValid(sameVisit.signals)).toHaveLength(1);
    expect(sameVisit.memory.unknownLabels).toEqual(["Mesa"]);
    expect(memory).toEqual(onVisit());
    expect(started).toEqual(startedCopy);
  });

  it("keeps the memory small whatever a log carries", () => {
    const zones = Array.from({ length: 1000 }, () => ({ terrainType: "x".repeat(100_000), vegetation: "Grass" }));
    const docs = [log("SimulationStarted", { ...START, zones }), log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME }),
      ...Array.from({ length: MAX_RUNS + 4 }, (_, i) => log("SimulationStarted", START, { interactive_id: `sim-${i}` }))];
    const { signals, memory } = run(docs);
    expect(signals[0].fields).toMatchObject({ zones: 1000, zone3_vegetation: "grass" });
    expect(memory.runs).toHaveLength(MAX_RUNS);
    expect(runOf(memory, `sim-${MAX_RUNS + 3}`)).toBeDefined();
    expect(runOf(memory, "sim-0")).toBeUndefined();
    expect(JSON.stringify(memory).length).toBeLessThan(8_000);
  });

  it("gives four zones' count but the fields of the first three", () => {
    const four = { ...START, zones: Array.from({ length: 4 }, () => START.zones[0]) };
    const { signals } = run([log("SimulationStarted", four), log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME })]);
    expect(signals[0].fields).toMatchObject({ zones: 4, zone3_terrain: "plains" });
    expect(Object.keys(signals[0].fields).filter(k => k.startsWith("zone4"))).toEqual([]);
  });

  it("keeps an interactive whose run was refreshed among the newest", () => {
    const docs = [log("SimulationStarted", START, { interactive_id: "a" }),
      ...Array.from({ length: MAX_RUNS - 1 }, (_, i) => log("SimulationStarted", START, { interactive_id: `sim-${i}` })),
      log("SimulationStopped", {}, { interactive_id: "a" }), log("SimulationStarted", START, { interactive_id: "late" })];
    const { memory } = run(docs);
    expect(runOf(memory, "a")).toMatchObject({ paused: true });
    expect(runOf(memory, "sim-0")).toBeUndefined();
  });

  it("begins a new run at a start with no pause before it", () => {
    const { signals } = run([
      log("SimulationStarted", START), log("SimulationEnded", { reason: "SimulationRestarted", outcome: OUTCOME }),
      log("SimulationStarted", START), log("SimulationStarted", START),
      log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME }),
    ]);
    expect(signals.map(s => s.fields.duration_ms)).toEqual([1000, 1000]);
  });

  it("leaves out a negative duration", () => {
    const start = log("SimulationStarted", START);
    const end = log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME }, { createdAt: start.doc.createdAt - 5000 });
    expect(run([start, end]).signals[0].fields).not.toHaveProperty("duration_ms");
  });

  it("keeps no undefined value in the memory", () => {
    const hasUndefined = (value: unknown): boolean => value === undefined
      || (typeof value === "object" && value !== null && Object.values(value).some(hasUndefined));
    const sparse = log("SimulationStarted", { zones: [{ terrainType: "Plains" }, {}] });
    delete (sparse.doc as any).pageVisitId;
    const { memory } = signalsForDoc(sparse.doc, sparse.id, IDS, newSignalMemory());
    expect(runOf(memory, IID)).toMatchObject({ setup: { zones: [{ terrain: "Plains" }, {}] } });
    expect(hasUndefined(memory)).toBe(false);
  });
});

describe("activityOpened", () => {
  it("opens the activity as the system, with the restored answers' count", () => {
    const signal = activityOpened("session-1", IDS, 3, new Date(T0));
    expect(expectValid([signal])[0]).toEqual({
      eventId: "session-1:opened", type: "activity_opened", occurredAt: new Date(T0).toISOString(), actor: "system",
      fields: { activity_id: "14384", sequence_id: "855", restored_answers: 3 },
    });
  });

  it("leaves out a missing sequence", () => {
    expect(expectValid([activityOpened("s", { ...IDS, sequenceId: undefined }, 0, new Date(T0))])[0].fields)
      .toEqual({ activity_id: "14384", restored_answers: 0 });
  });
});

describe("the signal lists", () => {
  it("name every value the label tables give", () => {
    const sim = EVENTS.sim_run.fields;
    expect(Object.values(LABEL_TABLES.terrain).sort()).toEqual([...sim.zone1_terrain.enum].sort());
    expect(Object.values(LABEL_TABLES.vegetation).sort()).toEqual([...sim.zone1_vegetation.enum].sort());
    expect(Object.values(LABEL_TABLES.drought).sort()).toEqual([...sim.zone1_drought.enum].sort());
  });

  it("come from exactly the Wildfire actions the activity buffer folds", () => {
    expect([...SETTING_ACTIONS, ...RUN_ACTIONS, ...FEEDBACK_ACTIONS].sort()).toEqual([
      "HazbotFeedbackShown", "HazbotTourCompleted", "HazbotTourDismissed", "SimulationEnded", "WindUpdated",
      "ZoneUpdated", "ZonesCountChanged",
    ]);
  });

  it("accept a signal of every type built here, and refuse a field they do not list", () => {
    const { signals } = run([
      log("WindUpdated", { speed: 2 }, { pageVisitId: "visit-7" }), log("SimulationStarted", START),
      log("SimulationEnded", { reason: "ByItself", outcome: OUTCOME }, { pageVisitId: "visit-7" }),
      log("HazbotFeedbackShown", { ruleSetId: "r", categoryId: 1, feedbackLevel: 1 }),
    ], newSignalMemory());
    const all = [...signals, expectValid([activityOpened("s", IDS, 0, new Date(T0))])[0]];
    expect(new Set(all.map(s => s.type))).toEqual(
      new Set(["page_opened", "setting_changed", "sim_run", "feedback_shown", "activity_opened"]));
    expect(validators.sim_run({ zone4_burn_percent: 5 })).toBe(false);
  });

  it("require each signal's identity fields, and name the required fields of every signal in the list", () => {
    expect(Object.keys(REQUIRED).sort()).toEqual(Object.keys(EVENTS).sort());
    Object.entries(REQUIRED).forEach(([type, names]) => {
      expect(names.every(name => name in EVENTS[type].fields)).toBe(true);
    });
    expect(validators.page_opened({ time_on_previous_page_ms: 5 })).toBe(false);
    expect(validators.setting_changed({ interactive_id: "i" })).toBe(false);
    expect(validators.answer_saved({ question_id: "q", origin: "cleared", saved_before_ms: 0 })).toBe(false);
  });
});
