import { DocumentData } from "firebase-admin/firestore";
import { createdAtDate } from "../drain";
import { FEEDBACK_ACTIONS, RUN_ACTIONS, SETTING_ACTIONS, eventId, tutorAssisted } from "./activity-buffer";
import { CatalogIds } from "./staging-map";

// Attention signals (ForeverLearning's ap_activity.v1) built from a conversation's learner docs.

export type SignalType =
  "activity_opened" | "page_opened" | "setting_changed" | "sim_run" | "feedback_shown" | "answer_saved";
export type SignalValue = string | number | boolean;
export interface Signal {
  eventId: string;
  type: SignalType;
  occurredAt: string;
  actor: "user" | "system";
  fields: Record<string, SignalValue>;
}

interface ZoneSetup { terrain?: string; vegetation?: string; drought?: string }
// zones holds the first MAX_ZONES zones; zoneCount counts them all.
interface RunSetup { zones?: ZoneSetup[]; zoneCount?: number; windSpeedMph?: number; windDirection?: number; sparks?: number }
// A run's first start (createdAt ms), page visit, latest setup and pause; or ended until the next start.
export type RunMemory = { startedAt: number; visit?: string; paused?: true; setup: RunSetup } | { ended: true };
export interface RunEntry { interactiveId: string; run: RunMemory }
export interface SignalMemory {
  // the latest page visits seen, newest last
  pageVisits: string[];
  // the latest MAX_RUNS interactives' runs, newest last
  runs: RunEntry[];
  // labels already reported as unknown
  unknownLabels: string[];
}

export const newSignalMemory = (): SignalMemory => ({ pageVisits: [], runs: [], unknownLabels: [] });

export const MAX_ID = 64;
export const MAX_UNKNOWN_LABELS = 32;
export const MAX_PAGE_VISITS = 16;
export const MAX_RUNS = 16;
const WILDFIRE_HOST = "wildfire.concord.org";

export const runOf = (memory: SignalMemory, interactiveId: string): RunMemory | undefined =>
  memory.runs.find(entry => entry.interactiveId === interactiveId)?.run;
const own = (table: Record<string, string>, key: unknown): string | undefined =>
  typeof key === "string" && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;

const isWildfire = (url: unknown): boolean => {
  try {
    return typeof url === "string" && new URL(url).host === WILDFIRE_HOST;
  } catch (e) {
    return false;
  }
};

const TERRAIN: Record<string, string> = { Plains: "plains", Foothills: "foothills", Mountains: "mountains" };
const VEGETATION: Record<string, string> = {
  "Grass": "grass", "Shrub": "shrub", "Forest": "forest", "Forest With Suppression": "forest_with_suppression",
};
const DROUGHT: Record<string, string> = {
  "No Drought": "none", "Mild Drought": "mild", "Medium Drought": "medium", "Severe Drought": "severe",
};
export const LABEL_TABLES = { terrain: TERRAIN, vegetation: VEGETATION, drought: DROUGHT };

const ENDED_BY: Record<string, string> = {
  ByItself: "burned_out",
  SimulationRestarted: "restarted",
  SimulationReloaded: "reloaded",
  TopBarReloadButtonClicked: "reloaded",
};
const FEEDBACK_KIND: Record<string, string> = {
  HazbotFeedbackShown: "feedback",
  HazbotTourCompleted: "walkthrough_finished",
  HazbotTourDismissed: "walkthrough_closed",
};
const ZONE_SETTINGS: Array<[string, string]> = [
  ["terrain", "zone_terrain"], ["vegetation", "zone_vegetation"], ["moisture", "zone_drought"],
];
const MAX_ZONES = 3;

const id = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" && value.length <= MAX_ID ? value : undefined;

const inRange = (value: unknown, min: number, max: number): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : undefined;

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

// entries without the undefined ones, which neither a signal nor Firestore accepts
function defined<T>(entries: Record<string, T | undefined>): Record<string, T> {
  const kept: Record<string, T> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) {
      kept[key] = value;
    }
  }
  return kept;
}
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length <= MAX_ID ? value : undefined;

function label(table: Record<string, string>, value: unknown, memory: SignalMemory): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const known = own(table, value);
  if (known !== undefined) {
    return known;
  }
  if (!memory.unknownLabels.includes(value) && memory.unknownLabels.length < MAX_UNKNOWN_LABELS) {
    memory.unknownLabels.push(value);
    console.warn(`[chat] unknown Wildfire label ${JSON.stringify(value).slice(0, 80)} left out of a signal`);
  }
  return undefined;
}

// Wildfire logs wind speed in model units; the dial's MPH is speed / scaleFactor.
const mph = (wind: any): number | undefined => {
  const speed = finite(wind?.speed);
  const scale = finite(wind?.scaleFactor);
  return speed !== undefined && scale !== undefined && scale > 0 ? Math.round(speed / scale * 10_000) / 10_000 : undefined;
};

const setupOf = (data: Record<string, any>): RunSetup => defined<unknown>({
  zones: Array.isArray(data.zones)
    ? data.zones.slice(0, MAX_ZONES).map((z: any): ZoneSetup =>
      defined({ terrain: text(z?.terrainType), vegetation: text(z?.vegetation), drought: text(z?.droughtLevel) }))
    : undefined,
  zoneCount: Array.isArray(data.zones) ? data.zones.length : undefined,
  windSpeedMph: mph(data.wind),
  windDirection: finite(data.wind?.direction),
  sparks: Array.isArray(data.sparks) ? data.sparks.length : count(data.sparks),
});

function runFields(setup: RunSetup | undefined, outcome: any, memory: SignalMemory): Record<string, SignalValue | undefined> {
  const fields: Record<string, SignalValue | undefined> = {
    simulated_hours: inRange(outcome?.durationHours, 0, 10_000),
    towns_burned: Array.isArray(outcome?.towns) ? outcome.towns.filter((t: any) => t?.burned === true).length : undefined,
  };
  if (setup) {
    fields.wind_speed_mph = inRange(setup.windSpeedMph, 0, 500);
    fields.wind_direction_deg = inRange(setup.windDirection, 0, 360);
    fields.sparks = count(setup.sparks);
    fields.zones = setup.zoneCount;
    (setup.zones ?? []).forEach((zone, i) => {
      fields[`zone${i + 1}_terrain`] = label(TERRAIN, zone.terrain, memory);
      fields[`zone${i + 1}_vegetation`] = label(VEGETATION, zone.vegetation, memory);
      fields[`zone${i + 1}_drought`] = label(DROUGHT, zone.drought, memory);
    });
  }
  if (Array.isArray(outcome?.zones)) {
    outcome.zones.forEach((zone: any, i: number) => {
      const index = count(zone?.zoneIndex) ?? i;
      if (index < MAX_ZONES) {
        fields[`zone${index + 1}_burn_percent`] = inRange(zone?.burnPercentage, 0, 100);
      }
    });
  }
  return fields;
}

type Built = Omit<Signal, "eventId">;

function setRun(memory: SignalMemory, interactiveId: string, run: RunMemory) {
  memory.runs = [...memory.runs.filter(entry => entry.interactiveId !== interactiveId), { interactiveId, run }]
    .slice(-MAX_RUNS);
}

function actionSignals(doc: DocumentData, at: Date, memory: SignalMemory): Built[] {
  const action = doc.action;
  const data: Record<string, any> = doc.data && typeof doc.data === "object" ? doc.data : {};
  const interactiveId = typeof doc.interactive_id === "string" ? doc.interactive_id : undefined;
  if (typeof action !== "string" || !interactiveId || !isWildfire(doc.interactive_url)) {
    return [];
  }
  const run = runOf(memory, interactiveId);
  const visit = typeof doc.pageVisitId === "string" ? doc.pageVisitId : undefined;
  // Wildfire logs no end when its page is left mid-run, so a run lasts only within its page visit.
  const started = run && "startedAt" in run && run.visit === visit ? run : undefined;
  const occurredAt = at.toISOString();
  const interactive = id(interactiveId);
  const actor = tutorAssisted(action, data) ? "system" : "user";
  const setting = (name: string): Built =>
    ({ type: "setting_changed", occurredAt, actor, fields: defined<SignalValue>({ interactive_id: interactive, setting: name }) });

  if (action === "SimulationStarted") {
    // A start resumes the run only after a pause; the forwarder's coalescing can leave a run open.
    setRun(memory, interactiveId, {
      startedAt: started?.paused ? started.startedAt : at.getTime(), ...(visit !== undefined ? { visit } : {}),
      setup: setupOf(data),
    });
    return [];
  }
  if (action === "SimulationStopped") {
    if (started) {
      setRun(memory, interactiveId, { ...started, paused: true });
    }
    return [];
  }
  if (SETTING_ACTIONS.includes(action)) {
    if (action === "WindUpdated") {
      return [
        ...(data.speed !== undefined ? [setting("wind_speed")] : []),
        ...(data.angle !== undefined || data.direction !== undefined ? [setting("wind_direction")] : []),
      ];
    }
    if (action === "ZoneUpdated") {
      return ZONE_SETTINGS.filter(([field]) => data[field] !== undefined).map(([, name]) => setting(name));
    }
    return [setting("zone_count")];
  }
  if (RUN_ACTIONS.includes(action)) {
    // Wildfire logs SimulationEnded again for an ended run on Restart, Clear All and reload.
    if (run && "ended" in run) {
      return [];
    }
    // The top bar's reload logs SimulationEnded before any run.
    if (!started && !(typeof data.outcome?.durationHours === "number" && data.outcome.durationHours > 0)) {
      return [];
    }
    setRun(memory, interactiveId, { ended: true });
    const duration = started ? at.getTime() - started.startedAt : undefined;
    return [{
      type: "sim_run", occurredAt, actor, fields: defined<SignalValue>({
        interactive_id: interactive,
        run_id: id(doc.runId),
        ended_by: own(ENDED_BY, data.reason),
        duration_ms: duration !== undefined && duration >= 0 ? duration : undefined,
        ...runFields(started?.setup, data.outcome, memory),
      }),
    }];
  }
  if (FEEDBACK_ACTIONS.includes(action)) {
    return [{
      type: "feedback_shown", occurredAt, actor: "system", fields: defined<SignalValue>({
        interactive_id: interactive,
        rule_set_id: id(data.ruleSetId),
        kind: own(FEEDBACK_KIND, action),
        category: inRange(data.categoryId, 0, 1000),
        level: inRange(data.feedbackLevel, 1, 4),
      }),
    }];
  }
  return [];
}

// The signals one learner doc gives, with the memory it leaves. ids are the catalog ids of the doc's
// place, already translated. A doc's action signals are `<docId>`, or `<docId>:<n>` when it gives
// several; a new page visit's page_opened is `<docId>:page`.
export function signalsForDoc(doc: DocumentData, docId: string, ids: CatalogIds, memory: SignalMemory):
  { signals: Signal[]; memory: SignalMemory } {
  const next: SignalMemory = {
    pageVisits: [...memory.pageVisits],
    runs: memory.runs,
    unknownLabels: [...memory.unknownLabels],
  };
  const at = createdAtDate(doc.createdAt);
  const signals: Signal[] = [];
  const visit = typeof doc.pageVisitId === "string" && doc.pageVisitId !== "" ? doc.pageVisitId : undefined;
  if (visit !== undefined && !memory.pageVisits.includes(visit)) {
    next.pageVisits = [...memory.pageVisits, visit].slice(-MAX_PAGE_VISITS);
    signals.push({
      eventId: eventId(`${docId}:page`), type: "page_opened", occurredAt: at.toISOString(), actor: "user",
      fields: defined<SignalValue>({ page_id: id(ids.pageId) }),
    });
  }
  if (doc.kind === "log") {
    const built = actionSignals(doc, at, next);
    built.forEach((signal, n) =>
      signals.push({ ...signal, eventId: eventId(built.length === 1 ? docId : `${docId}:${n}`) }));
  }
  return { signals, memory: next };
}

// The first signal of a session: the activity it opens, and how many restored answers follow.
export function activityOpened(sessionId: string, ids: CatalogIds, restoredAnswers: number, at: Date): Signal {
  return {
    eventId: eventId(`${sessionId}:opened`),
    type: "activity_opened",
    occurredAt: at.toISOString(),
    actor: "system",
    fields: defined<SignalValue>({
      activity_id: id(ids.activityId),
      sequence_id: id(ids.sequenceId),
      restored_answers: count(restoredAnswers),
    }),
  };
}
