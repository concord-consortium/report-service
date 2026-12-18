// Runs under `npm run test:emulator`; self-skips without FIRESTORE_EMULATOR_HOST.
import * as admin from "firebase-admin";

import { clearActivityCache, getActivityResource } from "../fetch-activity";
import { handleMessageCreate } from "../handle-create";
import { answerSignal, questionEmbeds } from "./attention-answers";
import { ATTENTION_QUEUE, QueuedSignal, queueInTransaction } from "./attention-queue";
import { ATTENTION_BATCHES, ATTENTION_RECEIPTS, uploadOnce } from "./attention-upload";
import { clearCatalogCache } from "./catalog";
import { createFlClient } from "./client";
import {
  FL_EVENT_TURN_DEADLINE_MS, FL_REQUEST_TIMEOUT_MS, FL_SIGNAL_MAX_AGE_MS, FL_UPLOAD_MIN_CALL_MS, FL_UPLOAD_REFUSED_MS,
} from "./constants";
import { WILDFIRE_INTERACTIVE, WILDFIRE_URL, assistants, flHarness, serveActivities } from "./emulator-harness";
import { classFlStateOf } from "./session";
import { FlStub, startFlStub } from "./stub";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(30000);

const B = "https://authoring.concord.org";

describeEmu("Attention uploads [emulator]", () => {
  let db: admin.firestore.Firestore;
  let stub: FlStub;
  let restoreFetch: () => void;
  let t: number;
  const clock = () => t;

  beforeAll(() => {
    if (!admin.apps.length) {
      admin.initializeApp({ projectId: "report-service-dev" });
    }
    db = admin.firestore();
  });

  beforeEach(async () => {
    stub = await startFlStub();
    restoreFetch = serveActivities();
    t = Date.now();
  });

  afterEach(async () => {
    restoreFetch();
    await stub.close();
    clearActivityCache();
    clearCatalogCache();
    jest.restoreAllMocks();
  });

  const { depsFor, student, recordOf } = flHarness(() => db, () => stub, "fl-upload-uid");
  const bothOn = { config: assistants({ uploadInteractiveLogs: true, uploadInteractiveState: true }), memoryKeySet: true,
    now: clock };
  type Student = ReturnType<typeof student>;
  type Offering = ReturnType<Student["offering"]>;

  const uploads = () => stub.requests.filter(r => r.route === "attention");
  const sent = (i: number) => JSON.parse(uploads()[i].body);
  const types = (i: number) => sent(i).events.map((e: any) => e.type);
  const queueOf = async (s: Student) => (await s.classRef.collection(ATTENTION_QUEUE).get()).docs;
  const batchesOf = async (s: Student) => (await s.classRef.collection(ATTENTION_BATCHES).get()).docs;
  const stateOf = async (s: Student) => classFlStateOf(await s.classRef.get()).attention ?? {};
  const wind = (speed: number) => ({
    action: "WindUpdated", interactive_id: WILDFIRE_INTERACTIVE, interactive_url: WILDFIRE_URL, data: { speed },
  });
  const later = (ms = 5_000) => {
    t += ms;
  };

  // A student whose session is prepared and whose first upload (from log `l0`) is made, the clock then
  // moved past the spacing.
  const started = async (offeringId: string, opts = bothOn) => {
    const s = student({ clock });
    const o = s.offering(offeringId);
    const { deps } = depsFor(opts);
    await handleMessageCreate(await o.sendLog("l0", wind(1)), o.conversation, deps);
    later();
    const sessionId = (await recordOf(s.classRef, o))?.sessionId as string;
    return { s, o, deps, sessionId };
  };

  // Queues answer signals for questions q1, q2 and so on of the session directly.
  const queueAnswers = async (s: Student, o: Offering, sessionId: string, texts: string[], first = 1) => {
    const queued: QueuedSignal[] = texts.map((text, i) =>
      answerSignal(`a${first + i}`, new Date(t + i), `q${first + i}`, { answerText: text, cleared: false }));
    await db.runTransaction(async tx => {
      queueInTransaction(tx, s.classRef, { activityId: "14384", sessionId, entryId: "wildfire-855" }, queued);
    });
  };

  const upload = (s: Student, deadline = Date.now() + 5_000) => uploadOnce({
    classRef: s.classRef, deadline, now: clock, allowed: () => true,
    client: createFlClient({
      baseUrl: stub.url, assignmentId: "asg_test", apiKey: "key_test", fetchImpl: fetch,
      memory: { apiKey: "mem_test", assignmentId: "asg_memory_test" },
    }),
  });

  it("uploads a new session's restored answers right after its activity_opened, ahead of the opening log's signals", async () => {
    const s = student({ clock });
    const o = s.offering("740");
    await Promise.all(["374894", "374892"].map(n => db.collection("sources/s/answers").doc(`req-740-${n}`).set({
      ...o.owner, question_id: `managed_interactive_${n}`, id: `req-740-${n}`, submitted: null, report_state: "{}",
      type: "open_response_answer", answer: `answer ${n}`,
    })));

    await handleMessageCreate(await o.sendLog("l0", wind(1)), o.conversation, depsFor(bothOn).deps);

    expect(uploads()).toHaveLength(1);
    expect(types(0)).toEqual(["activity_opened", "answer_saved", "answer_saved", "page_opened", "setting_changed"]);
    expect(sent(0).events[0].fields.restored_answers).toBe(2);
  });

  it("uploads at idle only with a request's time left of the drain's limit and no student's message waiting", async () => {
    const { s, o, sessionId } = await started("746");
    await queueAnswers(s, o, sessionId, ["first"]);
    const { provider } = depsFor(bothOn);
    const idle = (startedAt: number, waiting = false) => provider.atIdle!({
      conversation: o.conversation, owner: o.owner, turnPending: false, startedAt, failing: false,
      studentWaiting: async () => waiting,
    });

    await idle(Date.now() - FL_EVENT_TURN_DEADLINE_MS + FL_REQUEST_TIMEOUT_MS - 1_000);
    expect(uploads()).toHaveLength(1);
    await idle(Date.now(), true);
    expect(uploads()).toHaveLength(1);
    await idle(Date.now());
    expect(uploads()).toHaveLength(2);
  });

  it("uploads the session's first signals at idle, numbered from 1 in a new stream, and empties the queue", async () => {
    const { s, o, sessionId } = await started("701");

    expect(uploads()).toHaveLength(1);
    expect(types(0)).toEqual(["activity_opened", "page_opened", "setting_changed"]);
    const body = sent(0);
    expect(body.events.map((e: any) => e.seq)).toEqual([1, 2, 3]);
    expect(body.events.every((e: any) => e.session_ref === sessionId)).toBe(true);
    expect(body.stream_epoch).toBe((await stateOf(s)).streamEpoch);
    expect(uploads()[0].headers["idempotency-key"]).toBe(`${body.batch_id}:k1`);
    expect(await queueOf(s)).toHaveLength(0);
    expect(await batchesOf(s)).toHaveLength(0);
    const record = await recordOf(s.classRef, o);
    expect(record?.acceptedLogs).toEqual(["l0"]);
    expect(record?.firstUploadAt).toBe(t - 5_000);
  });

  it("makes no upload less than 5 seconds after the last, without waiting, and the next drain sends what waits", async () => {
    const { s, o, deps } = await started("702");
    later(-3_000);

    const begun = Date.now();
    await handleMessageCreate(await o.sendLog("l1", wind(2)), o.conversation, deps);

    expect(Date.now() - begun).toBeLessThan(1_000);
    expect(uploads()).toHaveLength(1);
    expect(await queueOf(s)).toHaveLength(1);

    await handleMessageCreate(await o.sendLog("l2", wind(3)), o.conversation, deps);
    later(3_000);
    await handleMessageCreate(await o.sendLog("l3", wind(4)), o.conversation, deps);

    expect(uploads()).toHaveLength(2);
    expect(sent(1).events.map((e: any) => [e.type, e.seq, e.fields.setting])).toEqual([["setting_changed", 4, "wind_speed"]]);
    expect((await recordOf(s.classRef, o))?.acceptedLogs).toEqual(["l0", "l1", "l2", "l3"]);
  });

  it("keeps 20 forwarded logs, one every 3 seconds, to one upload per 5 seconds, and one more drain sends the last", async () => {
    const { s, o, deps } = await started("703");
    const times = [t - 5_000];
    const visit = async (id: string) => {
      const before = uploads().length;
      await handleMessageCreate(await o.sendLog(id, { action: "Unrelated", pageVisitId: `pv-${id}` }), o.conversation, deps);
      if (uploads().length > before) {
        times.push(t);
      }
    };
    for (let i = 1; i <= 20; i++) {
      later(3_000);
      await visit(`l${i}`);
    }
    later(5_000);
    await visit("l21");

    expect(times.length).toBeGreaterThan(10);
    for (let i = 1; i < times.length; i++) {
      expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(5_000);
    }
    const sentIds = uploads().flatMap((_, i) => sent(i).events.map((e: any) => e.event_id));
    for (let i = 1; i <= 21; i++) {
      expect(sentIds).toContain(`l${i}:page`);
    }
    expect(await queueOf(s)).toHaveLength(0);
  });

  it("sends a batch that had no answer again, same bytes and key, before newer signals", async () => {
    const { s, o, deps } = await started("704");
    stub.script("attention", { body: { code: "UNAVAILABLE" }, status: 503 });
    await handleMessageCreate(await o.sendLog("l1", wind(2)), o.conversation, deps);
    later(2_000);
    await handleMessageCreate(await o.sendLog("l2", wind(3)), o.conversation, deps);
    later(3_000);
    await handleMessageCreate(await o.sendLog("l3", { action: "Unrelated" }), o.conversation, deps);

    expect(uploads()).toHaveLength(3);
    expect(uploads()[2].body).toBe(uploads()[1].body);
    expect(uploads()[2].headers["idempotency-key"]).toBe(uploads()[1].headers["idempotency-key"]);
    expect(await queueOf(s)).toHaveLength(1);
  });

  it.each<[string, any, string]>([
    ["no answer", { hang: true }, "kept: ForeverLearning /v1/attention/events failed: AbortError"],
    ["408", { body: {}, status: 408 }, "kept: 408 "],
    ["425", { body: {}, status: 425 }, "kept: 425 "],
    ["a 503", { body: { code: "UNAVAILABLE" }, status: 503 }, "kept: 503 UNAVAILABLE"],
    ["a success with no receipt", { body: {}, status: 200 }, "kept: 200 "],
    ["409 REQUEST_IN_PROGRESS", { body: { code: "REQUEST_IN_PROGRESS" }, status: 409 }, "kept: 409 REQUEST_IN_PROGRESS"],
    ["409 DEVELOPER_REQUEST_IN_PROGRESS", { body: { code: "DEVELOPER_REQUEST_IN_PROGRESS" }, status: 409 },
      "kept: 409 DEVELOPER_REQUEST_IN_PROGRESS"],
    ["409 DEVELOPER_MEMORY_CONFLICT", { body: { code: "DEVELOPER_MEMORY_CONFLICT" }, status: 409 },
      "kept: 409 DEVELOPER_MEMORY_CONFLICT"],
  ])("keeps the batch unchanged after %s, and logs why", async (_name, answer, why) => {
    const { s, sessionId, o } = await started("705");
    await queueAnswers(s, o, sessionId, ["one"]);
    stub.script("attention", answer);
    const warns = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(await upload(s)).toBe("sent");
    later();
    expect(await upload(s)).toBe("sent");

    const kept = warns.mock.calls.map(c => String(c[0])).filter(m => /^\[fl\] Attention batch \S+ kept: /.test(m));
    warns.mockRestore();
    expect(kept).toHaveLength(1);
    expect(kept[0]).toContain(why);

    expect(uploads()[2].body).toBe(uploads()[1].body);
    expect(uploads()[2].headers["idempotency-key"]).toBe(uploads()[1].headers["idempotency-key"]);
    expect(await batchesOf(s)).toHaveLength(0);
    expect((await recordOf(s.classRef, o))?.uploaded).toEqual({ q1: expect.any(String) });
  });

  it.each<[string, any]>([
    ["Retry-After", { body: { code: "RATE_LIMITED" }, status: 429, headers: { "Retry-After": "30" } }],
    ["retry_after_seconds", { body: { code: "RATE_LIMITED", retry_after_seconds: 30 }, status: 429 }],
  ])("waits out a 429's %s, then sends the same batch", async (_n, limited) => {
    const { s, sessionId, o } = await started("706");
    await queueAnswers(s, o, sessionId, ["one"]);
    stub.script("attention", limited);

    await upload(s);
    later(10_000);
    expect(await upload(s)).toBe("skipped");
    later(21_000);
    await upload(s);

    expect(uploads()).toHaveLength(3);
    expect(uploads()[2].body).toBe(uploads()[1].body);
  });

  it.each<[string, any]>([
    ["409 REQUEST_FAILED", { body: { code: "REQUEST_FAILED" }, status: 409 }],
    ["422 IDEMPOTENCY_KEY_REUSED", { body: { code: "IDEMPOTENCY_KEY_REUSED" }, status: 422 }],
  ])("sends the same batch under a new key after %s, and after five new keys refuses, then offers a new one", async (name, failed) => {
    const { s, sessionId, o } = await started("707");
    await queueAnswers(s, o, sessionId, ["one"]);
    stub.script("attention", failed, failed, failed, failed, failed, failed);
    const warns = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    for (let i = 0; i < 6; i++) {
      await upload(s);
      later();
    }

    const logged = warns.mock.calls.map(c => String(c[0])).filter(m => /^\[fl\] Attention batch /.test(m));
    warns.mockRestore();
    expect(logged.map(m => m.replace(/^\[fl\] Attention batch \S+ /, ""))).toEqual([
      ...Array(5).fill(`gets a new key: ${name}`), `refused after 5 new keys: ${name}`,
    ]);

    const keys = uploads().slice(1).map(r => r.headers["idempotency-key"]);
    expect(new Set(keys).size).toBe(6);
    expect(new Set(uploads().slice(1).map(r => r.body)).size).toBe(1);
    expect(await stateOf(s)).toMatchObject({ refused: true });
    expect(await upload(s)).toBe("skipped");
    later(FL_UPLOAD_REFUSED_MS);
    stub.script("attention", failed, failed, failed, failed, failed, failed);
    for (let i = 0; i < 6; i++) {
      await upload(s);
      later();
    }
    later(FL_UPLOAD_REFUSED_MS);
    await upload(s);

    const allKeys = uploads().slice(1).map(r => r.headers["idempotency-key"]);
    expect(allKeys).toHaveLength(13);
    expect(new Set(allKeys).size).toBe(13);
    expect(new Set(uploads().slice(1).map(r => r.body)).size).toBe(1);
    expect(await batchesOf(s)).toHaveLength(0);
  });

  it("sends a batch a 400 names one signal of under a new batch_id without it, the others keeping their seq", async () => {
    const { s, sessionId, o } = await started("708");
    await queueAnswers(s, o, sessionId, ["one", "two", "three"]);
    stub.script("attention", { body: { code: "DEVELOPER_INVALID_REQUEST", field: "events[1].fields.answer" }, status: 400 });

    await upload(s);
    later();
    await upload(s);

    const [first, second] = [sent(1), sent(2)];
    expect(second.batch_id).not.toBe(first.batch_id);
    expect(second.events.map((e: any) => [e.fields.question_id, e.seq]))
      .toEqual([[first.events[0].fields.question_id, first.events[0].seq], [first.events[2].fields.question_id, first.events[2].seq]]);
    expect(uploads()[2].headers["idempotency-key"]).not.toBe(uploads()[1].headers["idempotency-key"]);
  });

  it("expires a saved batch 26 hours after its oldest signal, and later once a rebuild drops that signal", async () => {
    const { s, sessionId, o } = await started("730");
    const oldest = t;
    await queueAnswers(s, o, sessionId, ["one", "two", "three"]);
    stub.script("attention", { body: {}, status: 503 },
      { body: { code: "DEVELOPER_INVALID_REQUEST", field: "events[0].fields.answer" }, status: 400 });
    const expiries = async () => (await batchesOf(s)).map(d => (d.get("expireAt") as admin.firestore.Timestamp).toMillis());
    const HOUR = 3_600_000;

    await upload(s);
    expect(await expiries()).toEqual([oldest + 26 * HOUR]);

    later();
    await upload(s);
    expect(sent(2).events.map((e: any) => e.fields.question_id)).toEqual(["q1", "q2", "q3"]);
    expect(await expiries()).toEqual([oldest + 1 + 26 * HOUR]);
  });

  it("drops a batch a 400 names no signal of", async () => {
    const { s, sessionId, o } = await started("709");
    await queueAnswers(s, o, sessionId, ["one"]);
    stub.script("attention", { body: { code: "DEVELOPER_INVALID_REQUEST" }, status: 400 });

    await upload(s);
    later();

    expect(await batchesOf(s)).toHaveLength(0);
    expect(await upload(s)).toBe("nothing");
  });

  it("forgets the queue and the saved batch while the student's data is erased", async () => {
    const { s, sessionId, o } = await started("710");
    await queueAnswers(s, o, sessionId, ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]);
    stub.script("attention", { body: { code: "DEVELOPER_ERASE_IN_PROGRESS" }, status: 409 });

    await upload(s);

    expect(await batchesOf(s)).toHaveLength(0);
    expect(await queueOf(s)).toHaveLength(0);
  });

  it.each([401, 402, 403, 409, 418])("keeps everything and skips uploads for 5 minutes after a %s", async status => {
    const { s, sessionId, o } = await started("711");
    await queueAnswers(s, o, sessionId, ["one"]);
    stub.script("attention", { body: { code: "DEVELOPER_ATTENTION_SCHEMA_REQUIRED" }, status });

    await upload(s);
    later(FL_UPLOAD_REFUSED_MS - 5_000);
    expect(await upload(s)).toBe("skipped");
    later(5_000);
    await upload(s);

    expect(uploads()).toHaveLength(3);
    expect(uploads()[2].body).toBe(uploads()[1].body);
  });

  it("keeps at most 1,000 waiting signals at a refusal, the oldest non-answers let go first", async () => {
    const { s, sessionId, o } = await started("712");
    await queueAnswers(s, o, sessionId, ["one"]);
    const other = { sessionId: "other-session", activityId: "14383", entryId: "wildfire-855", sources: [] };
    const writer = db.bulkWriter();
    const writes: Promise<unknown>[] = [];
    writes.push(writer.set(s.classRef.collection(ATTENTION_QUEUE).doc("answer:old"), {
      ...other, at: t + 1,
      signal: { eventId: "old", type: "answer_saved", occurredAt: new Date(t + 1).toISOString(), actor: "user",
        fields: { question_id: "q9", origin: "saved", saved_before_ms: 0, answer: "x" } },
    }));
    for (let i = 0; i < 1_002; i++) {
      writes.push(writer.set(s.classRef.collection(ATTENTION_QUEUE).doc(`p${i}`), {
        ...other, at: t + 2 + i,
        signal: { eventId: `p${i}`, type: "page_opened", occurredAt: new Date(t + 2 + i).toISOString(), actor: "user",
          fields: { page_id: "164310" } },
      }));
    }
    await writer.close();
    await Promise.all(writes);
    stub.script("attention", { body: { code: "FORBIDDEN" }, status: 403 });

    await upload(s);

    const ids = (await queueOf(s)).map(d => d.id);
    expect(ids).toHaveLength(1_000);
    expect(ids).toContain("answer:old");
    expect(ids).not.toContain("p0");
    expect(ids).not.toContain("p2");
    expect(ids).toContain("p3");
    expect(await batchesOf(s)).toHaveLength(1);
  });

  it("acts on a receipt's dropped signals: logs left out of acceptedLogs, one restored resend, screened remembered", async () => {
    const { s, sessionId, o, deps } = await started("713");
    later(-3_000);
    await handleMessageCreate(await o.sendLog("l1", wind(2)), o.conversation, deps);
    later(10);
    const queuedAt = t;
    await queueAnswers(s, o, sessionId, ["kept", "late", "screened"]);
    stub.script("attention", { body: { accepted: 1, dropped_fields: 0, duplicate: false, safety: null,
      request_id: "req_1", dropped_events: [
        { index: 0, event_id: "l1", reason: "undeclared_type" },
        { index: 2, event_id: "a2", reason: "too_old" },
        { index: 3, event_id: "a3", reason: "screened" },
      ] }, status: 202 });
    later(2_990);
    await upload(s);

    expect(types(1)).toEqual(["setting_changed", "answer_saved", "answer_saved", "answer_saved"]);
    const record = await recordOf(s.classRef, o);
    expect(record?.acceptedLogs).toEqual(["l0"]);
    expect(Object.keys(record?.uploaded ?? {})).toEqual(["q1"]);
    expect(Object.keys(record?.screened ?? {})).toEqual(["q3"]);
    const queued = await queueOf(s);
    expect(queued.map(d => d.get("signal"))).toEqual([expect.objectContaining({
      eventId: "a2:r", occurredAt: new Date(t).toISOString(), actor: "system",
      fields: expect.objectContaining({ origin: "restored", question_id: "q2", saved_before_ms: t - (queuedAt + 1) }),
    })]);

    stub.script("attention", { body: { accepted: 0, dropped_fields: 0, duplicate: false, safety: null, request_id: "req_2",
      dropped_events: [{ index: 0, event_id: "a2:r", reason: "too_old" }] }, status: 202 });
    later();
    await upload(s);

    expect(sent(uploads().length - 1).events.map((e: any) => e.event_id)).toEqual(["a2:r"]);
    expect(await queueOf(s)).toHaveLength(0);
    expect((await recordOf(s.classRef, o))?.uploaded?.q2).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>]>([
    ["only its event_id", { event_id: "a2" }],
    ["only its index", { index: 1 }],
  ])("acts on a dropped signal a receipt names by %s", async (_label, names) => {
    const { s, sessionId, o } = await started(names.index === undefined ? "741" : "742");
    await queueAnswers(s, o, sessionId, ["kept", "screened"]);
    stub.script("attention", { body: { accepted: 1, dropped_fields: 0, duplicate: false, safety: null,
      request_id: "req_1", dropped_events: [{ ...names, reason: "screened" }] }, status: 202 });

    await upload(s);

    expect(sent(1).events.map((e: any) => e.event_id)).toEqual(["a1", "a2"]);
    const record = await recordOf(s.classRef, o);
    expect(Object.keys(record?.uploaded ?? {})).toEqual(["q1"]);
    expect(Object.keys(record?.screened ?? {})).toEqual(["q2"]);
  });

  it("sends nothing, and leaves the queue, when the lease is taken with too little time before the deadline", async () => {
    const { s, sessionId, o } = await started("743");
    await queueAnswers(s, o, sessionId, ["waiting"]);
    const lastUploadAt = (await stateOf(s)).lastUploadAt;

    expect(await upload(s, Date.now() + FL_UPLOAD_MIN_CALL_MS / 2)).toBe("busy");

    expect(uploads()).toHaveLength(1);
    expect(await batchesOf(s)).toHaveLength(0);
    expect(await queueOf(s)).toHaveLength(1);
    expect((await stateOf(s)).lastUploadAt).toBe(lastUploadAt);
  });

  it("queues no resend of an answer dropped as out of order when a newer save of it waits", async () => {
    const { s, sessionId, o } = await started("714");
    await queueAnswers(s, o, sessionId, ["late"]);
    stub.script("attention", { body: { accepted: 0, dropped_fields: 0, duplicate: false, safety: null, request_id: "req_1",
      dropped_events: [{ index: 0, event_id: "a1", reason: "out_of_order" }] }, status: 202, delayMs: 1_000 });

    const uploading = upload(s);
    await new Promise(resolve => setTimeout(resolve, 500));
    await db.runTransaction(async tx => {
      queueInTransaction(tx, s.classRef, { activityId: "14384", sessionId, entryId: "wildfire-855" },
        [answerSignal("newer", new Date(t), "q1", { answerText: "newer", cleared: false })]);
    });
    await uploading;

    expect((await queueOf(s)).map(d => d.get("signal.eventId"))).toEqual(["newer"]);
  });

  it("numbers seq across batches and splits written answers at 8", async () => {
    const { s, sessionId, o } = await started("715");
    await queueAnswers(s, o, sessionId, ["1", "2", "3", "4", "5", "6", "7", "8", "9"]);

    await upload(s);
    later();
    await upload(s);

    expect(sent(1).events.map((e: any) => e.seq)).toEqual([4, 5, 6, 7, 8, 9, 10, 11]);
    expect(sent(2).events.map((e: any) => e.seq)).toEqual([12]);
    expect(sent(2).stream_epoch).toBe(sent(0).stream_epoch);
  });

  it("splits the first upload of activity 14384's 26 restored answers into batches of 8, seq running on", async () => {
    const s = student({ clock });
    const o = s.offering("724");
    const activity = await getActivityResource("https://authoring.concord.org/api/v1/activities/14384.json");
    const questions = [...questionEmbeds(activity).entries()];
    const answerOf = (authoredState: any, i: number) => authoredState.questionType === "multiple_choice"
      ? { type: "multiple_choice_answer", answer: { choice_ids: [authoredState.choices[0].id] } }
      : authoredState.questionType === "image_question"
        ? { type: "image_question_answer", answer: { text: `drawing ${i}`, image_url: "https://img/1.png" } }
        : { type: "open_response_answer", answer: `answer ${i}` };
    await Promise.all(questions.map(([refId, e], i) => db.collection("sources/s/answers").doc(`up-724-${i}`).set({
      ...o.owner, question_id: `managed_interactive_${refId.split("-")[0]}`, id: `up-724-${i}`, submitted: null,
      report_state: "{}", ...answerOf(e.authoredState, i),
    })));
    const { deps } = depsFor(bothOn);

    await handleMessageCreate(await o.sendLog("l0", { action: "Unrelated" }), o.conversation, deps);
    for (let i = 1; i < 12 && (await queueOf(s)).length > 0; i++) {
      later();
      await handleMessageCreate(await o.sendLog(`l${i}`, { action: "Unrelated" }), o.conversation, deps);
    }

    const events = uploads().flatMap((_, i) => sent(i).events);
    const restored = events.filter((e: any) => e.type === "answer_saved");
    expect(events[0].fields.restored_answers).toBe(26);
    expect(restored).toHaveLength(26);
    expect(uploads().every((_, i) => sent(i).events.filter((e: any) => e.type === "answer_saved").length <= 8)).toBe(true);
    expect(uploads().length).toBeGreaterThan(1);
    expect(events.map((e: any) => e.seq)).toEqual(events.map((_: unknown, i: number) => i + 1));
    expect(await queueOf(s)).toHaveLength(0);
  });

  it("deletes a waiting signal over 24 hours old, and sends a saved batch without one under a new key", async () => {
    const { s, sessionId, o } = await started("716");
    await queueAnswers(s, o, sessionId, ["old"]);
    t += 1;
    await queueAnswers(s, o, sessionId, ["new"], 2);
    stub.script("attention", { body: {}, status: 503 });
    await upload(s);
    const first = sent(1);
    expect(first.events).toHaveLength(2);

    later(FL_SIGNAL_MAX_AGE_MS);
    await upload(s);

    const second = sent(2);
    expect(second.batch_id).not.toBe(first.batch_id);
    expect(second.events.map((e: any) => [e.event_id, e.seq])).toEqual([["a2", first.events[1].seq]]);

    await queueAnswers(s, o, sessionId, ["stale"], 3);
    await s.classRef.collection(ATTENTION_QUEUE).doc(`answer:${sessionId}:q3`).update({ at: t - FL_SIGNAL_MAX_AGE_MS - 1,
      "signal.occurredAt": new Date(t - FL_SIGNAL_MAX_AGE_MS - 1).toISOString() });
    later();
    expect(await upload(s)).toBe("nothing");
    expect(await queueOf(s)).toHaveLength(0);
  });

  it("never sends a waiting signal of an entry whose switch is now off", async () => {
    const s = student({ clock });
    const o = s.offering("717");
    await handleMessageCreate(await o.sendLog("l0", wind(1)), o.conversation, depsFor(bothOn).deps);
    later();
    const sessionId = (await recordOf(s.classRef, o))?.sessionId as string;
    await db.runTransaction(async tx => {
      queueInTransaction(tx, s.classRef, { activityId: "14384", sessionId, entryId: "wildfire-855" },
        [answerSignal("a1", new Date(t), "q1", { answerText: "x", cleared: false })]);
    });
    const logsOnly = depsFor({ ...bothOn, config: assistants({ uploadInteractiveLogs: true }) }).deps;

    await handleMessageCreate(await o.sendLog("l1", wind(2)), o.conversation, logsOnly);

    expect(uploads()).toHaveLength(2);
    expect(types(1)).toEqual(["setting_changed"]);
    expect(await queueOf(s)).toHaveLength(0);
  });

  it("sends a waiting answer while its entry's state switch is on", async () => {
    const { s, sessionId, o } = await started("727");
    await queueAnswers(s, o, sessionId, ["x"]);
    const stateOnly = depsFor({ ...bothOn, config: assistants({ uploadInteractiveState: true }) }).deps;

    await handleMessageCreate(await o.sendLog("l1", wind(2)), o.conversation, stateOnly);

    expect(uploads()).toHaveLength(2);
    expect(types(1)).toEqual(["answer_saved"]);
    expect(await queueOf(s)).toHaveLength(0);
  });

  it("makes no upload, and leaves the queue, when no entry has a switch on", async () => {
    const { s, sessionId, o } = await started("728");
    await queueAnswers(s, o, sessionId, ["x"]);
    later();

    await handleMessageCreate(await o.sendLog("l1", wind(2)), o.conversation,
      depsFor({ ...bothOn, config: assistants() }).deps);

    expect(uploads()).toHaveLength(1);
    expect(await queueOf(s)).toHaveLength(1);
  });

  it("builds a batch from the queue when the saved batch has nothing left to send", async () => {
    const { s, sessionId, o } = await started("729");
    await queueAnswers(s, o, sessionId, ["old"]);
    stub.script("attention", { body: {}, status: 503 });
    await upload(s);
    later(FL_SIGNAL_MAX_AGE_MS + 1);
    await queueAnswers(s, o, sessionId, ["new"], 2);

    await upload(s);

    expect(sent(2).events.map((e: any) => e.event_id)).toEqual(["a2"]);
    expect(await batchesOf(s)).toHaveLength(0);
  });

  it("takes a signal dropped as already stored as accepted", async () => {
    const { s, sessionId, o, deps } = await started("730");
    later(-3_000);
    await handleMessageCreate(await o.sendLog("l1", wind(2)), o.conversation, deps);
    later(10);
    await queueAnswers(s, o, sessionId, ["kept"]);
    stub.script("attention", { body: { accepted: 0, dropped_fields: 0, duplicate: false, safety: null, request_id: "req_d",
      dropped_events: [{ index: 0, event_id: "l1", reason: "duplicate_event" },
        { index: 1, event_id: "a1", reason: "seq_conflict" }] }, status: 202 });
    later(2_990);

    await upload(s);

    const record = await recordOf(s.classRef, o);
    expect(record?.acceptedLogs).toEqual(["l0", "l1"]);
    expect(Object.keys(record?.uploaded ?? {})).toEqual(["q1"]);
  });

  it("takes a signal's newest 50 logs into its batch, and only those into acceptedLogs", async () => {
    const { s, sessionId, o } = await started("731");
    const sources = Array.from({ length: 60 }, (_, i) => `many-${i}`);
    await db.runTransaction(async tx => {
      queueInTransaction(tx, s.classRef, { activityId: "14384", sessionId, entryId: "wildfire-855" }, [{
        signal: { eventId: "p-many", type: "page_opened", occurredAt: new Date(t).toISOString(), actor: "user",
          fields: { page_id: "164310" } },
        sources,
      }]);
    });
    stub.script("attention", { body: {}, status: 408 });
    await upload(s);

    const [saved] = await batchesOf(s);
    expect(saved.get("signals").map((b: any) => b.sources)).toEqual([sources.slice(10)]);

    later();
    await upload(s);

    expect((await recordOf(s.classRef, o))?.acceptedLogs).toEqual(["l0", ...sources.slice(10)]);
  });

  // Queues page signals p0, p1 and so on, a millisecond apart, each standing for the logs given.
  const queueLogSignals = async (s: Student, sessionId: string, logs: string[][]) => {
    await db.runTransaction(async tx => {
      queueInTransaction(tx, s.classRef, { activityId: "14384", sessionId, entryId: "wildfire-855" },
        logs.map((sources, i) => ({
          signal: { eventId: `p${i}`, type: "page_opened", occurredAt: new Date(t + i).toISOString(), actor: "user",
            fields: { page_id: "164310" } },
          sources,
        })));
    });
  };
  // 101 signals, the last two from one log, so a batch's 100-signal limit splits that log's signals.
  const splitLog = [...Array.from({ length: 99 }, (): string[] => []), ["split"], ["split"]];

  it("accepts a log whose signals a batch's limit splits only once its last signal is accepted", async () => {
    const { s, sessionId, o } = await started("744");
    await queueLogSignals(s, sessionId, splitLog);

    await upload(s);

    expect(sent(1).events).toHaveLength(100);
    expect(await queueOf(s)).toHaveLength(1);
    expect((await recordOf(s.classRef, o))?.acceptedLogs).toEqual(["l0"]);

    later();
    await upload(s);

    expect(sent(2).events.map((e: any) => e.event_id)).toEqual(["p100"]);
    expect((await recordOf(s.classRef, o))?.acceptedLogs).toEqual(["l0", "split"]);
  });

  it("never accepts a log one of whose signals a receipt dropped, though a later receipt accepts another", async () => {
    const { s, sessionId, o } = await started("745");
    await queueLogSignals(s, sessionId, splitLog);
    stub.script("attention", { body: { accepted: 99, dropped_fields: 0, duplicate: false, safety: null,
      request_id: "req_1", dropped_events: [{ index: 99, event_id: "p99", reason: "undeclared_type" }] }, status: 202 });

    await upload(s);
    later();
    await upload(s);

    expect(sent(2).events.map((e: any) => e.event_id)).toEqual(["p100"]);
    const record = await recordOf(s.classRef, o);
    expect(record?.acceptedLogs).toEqual(["l0"]);
    expect(record?.droppedLogs).toEqual(["split"]);
  });

  it("never accepts a log whose signal a 400 dropped when the rebuilt batch's other signal is accepted", async () => {
    const { s, sessionId, o } = await started("746");
    await queueLogSignals(s, sessionId, [["split"], ["split"], ["other"]]);
    stub.script("attention", { body: { code: "DEVELOPER_INVALID_REQUEST", field: "events[0].fields.page_id" }, status: 400 });

    await upload(s);
    later();
    await upload(s);

    expect(sent(2).events.map((e: any) => e.event_id)).toEqual(["p1", "p2"]);
    const record = await recordOf(s.classRef, o);
    expect(record?.acceptedLogs).toEqual(["l0", "other"]);
    expect(record?.droppedLogs).toEqual(["split"]);
  });

  it("records a receipt's safety block, and logs a critical one as an error", async () => {
    const { s, sessionId, o } = await started("718");
    await queueAnswers(s, o, sessionId, ["worrying"]);
    const safety = { level: "critical", source: "screen", crisis_resources: null };
    stub.script("attention", { body: { accepted: 1, dropped_fields: 0, dropped_events: [], duplicate: false, safety,
      request_id: "req_safety" }, status: 202 });
    const errors = jest.spyOn(console, "error").mockImplementation(() => undefined);

    await upload(s);

    const receipts = (await s.classRef.collection(ATTENTION_RECEIPTS).get()).docs.map(d => d.data());
    expect(receipts).toEqual([{ requestId: "req_safety", safety, sessionId, at: t,
      expireAt: admin.firestore.Timestamp.fromMillis(t + 90 * 24 * 3_600_000) }]);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("critical"));
  });

  it("records only the safety block's level, source and crisis resources, a missing one as null", async () => {
    const { s, sessionId, o } = await started("718b");
    await queueAnswers(s, o, sessionId, ["worrying"]);
    stub.script("attention", { body: { accepted: 1, dropped_fields: 0, dropped_events: [], duplicate: false,
      safety: { level: "elevated", source: "screen", note: "free text" }, request_id: "req_safety" }, status: 202 });

    await upload(s);

    const receipts = (await s.classRef.collection(ATTENTION_RECEIPTS).get()).docs.map(d => d.data());
    expect(receipts).toEqual([{
      requestId: "req_safety", safety: { level: "elevated", source: "screen", crisis_resources: null }, sessionId, at: t,
      expireAt: admin.firestore.Timestamp.fromMillis(t + 90 * 24 * 3_600_000),
    }]);
  });

  it("records no receipt for an unknown safety level", async () => {
    const { s, sessionId, o } = await started("718c");
    await queueAnswers(s, o, sessionId, ["fine"]);
    stub.script("attention", { body: { accepted: 1, dropped_fields: 0, dropped_events: [], duplicate: false,
      safety: { level: "unknown", source: null, crisis_resources: null }, request_id: "req_unknown" }, status: 202 });

    await upload(s);

    expect((await s.classRef.collection(ATTENTION_RECEIPTS).get()).size).toBe(0);
    expect(await batchesOf(s)).toHaveLength(0);
  });

  it("sends one batch for two uploads at once", async () => {
    const { s, sessionId, o } = await started("719");
    await queueAnswers(s, o, sessionId, ["one"]);
    stub.script("attention", { attention: true, delayMs: 1_500 });

    const first = upload(s);
    await new Promise(resolve => setTimeout(resolve, 300));
    later();
    const outcomes = await Promise.all([first, upload(s)]);

    expect(uploads()).toHaveLength(2);
    expect(outcomes).toEqual(["sent", "nothing"]);
  });

  it("holds a close while its session's signals wait, and the drain that uploads them sends it", async () => {
    const { s, o, deps, sessionId } = await started("720");
    stub.script("attention", { body: {}, status: 503 }, { body: {}, status: 503 });
    await handleMessageCreate(await o.sendLog("l1", wind(2)), o.conversation, deps);
    later();

    await handleMessageCreate(await o.sendLog("m1", { ...wind(3), activityId: 14383, pageId: 164310,
      pageVisitId: "pv-164310" }), o.conversation, deps);

    expect(stub.requests.filter(r => r.route === "discard" || r.route === "end")).toHaveLength(0);
    expect(classFlStateOf(await s.classRef.get()).closes?.[sessionId]).toBeDefined();
    later();
    await handleMessageCreate(await o.sendLog("m2", { ...wind(4), activityId: 14383, pageId: 164310,
      pageVisitId: "pv-164310" }), o.conversation, deps);

    expect(stub.requests.filter(r => r.route === "discard")).toHaveLength(1);
    expect(classFlStateOf(await s.classRef.get()).closes?.[sessionId]).toBeUndefined();
  });

  it("queues an answer changed back to the uploaded text while the change waits in the saved batch", async () => {
    const { s, o, deps } = await started("732");
    const answer = async (id: string, text: string) => {
      await o.messagesCol.doc(id).set({
        ...o.owner, kind: "answer", createdAt: admin.firestore.Timestamp.fromMillis(t), activityId: 14384, pageId: 164318,
        pageVisitId: "pv-164318", activityUrl: `${B}/sequences/855`, refId: "374894-ManagedInteractive",
        answerText: text, cleared: false,
      });
      await handleMessageCreate(await o.messagesCol.doc(id).get(), o.conversation, deps);
      later();
    };
    await answer("x1", "A");
    stub.script("attention", { body: {}, status: 503 });
    await answer("x2", "B");
    expect(await batchesOf(s)).toHaveLength(1);

    await answer("x3", "A");

    expect(sent(uploads().length - 1).events.map((e: any) => e.fields.answer)).toEqual(["B"]);
    expect((await queueOf(s)).map(d => d.get("signal.fields.answer"))).toEqual(["A"]);
  });

  it("sends a close at once when no entry has an upload switch on, though its signals wait", async () => {
    const { s, o, sessionId } = await started("731");
    await queueAnswers(s, o, sessionId, ["x"]);
    const off = depsFor({ ...bothOn, config: assistants() }).deps;

    await handleMessageCreate(await o.sendLog("m1", { ...wind(3), activityId: 14383, pageId: 164310,
      pageVisitId: "pv-164310" }), o.conversation, off);

    expect(stub.requests.filter(r => r.route === "discard")).toHaveLength(1);
    expect(classFlStateOf(await s.classRef.get()).closes?.[sessionId]).toBeUndefined();
    expect(await queueOf(s)).toHaveLength(1);
  });

  it("sends a close at once while uploads are refused", async () => {
    const { s, o, deps, sessionId } = await started("721");
    stub.script("attention", { body: { code: "FORBIDDEN" }, status: 403 });
    await handleMessageCreate(await o.sendLog("l1", wind(2)), o.conversation, deps);
    later();

    await handleMessageCreate(await o.sendLog("m1", { ...wind(3), activityId: 14383, pageId: 164310,
      pageVisitId: "pv-164310" }), o.conversation, deps);

    expect(stub.requests.filter(r => r.route === "discard")).toHaveLength(1);
    expect(classFlStateOf(await s.classRef.get()).closes?.[sessionId]).toBeUndefined();
    expect(await batchesOf(s)).toHaveLength(1);
  });

  it("uploads nothing with both switches off", async () => {
    const s = student({ clock });
    const o = s.offering("722");
    const { deps } = depsFor({ config: assistants(), memoryKeySet: true, now: clock });

    await handleMessageCreate(await o.sendLog("l0", wind(1)), o.conversation, deps);
    later();
    await handleMessageCreate(await o.sendLog("l1", wind(2)), o.conversation, deps);

    expect(uploads()).toHaveLength(0);
    expect(await queueOf(s)).toHaveLength(0);
  });

  it("makes no idle upload before a typed turn that follows an answer unit", async () => {
    const { o, deps } = await started("723");
    const before = stub.requests.length;
    await o.messagesCol.doc("ans").set({
      ...o.owner, kind: "answer", createdAt: admin.firestore.Timestamp.fromMillis(t), activityId: 14384, pageId: 164318,
      pageVisitId: "pv-164318", activityUrl: `${B}/sequences/855`, refId: "374894-ManagedInteractive",
      answerText: "x", cleared: false,
    });
    const typed = await o.send("u1", 14384, 164318);

    await handleMessageCreate(typed, o.conversation, deps);

    const order = stub.requests.slice(before).map(r => r.route).filter(r => r === "attention" || r === "chat");
    expect(order).toEqual(["chat", "attention"]);
  });
});
