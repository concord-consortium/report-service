// Runs under `npm run test:emulator`; self-skips without FIRESTORE_EMULATOR_HOST.
import * as admin from "firebase-admin";
import * as fs from "fs";
import * as path from "path";

import { clearActivityCache, getActivityResource } from "../fetch-activity";
import { handleMessageCreate } from "../handle-create";
import { answerSignal, questionEmbeds } from "./attention-answers";
import { ATTENTION_QUEUE, queueInTransaction } from "./attention-queue";
import { ATTENTION_BATCHES, unsavedAnswers } from "./attention-upload";
import { clearCatalogCache } from "./catalog";
import { FL_ATTENTION_WAIT_MS } from "./constants";
import { WILDFIRE_INTERACTIVE, WILDFIRE_URL, assistants, flHarness, serveActivities } from "./emulator-harness";
import { classFlStateOf, recordKeyOf } from "./session";
import { FlStub, startFlStub } from "./stub";
import { MAX_UNSAVED_BYTES, validateContext } from "./validate";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(30000);

const B = "https://authoring.concord.org";
const FIXTURES = path.join(__dirname, "__fixtures__");
const PREPARED = JSON.parse(fs.readFileSync(path.join(FIXTURES, "replays/hosted-new-http-0.response.json"), "utf8"));
const EXAMPLE_04 = JSON.parse(fs.readFileSync(
  path.join(FIXTURES, "attention/ap-example-attention-04-press-help-tutor-request.json"), "utf8"));
const EXAMPLE_05 = JSON.parse(fs.readFileSync(
  path.join(FIXTURES, "attention/ap-example-attention-05-press-help-after-edit-tutor-request.json"), "utf8"));

describeEmu("Attention before a tutor request [emulator]", () => {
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

  const { depsFor, student, chats, bodyOf } = flHarness(() => db, () => stub, "fl-request-uid");
  const bothOn = { config: assistants({ uploadInteractiveLogs: true, uploadInteractiveState: true }), memoryKeySet: true,
    now: clock };
  type Student = ReturnType<typeof student>;
  type Offering = ReturnType<Student["offering"]>;

  const uploads = () => stub.requests.filter(r => r.route === "attention");
  const sent = (i: number) => JSON.parse(uploads()[i].body);
  const later = (ms = 5_000) => {
    t += ms;
  };

  // A student whose session is prepared on `release` and whose first upload (from log `l0`) is made, the
  // clock then moved past the spacing.
  const started = async (offeringId: string, release = "ap-learn-attention-v1", opts = bothOn) => {
    const s = student({ clock });
    const o = s.offering(offeringId);
    const { deps } = depsFor(opts);
    stub.script("prepare", { body: { ...PREPARED, content_release: release } });
    await handleMessageCreate(await o.sendLog("l0", { action: "Unrelated" }), o.conversation, deps);
    later();
    const record = classFlStateOf(await s.classRef.get()).activities?.[recordKeyOf(o.owner, "14384")];
    return { s, o, deps, sessionId: record?.sessionId as string };
  };

  // An `answer` doc for question `refId` on page 164318, written but not handled.
  const writeAnswer = async (o: Offering, id: string, text: string | null, refId = "374894-ManagedInteractive") => {
    await o.messagesCol.doc(id).set({
      ...o.owner, kind: "answer", createdAt: admin.firestore.Timestamp.fromMillis(t), activityId: 14384, pageId: 164318,
      pageVisitId: "pv-164318", activityUrl: `${B}/sequences/855`, refId,
      ...(text === null ? { cleared: true } : { answerText: text, cleared: false }),
    });
    later(1_000);
  };

  // A typed turn behind whatever docs are written, handled in one drain.
  const typed = async (o: Offering, deps: ReturnType<typeof depsFor>["deps"], id: string, text = "Why does wind matter?") => {
    await o.messagesCol.doc(id).set({ ...o.docFor("user", 14384, 164319, text) });
    await handleMessageCreate(await o.messagesCol.doc(id).get(), o.conversation, deps);
  };

  const lastChat = () => bodyOf(chats()[chats().length - 1]);

  it("uploads an answer saved before a typed turn ahead of the chat, which then carries no list", async () => {
    const { o, deps } = await started("801");
    await writeAnswer(o, "x1", "Wind pushes the fire.");

    await typed(o, deps, "u1");

    expect(uploads()).toHaveLength(2);
    expect(sent(1).events.filter((e: any) => e.type === "answer_saved").map((e: any) => e.fields.answer))
      .toEqual(["Wind pushes the fire."]);
    expect(uploads()[1].end).toBeLessThanOrEqual(chats()[0].start);
    expect(lastChat().context.unsaved_answers).toBeUndefined();
    expect(lastChat().prompt).toBe("Why does wind matter?");
    expect(Object.keys(lastChat()).sort()).toEqual([...Object.keys(EXAMPLE_04.tutor_request), "session_id"].sort());
    expect(Object.keys(lastChat().context).sort()).toEqual(Object.keys(EXAMPLE_04.tutor_request.context).sort());
  });

  it("sends the chat after 3 seconds with the answer whose receipt is held, and none once a receipt covers it", async () => {
    const { o, deps } = await started("802");
    await writeAnswer(o, "x1", "Wind pushes the fire.");
    stub.script("attention", { attention: true, delayMs: 5_000 });

    await typed(o, deps, "u1");

    const waited = chats()[0].start - uploads()[1].start;
    expect(waited).toBeGreaterThanOrEqual(FL_ATTENTION_WAIT_MS - 50);
    expect(waited).toBeLessThan(FL_ATTENTION_WAIT_MS + 1_000);
    const context = lastChat().context;
    expect(context.unsaved_answers).toEqual([
      { question_id: expect.any(String), text: "Wind pushes the fire.", saved_before_ms: expect.any(Number) },
    ]);
    expect(Object.keys(context.unsaved_answers[0])).toEqual(Object.keys(EXAMPLE_05.tutor_request.context.unsaved_answers[0]));
    expect(context.unsaved_answers[0].question_id).toBe(sent(1).events[0].fields.question_id);
    expect(context.unsaved_answers[0].saved_before_ms).toBeGreaterThanOrEqual(1_000);
    expect(validateContext(context)).toEqual({ ok: true, errors: [] });
    expect(lastChat().prompt).toBe("Why does wind matter?");

    later();
    await typed(o, deps, "u2", "And now?");

    expect(uploads()).toHaveLength(3);
    expect(uploads()[2].headers["idempotency-key"]).toBe(uploads()[1].headers["idempotency-key"]);
    expect(chats()).toHaveLength(2);
    expect(lastChat().context.unsaved_answers).toBeUndefined();
  });

  it("makes no idle upload in the drain whose turn uploaded, though the chat outlasts the spacing", async () => {
    const { o, deps, s, sessionId } = await started("809");
    await writeAnswer(o, "x1", "Wind pushes the fire.");
    stub.script("chat", { sse: "replays/hosted-new-http-1.sse", delayMs: 1_500 });
    const during = setTimeout(async () => {
      later();
      await db.runTransaction(async tx => {
        queueInTransaction(tx, s.classRef, { activityId: "14384", sessionId, entryId: "wildfire-855" },
          [answerSignal("late", new Date(t), "q9", { answerText: "late", cleared: false })]);
      });
    }, 750);

    await typed(o, deps, "u1");
    clearTimeout(during);

    expect(chats()).toHaveLength(1);
    expect(uploads()).toHaveLength(2);
    expect((await s.classRef.collection(ATTENTION_QUEUE).get()).docs.map(d => d.get("signal.fields.question_id"))).toEqual(["q9"]);
  });

  it("reads a current session's saved answers again before a request once the stored ones have grown old", async () => {
    const { s, o, deps } = await started("810");
    await db.collection("sources/s/answers").doc("req-810").set({
      ...o.owner, question_id: "managed_interactive_374894", id: "req-810", submitted: null, report_state: "{}",
      type: "open_response_answer", answer: "My saved answer.",
    });
    await s.classRef.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "activities",
      recordKeyOf(o.owner, "14384"), "firstUploadAt"), Date.now() - 28 * 86_400_000);

    await typed(o, deps, "u1");

    const restored = sent(1).events.filter((e: any) => e.type === "answer_saved");
    expect(restored.map((e: any) => [e.fields.origin, e.fields.answer])).toEqual([["restored", "My saved answer."]]);
    const record = classFlStateOf(await s.classRef.get()).activities?.[recordKeyOf(o.owner, "14384")];
    expect(record?.firstUploadAt).toBeGreaterThan(Date.now() - 60_000);
  });

  it("counts no folded log in an event turn's dropped whose signal the upload just before it had accepted", async () => {
    const events = { ...bothOn, config: assistants({ uploadInteractiveLogs: true, uploadInteractiveState: true, eventTurns: true }) };
    const { o, deps } = await started("813", "ap-learn-attention-v1", events);
    later(-3_000);
    for (let i = 1; i <= 13; i++) {
      await handleMessageCreate(await o.sendLog(`w${i}`, {
        action: "WindUpdated", interactive_id: WILDFIRE_INTERACTIVE, interactive_url: WILDFIRE_URL, data: { speed: i },
      }), o.conversation, deps);
    }
    expect(uploads()).toHaveLength(1);
    later();

    await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

    expect(uploads()).toHaveLength(2);
    expect(uploads()[1].end).toBeLessThanOrEqual(chats()[0].start);
    expect(sent(1).events.map((e: any) => e.type)).toEqual(["setting_changed"]);
    expect(lastChat().context.between_turn_activity.completeness).toMatchObject({ dropped: 0, coalesced: 4 });
  });

  it("sends the list without waiting past 3 seconds, and records no delivery, while the upload lease is held", async () => {
    const { s, o, deps } = await started("811");
    await writeAnswer(o, "x1", "Wind pushes the fire.");
    await s.classRef.update("providerState.foreverlearning.uploadLease", { holder: "elsewhere", expiresAt: Date.now() + 60_000 });

    const begun = Date.now();
    await typed(o, deps, "u1");

    expect(chats()[0].start - begun).toBeLessThan(FL_ATTENTION_WAIT_MS + 1_000);
    expect(uploads()).toHaveLength(1);
    expect(lastChat().context.unsaved_answers.map((a: any) => a.text)).toEqual(["Wind pushes the fire."]);
    expect((await o.parentRef.get()).get("delivery")).toBeUndefined();
  });

  it("makes no upload before a turn whose drain has already made its idle upload", async () => {
    const { s, o, deps, sessionId } = await started("812");
    await writeAnswer(o, "x1", "Wind pushes the fire.");
    stub.script("attention", { attention: true, delayMs: 1_500 });
    const during = setTimeout(async () => {
      later(6_000);
      await db.runTransaction(async tx => {
        queueInTransaction(tx, s.classRef, { activityId: "14384", sessionId, entryId: "wildfire-855" },
          [answerSignal("late", new Date(t), "q9", { answerText: "late", cleared: false })]);
      });
      await o.messagesCol.doc("u1").set({ ...o.docFor("user", 14384, 164319, "Why does wind matter?") });
    }, 500);

    await handleMessageCreate(await o.messagesCol.doc("x1").get(), o.conversation, deps);
    clearTimeout(during);

    expect(chats()).toHaveLength(1);
    expect(uploads()).toHaveLength(2);
    expect(uploads()[1].start).toBeLessThan(chats()[0].start);
    expect(lastChat().context.unsaved_answers.map((a: any) => a.text)).toEqual(["late"]);
  });

  it("makes no upload within 5 seconds of the last, and sends the list without waiting", async () => {
    const { o, deps } = await started("803");
    later(-3_000);
    await writeAnswer(o, "x1", "Wind pushes the fire.");

    const begun = Date.now();
    await typed(o, deps, "u1");

    expect(uploads()).toHaveLength(1);
    expect(chats()[0].start - begun).toBeLessThan(FL_ATTENTION_WAIT_MS);
    expect(lastChat().context.unsaved_answers.map((a: any) => a.text)).toEqual(["Wind pushes the fire."]);
  });

  it("uploads one batch of a restore of activity 14384's 26 answers before a typed turn, and lists the rest", async () => {
    const s = student({ clock });
    const o = s.offering("804");
    const activity = await getActivityResource(`${B}/api/v1/activities/14384.json`);
    const questions = [...questionEmbeds(activity).entries()];
    await Promise.all(questions.map(([refId], i) => db.collection("sources/s/answers").doc(`req-804-${i}`).set({
      ...o.owner, question_id: `managed_interactive_${refId.split("-")[0]}`, id: `req-804-${i}`, submitted: null,
      report_state: "{}", type: "open_response_answer", answer: `answer ${i}`,
    })));
    const { deps } = depsFor(bothOn);
    stub.script("prepare", { body: { ...PREPARED, content_release: "ap-learn-attention-v1" } });

    await typed(o, deps, "u1");

    expect(uploads()).toHaveLength(1);
    const uploaded = new Set(sent(0).events.filter((e: any) => e.type === "answer_saved").map((e: any) => e.fields.question_id));
    expect(uploaded.size).toBe(8);
    const listed = lastChat().context.unsaved_answers;
    expect(listed).toHaveLength(18);
    expect(listed.every((a: any) => !uploaded.has(a.question_id))).toBe(true);
  });

  it.each<[string, string, boolean]>([
    ["ap-learn-task-reference-v1", "805", true],
    ["ap-learn-round-two-v1", "814", true],
    ["ap-learn-setting-changes-v1", "815", true],
    ["ap-learn-contract-sanity-20261203", "806", false],
  ])("on a catalog answer with no accepts, sends the list on a session prepared on %s (offering %s): %s", async (release, offeringId, listed) => {
    const { o, deps } = await started(offeringId, release);
    await writeAnswer(o, "x1", "Wind pushes the fire.");
    stub.script("attention", { attention: true, delayMs: 5_000 });

    await typed(o, deps, "u1");

    expect(lastChat().context.unsaved_answers?.length ?? 0).toBe(listed ? 1 : 0);
    expect(uploads()[1].start < chats()[0].start).toBe(listed);
  });

  describe("on a session whose catalog answer lists accepts", () => {
    const CATALOG = JSON.parse(fs.readFileSync(path.join(FIXTURES, "probes/catalog.json"), "utf8"));
    const acceptingCatalog = (accepts: unknown) => stub.setDefault("catalog", { body: { ...CATALOG, accepts } });

    it("sends the list and uploads before the chat on a release not in the list when accepts lists unsaved_answers",
      async () => {
        acceptingCatalog(["unsaved_answers"]);
        const { o, deps } = await started("816", "ap-learn-contract-sanity-20261203");
        await writeAnswer(o, "x1", "Wind pushes the fire.");
        stub.script("attention", { attention: true, delayMs: 5_000 });

        await typed(o, deps, "u1");

        expect(lastChat().context.unsaved_answers).toHaveLength(1);
        expect(uploads()[1].start < chats()[0].start).toBe(true);
      });

    it("sends no list and makes no upload before the chat on a listed release when accepts leaves unsaved_answers out",
      async () => {
        acceptingCatalog(["settings"]);
        const { o, deps } = await started("817", "ap-learn-attention-v1");
        await writeAnswer(o, "x1", "Wind pushes the fire.");
        stub.script("attention", { attention: true, delayMs: 5_000 });

        await typed(o, deps, "u1");

        expect(lastChat().context.unsaved_answers).toBeUndefined();
        expect(uploads()[1].start < chats()[0].start).toBe(false);
      });

    it("sends no list on a listed release when accepts is an empty list", async () => {
      acceptingCatalog([]);
      const { o, deps } = await started("818", "ap-learn-attention-v1");
      await writeAnswer(o, "x1", "Wind pushes the fire.");
      stub.script("attention", { attention: true, delayMs: 5_000 });

      await typed(o, deps, "u1");

      expect(lastChat().context.unsaved_answers).toBeUndefined();
    });
  });

  it("leaves out an answer holding [--two words--]", async () => {
    const { o, deps } = await started("807");
    await writeAnswer(o, "x1", "See [--two words--] here.");
    await writeAnswer(o, "x2", "The first choice.", "374893-ManagedInteractive");
    stub.script("attention", { attention: true, delayMs: 5_000 });

    await typed(o, deps, "u1");

    expect(lastChat().context.unsaved_answers.map((a: any) => a.text)).toEqual(["The first choice."]);
    expect(validateContext(lastChat().context)).toEqual({ ok: true, errors: [] });
  });

  it("makes no upload before a request and sends no list with both switches off", async () => {
    const { o, deps } = await started("808", "ap-learn-attention-v1", { ...bothOn, config: assistants() });
    await writeAnswer(o, "x1", "Wind pushes the fire.");

    await typed(o, deps, "u1");

    expect(uploads()).toHaveLength(0);
    expect(lastChat().context.unsaved_answers).toBeUndefined();
  });

  describe("unsavedAnswers", () => {
    const place = (sessionId: string) => ({ activityId: "14384", sessionId, entryId: "wildfire-855" });
    const queue = (s: Student, sessionId: string, items: Array<[string, string, number]>) =>
      db.runTransaction(async tx => {
        queueInTransaction(tx, s.classRef, place(sessionId), items.map(([q, text, at]) =>
          answerSignal(`${q}-${at}`, new Date(at), q, { answerText: text, cleared: false })));
      });
    const fresh = () => {
      const s = student({ clock });
      return { s, sessionId: `session-${Math.random()}` };
    };

    it("lists the newest save of each question, newest first, the saved batch's older save left out", async () => {
      const { s, sessionId } = fresh();
      await queue(s, sessionId, [["q1", "one again", t - 1_000], ["q2", "two", t - 2_000]]);
      const older = answerSignal("q1-old", new Date(t - 9_000), "q1", { answerText: "one", cleared: false });
      await s.classRef.collection(ATTENTION_BATCHES).doc("b").set({
        sessionId, signals: [{ ...older, seq: 1, entryId: "wildfire-855", activityId: "14384" }],
      });

      expect(await unsavedAnswers(s.classRef, sessionId, undefined, () => true, t)).toEqual([
        { question_id: "q1", text: "one again", saved_before_ms: 1_000 },
        { question_id: "q2", text: "two", saved_before_ms: 2_000 },
      ]);
    });

    it("dates a restored answer from its save, before its signal", async () => {
      const { s, sessionId } = fresh();
      const restored = answerSignal("r1", new Date(t - 1_000), "q1", { answerText: "restored", cleared: false });
      restored.signal.fields.saved_before_ms = 60_000;
      await db.runTransaction(async tx => {
        queueInTransaction(tx, s.classRef, place(sessionId), [restored]);
      });
      await queue(s, sessionId, [["q2", "saved since", t - 30_000]]);

      expect(await unsavedAnswers(s.classRef, sessionId, undefined, () => true, t)).toEqual([
        { question_id: "q2", text: "saved since", saved_before_ms: 30_000 },
        { question_id: "q1", text: "restored", saved_before_ms: 61_000 },
      ]);
    });

    it("lists a cleared answer without a text", async () => {
      const { s, sessionId } = fresh();
      await db.runTransaction(async tx => {
        queueInTransaction(tx, s.classRef, place(sessionId), [answerSignal("c1", new Date(t - 500), "q1", { cleared: true })]);
      });

      expect(await unsavedAnswers(s.classRef, sessionId, undefined, () => true, t))
        .toEqual([{ question_id: "q1", cleared: true, saved_before_ms: 500 }]);
    });

    it("lists a question whose newest save is only in the saved batch", async () => {
      const { s, sessionId } = fresh();
      const saved = answerSignal("q3-1", new Date(t - 4_000), "q3", { answerText: "three", cleared: false });
      await s.classRef.collection(ATTENTION_BATCHES).doc("b").set({
        sessionId, signals: [{ ...saved, seq: 1, entryId: "wildfire-855", activityId: "14384" }],
      });

      expect(await unsavedAnswers(s.classRef, sessionId, undefined, () => true, t))
        .toEqual([{ question_id: "q3", text: "three", saved_before_ms: 4_000 }]);
    });

    it("leaves out a screened answer, one over 4,000 characters, and a disallowed entry's", async () => {
      const { s, sessionId } = fresh();
      await queue(s, sessionId, [["q1", "screened text", t], ["q2", "x".repeat(4_001), t], ["q3", "kept", t]]);
      const older = (q: string) => ({
        ...answerSignal(`${q}-old`, new Date(t - 9_000), q, { answerText: "older", cleared: false }),
        seq: 1, entryId: "wildfire-855", activityId: "14384",
      });
      await s.classRef.collection(ATTENTION_BATCHES).doc("b").set({ sessionId, signals: [older("q1"), older("q2")] });
      const screened = { q1: (await s.classRef.collection(ATTENTION_QUEUE).get()).docs
        .find(d => d.get("signal.fields.question_id") === "q1")!.get("answerHash") };

      expect((await unsavedAnswers(s.classRef, sessionId, screened, () => true, t)).map(a => a.question_id)).toEqual(["q3"]);
      expect(await unsavedAnswers(s.classRef, sessionId, screened, () => false, t)).toEqual([]);
    });

    it("keeps at most 20 items and 16,384 bytes, newest first, and caps saved_before_ms at a day", async () => {
      const { s, sessionId } = fresh();
      await queue(s, sessionId, Array.from({ length: 25 }, (_, i) => [`q${i}`, `answer ${i}`, t - 2 * 86_400_000 + i] as [string, string, number]));
      const many = await unsavedAnswers(s.classRef, sessionId, undefined, () => true, t);
      expect(many.map(a => a.question_id)).toEqual(Array.from({ length: 20 }, (_, i) => `q${24 - i}`));
      expect(many.every(a => a.saved_before_ms === 86_400_000)).toBe(true);

      const big = fresh();
      await queue(big.s, big.sessionId, Array.from({ length: 6 }, (_, i) =>
        [`q${i}`, "y".repeat(i === 5 ? 10 : 3_900), t - i] as [string, string, number]));
      const fitted = await unsavedAnswers(big.s.classRef, big.sessionId, undefined, () => true, t);
      expect(fitted.map(a => a.question_id)).toEqual(["q0", "q1", "q2", "q3", "q5"]);
      expect(Buffer.byteLength(JSON.stringify(fitted), "utf8")).toBeLessThanOrEqual(MAX_UNSAVED_BYTES);
    });
  });
});
