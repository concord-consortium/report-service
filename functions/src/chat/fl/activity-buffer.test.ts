import { flattenContext } from "../interactive-context";
import {
  AcceptedActivity, ActivityBuffer, BufferedEvent, MAX_EVENTS, NO_OBSERVATION, acceptInterval, addLogs, betweenTurnActivity,
  bufferOf, eventInterval, sentBuffer, fitToBytes, foldOne, forSession, forUnprepared, newBuffer,
} from "./activity-buffer";
import { contextFixture, settingChangesExample } from "./test-activity";
import { MAX_CONTEXT_BYTES, validateContext } from "./validate";

const AT = new Date("2026-12-15T12:00:00Z");
const AT_MS = AT.getTime();
let n = 0;
const log = (fields: Record<string, any> = {}) => ({
  id: `log-${++n}`, data: { kind: "log", action: "ButtonClicked", createdAt: AT_MS, ...fields },
});
const logs = (count: number, fields: Record<string, any> = {}) => Array.from({ length: count }, () => log(fields));
const names = (buffer: ActivityBuffer) => buffer.entries.map(e => e.event.name);
const cursors = (buffer: ActivityBuffer) => buffer.entries.map(e => e.event.observation_cursor);
const epoch = (buffer: ActivityBuffer) => ({ ...buffer, captureEpoch: "epoch-1" });

describe("addLogs and betweenTurnActivity", () => {
  it("gives each log an event, numbered from the accepted revision", () => {
    const buffer = addLogs(epoch(newBuffer("s1")), logs(3));
    const between = betweenTurnActivity(buffer);

    expect(between.events.map(e => e.observation_cursor)).toEqual(["1", "2", "3"]);
    expect(between).toMatchObject({
      capture_epoch: "epoch-1", from_revision: "0", to_revision: "3",
      completeness: { ...NO_OBSERVATION, coalesced: 0 },
    });
    expect(between.events[0]).toEqual({
      event_id: buffer.entries[0].event.event_id, observation_cursor: "1", name: "ButtonClicked", actor: "student",
      occurred_at: AT.toISOString(), run_id: null, details: {},
    });
  });

  it("reports an empty interval at the accepted revision when nothing is buffered", () => {
    expect(betweenTurnActivity({ ...newBuffer(), acceptedRevision: 4, nextCursor: 5 }))
      .toMatchObject({ from_revision: "4", to_revision: "4", events: [] });
  });

  it("keeps MAX_EVENTS events and counts the rest as coalesced", () => {
    const buffer = addLogs(newBuffer("s1"), logs(14));
    expect(buffer.entries).toHaveLength(MAX_EVENTS);
    expect(betweenTurnActivity(buffer).completeness.coalesced).toBe(2);
    expect(cursors(buffer)).toEqual(Array.from({ length: 12 }, (_, i) => String(i + 3)));
  });

  it("folds setting changes before older logs of any other kind", () => {
    const full = addLogs(newBuffer("s1"), [...logs(10), log({ action: "WindUpdated" }), log({ action: "ZoneUpdated" })]);
    const buffer = addLogs(full, logs(2));

    expect(names(buffer)).toEqual([...Array(12).fill("ButtonClicked")]);
    expect(buffer.folded.map(f => f.revision)).toEqual([11, 12]);
    expect(buffer.folded.every(f => !f.run)).toBe(true);
  });

  it("keeps run events while any other can fold, then folds them oldest first", () => {
    const runs = [log({ action: "SimulationEnded" }), log({ action: "Other", observation: { completedRun: true } })];
    const withRuns = addLogs(newBuffer("s1"), [...runs, ...logs(10)]);
    const kept = addLogs(withRuns, logs(1));
    expect(names(kept).slice(0, 2)).toEqual(["SimulationEnded", "Other"]);
    expect(kept.folded).toEqual([{ logId: withRuns.entries[2].event.event_id, run: false, revision: 3 }]);

    const runLogs = logs(13, { action: "SimulationEnded" });
    const onlyRuns = addLogs(newBuffer("s1"), runLogs);
    expect(onlyRuns.folded).toEqual([{ logId: runLogs[0].id, run: true, revision: 1 }]);
    expect(cursors(onlyRuns)[0]).toBe("2");
  });

  it("runs the interval to the newest revision when the newest event is the one folded", () => {
    const buffer = addLogs(newBuffer("s1"), [...logs(12, { action: "SimulationEnded" }), log({ action: "WindUpdated" })]);
    expect(names(buffer)).not.toContain("WindUpdated");
    expect(cursors(buffer)[11]).toBe("12");
    expect(betweenTurnActivity(buffer)).toMatchObject({ to_revision: "13", completeness: { coalesced: 1 } });
    const accepted = acceptInterval(buffer, { capture_epoch: buffer.captureEpoch, to_revision: "13" });
    expect(accepted).toMatchObject({ entries: [], folded: [], coalesced: 0 });
  });

  it("names at most MAX_FOLDED folds and counts the rest, keeping them until all are accepted", () => {
    const buffer = addLogs(newBuffer("s1"), logs(217));
    expect(buffer.folded).toHaveLength(200);
    expect(buffer.foldOverflow).toBe(5);
    expect(betweenTurnActivity(buffer).completeness).toMatchObject({ coalesced: 205, dropped: 0 });

    const some = acceptInterval(buffer, { capture_epoch: buffer.captureEpoch, to_revision: "100" });
    expect(some.foldOverflow).toBe(5);
    expect(some.coalesced).toBe(100 + 5);
    const named = acceptInterval(buffer, { capture_epoch: buffer.captureEpoch, to_revision: "200" });
    expect(named).toMatchObject({ folded: [], coalesced: 5, foldOverflow: 5 });
    const all = acceptInterval(buffer, { capture_epoch: buffer.captureEpoch, to_revision: "217" });
    expect(all).toMatchObject({ folded: [], coalesced: 0 });
    expect(all.foldOverflow).toBeUndefined();
    expect(all.foldOverflowTo).toBeUndefined();
  });

  it("folds a completed run's log as a run whatever its action", () => {
    const buffer = addLogs(newBuffer("s1"), [log({ action: "WindUpdated", observation: { completedRun: true } }), ...logs(12)]);
    expect(names(buffer)[0]).toBe("WindUpdated");
    expect(buffer.folded[0].run).toBe(false);
    const runs = logs(13, { action: "WindUpdated", observation: { completedRun: true } });
    expect(addLogs(newBuffer("s1"), runs).folded).toEqual([{ logId: runs[0].id, run: true, revision: 1 }]);
  });

  it("picks the oldest setting change, else the oldest other log, else the oldest run's event, else the oldest", () => {
    expect(foldOne([{ fold: "run" }, { fold: "other" }, { fold: "setting" }, { fold: "setting" }])).toBe(2);
    expect(foldOne([{ fold: "run" }, { fold: "other" }, { fold: "other" }])).toBe(1);
    expect(foldOne([{ fold: "run" }, { fold: "run" }])).toBe(0);
    expect(foldOne([{ fold: "outcome" }, { fold: "run" }])).toBe(1);
    expect(foldOne([{ fold: "outcome" }, { fold: "outcome" }])).toBe(0);
  });

  describe("a log the tutor's suggestion caused", () => {
    const eventOf = (fields: Record<string, any>) => addLogs(newBuffer("s1"), [log(fields)]).entries[0].event;

    it("an assisted WindUpdated is the system's", () => {
      expect(eventOf({ action: "WindUpdated", data: { speed: 12, assisted: true } }).actor).toBe("system");
    });

    it("an unassisted WindUpdated is still the student's", () => {
      expect(eventOf({ action: "WindUpdated", data: { speed: 12 } }).actor).toBe("student");
      expect(eventOf({ action: "WindUpdated", data: { speed: 12, assisted: false } }).actor).toBe("student");
    });

    it("an AssistedChange from the tutor is the system's and one from a test is the student's", () => {
      expect(eventOf({ action: "AssistedChange", data: { source: "tutor", setting: "wind-speed" } }).actor).toBe("system");
      expect(eventOf({ action: "AssistedChange", data: { source: "test", setting: "wind-speed" } }).actor).toBe("student");
      expect(eventOf({ action: "WindUpdated", data: { speed: 12, source: "tutor" } }).actor).toBe("student");
    });

    it("an assisted event carries no initiated_by", () => {
      expect(eventOf({ action: "WindUpdated", data: { speed: 12, assisted: true } })).not.toHaveProperty("initiated_by");
    });
  });

  it("cuts the name, names a log with no action, marks feedback as the system's and reads its run", () => {
    const [long, none, feedback, empty, run, tooLong] = addLogs(newBuffer("s1"), [
      log({ action: "😀".repeat(90) }), log({ action: undefined }), log({ action: "HazbotTourCompleted" }),
      log({ runId: "" }), log({ runId: "run-7" }), log({ runId: "r".repeat(129) }),
    ]).entries.map(e => e.event);
    expect(long.name).toBe("😀".repeat(80));
    expect(none.name).toBe("InteractiveLog");
    expect(feedback.actor).toBe("system");
    expect(empty.run_id).toBeNull();
    expect(run.run_id).toBe("run-7");
    expect(tooLong.run_id).toBeNull();
  });

  it("keeps a doc id of up to 128 characters as the event id and hashes a longer one", () => {
    const [kept, hashed] = addLogs(newBuffer("s1"), [
      { id: "d".repeat(128), data: { action: "A", createdAt: AT_MS } },
      { id: "d".repeat(129), data: { action: "A", createdAt: AT_MS } },
    ]).entries;
    expect(kept.event.event_id).toBe("d".repeat(128));
    expect(hashed.event.event_id).toMatch(/^h-[0-9a-f]{40}$/);
  });

  it("flattens the log's value and data into its details", () => {
    const fields = { value: "7", data: { zone: { moisture: "low", terrain: ["hills", "plains"] } } };
    const [entry] = addLogs(newBuffer("s1"), [log(fields)]).entries;
    expect(entry.event.details).toEqual(flattenContext({ value: fields.value, data: fields.data }).snapshot);
    expect(Object.keys(entry.event.details)).toHaveLength(4);
  });

  it("validates inside a context packet", () => {
    const between = betweenTurnActivity(addLogs(newBuffer("s1"), logs(14, { data: { a: 1, b: "two" } })));
    expect(validateContext({ ...contextFixture(), between_turn_activity: between })).toEqual({ ok: true, errors: [] });
  });
});

describe("acceptInterval", () => {
  const buffer = epoch(addLogs(newBuffer("s1"), logs(3)));

  it("drops the events at or below an accepted revision of its epoch", () => {
    const accepted = acceptInterval(buffer, { capture_epoch: "epoch-1", to_revision: "2" });
    expect(cursors(accepted)).toEqual(["3"]);
    expect(accepted.acceptedRevision).toBe(2);
    expect(betweenTurnActivity(accepted).from_revision).toBe("2");
  });

  it.each([
    ["another epoch", { capture_epoch: "epoch-2", to_revision: "2" }],
    ["a non-numeric revision", { capture_epoch: "epoch-1", to_revision: "two" }],
    ["no answer", null],
  ] as Array<[string, AcceptedActivity | null]>)("changes nothing for %s", (_label, accepted) => {
    expect(acceptInterval(buffer, accepted)).toBe(buffer);
  });

  it("keeps the folds above the accepted revision, and counts only them as coalesced", () => {
    const folded = addLogs(newBuffer("s1"), logs(15));
    const accepted = acceptInterval(folded, { capture_epoch: folded.captureEpoch, to_revision: "2" });
    expect(accepted.folded.map(f => f.revision)).toEqual([3]);
    expect(accepted.coalesced).toBe(1);
  });
});

describe("bufferOf", () => {
  it("keeps the epoch and revision of an interval saved before logs were buffered", () => {
    expect(bufferOf({ interval: { captureEpoch: "e-214", acceptedRevision: 5 } })).toEqual({
      captureEpoch: "e-214", acceptedRevision: 5, nextCursor: 6, coalesced: 0, entries: [], folded: [],
    });
  });

  it("returns a saved buffer, and starts one for a state with neither", () => {
    const buffer = newBuffer("s1");
    expect(bufferOf({ buffer })).toBe(buffer);
    expect(bufferOf({})).toMatchObject({ acceptedRevision: 0, nextCursor: 1, entries: [] });
  });
});

describe("sentBuffer", () => {
  const buffer = epoch(addLogs(newBuffer("s1"), logs(2)));

  it("keeps the conversation's buffer for a body of its epoch", () => {
    expect(sentBuffer(buffer, "s1", betweenTurnActivity(buffer))).toBe(buffer);
  });

  it("follows a rebuilt interval with the events buffered since for the same session", () => {
    const sent = { ...betweenTurnActivity(newBuffer("s1")), capture_epoch: "epoch-sent", from_revision: "0", to_revision: "2" };
    const later = addLogs(newBuffer("s1"), logs(2));
    const rebuilt = sentBuffer(later, "s1", sent);
    expect(rebuilt).toMatchObject({ captureEpoch: "epoch-sent", acceptedRevision: 0, nextCursor: 5 });
    expect(cursors(rebuilt)).toEqual(["3", "4"]);
    expect(cursors(acceptInterval(rebuilt, { capture_epoch: "epoch-sent", to_revision: "2" }))).toEqual(["3", "4"]);
  });

  it("moves the newest unnamed fold's revision with the events it follows", () => {
    const sent = { ...betweenTurnActivity(newBuffer("s1")), capture_epoch: "epoch-sent", from_revision: "0", to_revision: "10" };
    const rebuilt = sentBuffer(addLogs(newBuffer("s1"), logs(217)), "s1", sent);
    expect(rebuilt).toMatchObject({ foldOverflow: 5, foldOverflowTo: 215 });
    expect(acceptInterval(rebuilt, { capture_epoch: "epoch-sent", to_revision: "214" }).foldOverflow).toBe(5);
  });

  it("carries none of an event turn's own logs past a body built from another epoch of the same session", () => {
    const other = addLogs(newBuffer("s0"), logs(1));
    const unit = [log(), log({ action: "SimulationEnded" })];
    const observation = (cursor: string): BufferedEvent => ({
      event_id: "opportunity", observation_cursor: cursor, name: "APOpportunityObserved", actor: "system",
      occurred_at: AT.toISOString(), run_id: null, details: {},
    });
    const built = addLogs(forSession(other, "s1", "k"), unit);
    const sent = eventInterval(built, NO_OBSERVATION, new Set(), observation);
    const again = addLogs(forSession(other, "s1", "k"), unit);
    const kept = { ...again, nextCursor: again.nextCursor + 1 };
    expect(kept.captureEpoch).not.toBe(sent.capture_epoch);

    const accepted = acceptInterval(sentBuffer(kept, "s1", sent, false),
      { capture_epoch: sent.capture_epoch, to_revision: sent.to_revision });

    expect(accepted).toMatchObject({ captureEpoch: sent.capture_epoch, acceptedRevision: 3, nextCursor: 4, entries: [] });
  });

  it("rebuilds the interval of a body from another epoch", () => {
    const sent = { ...betweenTurnActivity(buffer), capture_epoch: "epoch-sent", from_revision: "4", to_revision: "6" };
    expect(sentBuffer(newBuffer(), "s9", sent)).toEqual({
      sessionId: "s9", captureEpoch: "epoch-sent", acceptedRevision: 4, nextCursor: 7, coalesced: 0, entries: [], folded: [],
    });
  });
});

describe("forSession", () => {
  it("keeps the buffer of the same session, adopts one of no session, and starts a new epoch for another", () => {
    const buffer = addLogs(newBuffer("s1"), logs(2));
    expect(forSession(buffer, "s1", "k")).toBe(buffer);
    expect(forSession({ ...buffer, sessionId: undefined }, "s2", "k")).toMatchObject({ sessionId: "s2", captureEpoch: buffer.captureEpoch });
    const other = forSession(buffer, "s2", "k");
    expect(other).toMatchObject({ sessionId: "s2", acceptedRevision: 0, nextCursor: 1, entries: [] });
    expect(other.captureEpoch).not.toBe(buffer.captureEpoch);
  });

  it("adopts a buffer of no session only for the activity record it was collected in", () => {
    const unprepared = addLogs(forUnprepared(newBuffer(), "a"), logs(2));
    const adopted = forSession(unprepared, "s1", "a");
    expect(adopted).toMatchObject({ sessionId: "s1", captureEpoch: unprepared.captureEpoch, entries: unprepared.entries });
    expect(adopted.recordKey).toBeUndefined();
    const other = forSession(unprepared, "s1", "b");
    expect(other).toMatchObject({ sessionId: "s1", entries: [] });
    expect(other.captureEpoch).not.toBe(unprepared.captureEpoch);
  });
});

describe("forUnprepared", () => {
  it("keeps a buffer of no session for its own activity record and starts a new one for another", () => {
    const unprepared = addLogs(forUnprepared(newBuffer(), "a"), logs(2));
    expect(forUnprepared(unprepared, "a")).toEqual(unprepared);
    expect(forUnprepared(unprepared, "b")).toMatchObject({ recordKey: "b", entries: [] });
    expect(forUnprepared(addLogs(newBuffer("s1"), logs(1)), "a")).toMatchObject({ recordKey: "a", entries: [] });
  });
});

describe("fitToBytes", () => {
  it("folds events until the context fits", () => {
    const wide = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, "€".repeat(64)]));
    const buffer = addLogs(newBuffer("s1"), logs(12, { data: wide }));
    const build = (b: ActivityBuffer) => ({ ...contextFixture(), between_turn_activity: betweenTurnActivity(b) });

    const { context, buffer: fitted } = fitToBytes(buffer, build);

    expect(Buffer.byteLength(JSON.stringify(context), "utf8")).toBeLessThanOrEqual(MAX_CONTEXT_BYTES);
    expect(fitted.entries.length).toBeLessThan(12);
    expect(fitted.folded).toHaveLength(12 - fitted.entries.length);
    expect(validateContext(context)).toEqual({ ok: true, errors: [] });
  });

  it("leaves unsaved answers out of the context's size, so they never fold an event", () => {
    const answers = Array.from({ length: 20 }, (_, i) => ({ question_id: `q${i}`, text: "a".repeat(740), saved_before_ms: i }));
    const wide = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, "€".repeat(64)]));
    const buffer = addLogs(newBuffer("s1"), logs(6, { data: wide }));
    const { context, buffer: fitted } = fitToBytes(buffer, b => ({
      ...contextFixture(), between_turn_activity: betweenTurnActivity(b), unsaved_answers: answers,
    }));

    expect(Buffer.byteLength(JSON.stringify(context), "utf8")).toBeGreaterThan(MAX_CONTEXT_BYTES);
    expect(context.unsaved_answers).toBe(answers);
    expect(fitted).toBe(buffer);
    expect(validateContext(context)).toEqual({ ok: true, errors: [] });
  });
});

describe("eventInterval", () => {
  const observation = (cursor: string): BufferedEvent => ({
    event_id: "opportunity-x", observation_cursor: cursor, name: "APOpportunityObserved", actor: "system",
    occurred_at: AT.toISOString(), run_id: "run-1", details: { current: true },
  });
  const flags = (dropped = 0) => ({ collection_active: true, unknown_periods: false, dropped });
  const none = new Set<string>();

  it("ends the interval with the observation at the revision after the buffer's last", () => {
    const buffer = addLogs(epoch(newBuffer()), logs(2));

    const between = eventInterval(buffer, flags(), none, observation);

    expect(between.events.map(e => e.observation_cursor)).toEqual(["1", "2", "3"]);
    expect(between.events[2].name).toBe("APOpportunityObserved");
    expect(between).toMatchObject({ from_revision: "0", to_revision: "3" });
    expect(validateContext({ ...contextFixture(), between_turn_activity: between }).ok).toBe(true);
  });

  it("folds one more event from a full buffer, keeping the observation among the 12", () => {
    const buffer = addLogs(epoch(newBuffer()), logs(13, { action: undefined }));
    expect(buffer.coalesced).toBe(1);

    const between = eventInterval(buffer, flags(), new Set(buffer.folded.map(f => f.logId)), observation);

    expect(between.events).toHaveLength(MAX_EVENTS);
    expect(between.events.slice(-1)[0].name).toBe("APOpportunityObserved");
    expect(between.events[0].observation_cursor).toBe("3");
    expect(between).toMatchObject({ to_revision: "14", completeness: { coalesced: 2 } });
    expect(validateContext({ ...contextFixture(), between_turn_activity: between }).ok).toBe(true);
  });

  it("adds to the log's dropped each folded log not accepted as an upload, and each folded run", () => {
    const settings = addLogs(epoch(newBuffer()), logs(13, { action: "WindUpdated" }));
    const ids = settings.folded.map(f => f.logId);
    expect(ids).toHaveLength(1);
    const accepted = (set: string[]) => eventInterval(settings, flags(), new Set(set), observation).completeness;

    expect(accepted([...ids, settings.entries[0].event.event_id])).toMatchObject({ dropped: 0, coalesced: 2 });
    expect(accepted(ids)).toMatchObject({ dropped: 1, coalesced: 2 });
    expect(accepted([])).toMatchObject({ dropped: 2, coalesced: 2 });

    const runs = addLogs(epoch(newBuffer()), logs(13, { action: "SimulationEnded" }));
    const all = new Set([...runs.folded.map(f => f.logId), ...runs.entries.map(e => e.event.event_id)]);
    expect(eventInterval(runs, flags(), all, observation).completeness).toMatchObject({ dropped: 2, coalesced: 2 });
  });

  it("passes the log's dropped through when nothing is folded", () => {
    const between = eventInterval(addLogs(epoch(newBuffer()), logs(2)), flags(2), none, observation);

    expect(between.completeness).toEqual({ collection_active: true, unknown_periods: false, dropped: 2, coalesced: 0 });
  });
});

describe("a tutor suggestion's outcome log", () => {
  const setWind = settingChangesExample("set-wind-speed");
  const placeSpark = settingChangesExample("place-spark");
  const eventsOf = (example: any) => example.result_in_next_context.between_turn_activity.events;
  const { event_id: _i, observation_cursor: _c, occurred_at: _o, ...applied } = eventsOf(setWind)[0];
  const { event_id: _j, observation_cursor: _d, occurred_at: _p, ...sparked } = eventsOf(placeSpark)[0];
  const EXAMPLES: Array<[string, any]> = [
    ["setting_change applied", applied],
    ["setting_change rejected", setWind.alternatives.student_declines],
    ["setting_change failed", setWind.alternatives.change_fails],
    ["setting_change closed without an answer", setWind.alternatives.closed_without_an_answer],
    ["action_result applied", sparked],
    ["action_result rejected", placeSpark.alternatives.student_declines],
  ];
  const outcomeLog = ({ name, details, directive_id, command_id, authorization_ref, outcome: result }: any) => log({
    action: name, data: { directive_id, command_id, authorization_ref, outcome: result, details },
  });
  const outcome = (over: Record<string, unknown> = {}, details: Record<string, unknown> = { ...applied.details }) =>
    outcomeLog({ ...applied, ...over, details });

  beforeEach(() => jest.spyOn(console, "warn").mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it.each(EXAMPLES)("turns the example's %s log into the example's event", (_label, expected) => {
    const { event_id: _e, observation_cursor: _oc, occurred_at: _at, ...event } =
      addLogs(newBuffer("s1"), [outcomeLog(expected)]).entries[0].event;
    expect(event).toEqual({ run_id: null, ...expected });
  });

  it("builds a context with each example's event that passes validateContext", () => {
    const buffer = addLogs(epoch(newBuffer("s1")), EXAMPLES.map(([, e]) => outcomeLog(e)));
    expect(buffer.entries).toHaveLength(EXAMPLES.length);
    expect(validateContext({ ...contextFixture(), between_turn_activity: betweenTurnActivity(buffer) }))
      .toEqual({ ok: true, errors: [] });
  });

  it.each<[string, any]>([
    ["no directive_id", outcome({ directive_id: undefined })],
    ["an empty command_id", outcome({ command_id: "" })],
    ["a 129-character authorization_ref", outcome({ authorization_ref: "x".repeat(129) })],
    ["an unknown outcome", outcome({ outcome: "done" })],
    ["a details key too many", outcome({}, { ...applied.details, extra: 1 })],
    ["a details key too few", outcome({}, { target_id: "wind-speed", requested: 10, from: 0 })],
    ["a rejected setting_change whose to differs from from", outcome({ outcome: "rejected" })],
    ["a failed setting_change whose to differs from from", outcome({ outcome: "failed" })],
    ["a detail that is an object", outcome({}, { ...applied.details, requested: { v: 10 } })],
    ["a 65-character detail string", outcome({}, { ...applied.details, to: "x".repeat(65) })],
    ["a numeric target_id", outcome({}, { ...applied.details, target_id: 7 })],
  ])("leaves out an outcome log with %s, taking no revision", (_label, bad) => {
    const buffer = addLogs(newBuffer("s1"), [bad, log()]);
    expect(buffer.entries.map(e => e.event.name)).toEqual(["ButtonClicked"]);
    expect(buffer.nextCursor).toBe(2);
    expect(console.warn).toHaveBeenCalledWith(`[fl] outcome log ${bad.id} left out: not the contract's setting_change`);
  });

  it("counts an id's and a detail string's length in code points, as the schema does", () => {
    const keptLog = outcome({ directive_id: "\u{1F525}".repeat(128) }, { ...applied.details, to: "\u{1F525}".repeat(64) });
    const longLog = outcome({ command_id: "\u{1F525}".repeat(129) });
    const buffer = addLogs(newBuffer("s1"), [keptLog, longLog]);
    expect(buffer.entries.map(e => e.event.directive_id)).toEqual(["\u{1F525}".repeat(128)]);
    expect(buffer.entries[0].event.details.to).toBe("\u{1F525}".repeat(64));
  });

  it("folds the oldest other log, not an outcome, when a thirteenth event arrives", () => {
    const buffer = addLogs(newBuffer("s1"), [outcomeLog(applied), ...logs(11), log({ action: "Last" })]);
    expect(names(buffer)[0]).toBe("setting_change");
    expect(buffer.coalesced).toBe(1);
  });

  it("folds a run's event before an outcome", () => {
    const buffer = addLogs(newBuffer("s1"), [outcomeLog(applied), ...logs(12, { action: "SimulationEnded" })]);
    expect(names(buffer)[0]).toBe("setting_change");
    expect(buffer.folded[0].run).toBe(true);
  });

  it("folds the oldest outcome only when all twelve are outcomes", () => {
    const outcomes = Array.from({ length: 13 }, () => outcomeLog(applied));
    const buffer = addLogs(newBuffer("s1"), outcomes);
    expect(buffer.folded.map(f => f.logId)).toEqual([outcomes[0].id]);
  });

  it("fitToBytes folds other events before an outcome", () => {
    const wide = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, "€".repeat(64)]));
    const buffer = addLogs(newBuffer("s1"), [outcomeLog(applied), ...logs(11, { data: wide })]);
    const { buffer: fitted } = fitToBytes(buffer, b => ({ ...contextFixture(), between_turn_activity: betweenTurnActivity(b) }));
    expect(fitted.entries.length).toBeLessThan(12);
    expect(names(fitted)[0]).toBe("setting_change");
  });

  it("eventInterval makes room for the observation by folding another event", () => {
    const buffer = addLogs(epoch(newBuffer()), [outcomeLog(applied), ...logs(11)]);
    const observation = (cursor: string): BufferedEvent => ({
      event_id: "opportunity-x", observation_cursor: cursor, name: "APOpportunityObserved", actor: "system",
      occurred_at: AT.toISOString(), run_id: null, details: {},
    });
    const between = eventInterval(buffer, NO_OBSERVATION, new Set(), observation);
    expect(between.events.map(e => e.name)).toEqual(["setting_change", ...Array(10).fill("ButtonClicked"), "APOpportunityObserved"]);
  });

  it("an ordinary log keeps no outcome fields", () => {
    const [event] = addLogs(newBuffer("s1"), [log({ data: {
      directive_id: "d", command_id: "c", authorization_ref: "a", outcome: "applied", details: { target_id: "x", requested: 1 },
    } })]).entries.map(e => e.event);
    expect(event).not.toHaveProperty("initiated_by");
    expect(event).not.toHaveProperty("directive_id");
    expect(event).not.toHaveProperty("outcome");
    expect(event.actor).toBe("student");
  });
});
