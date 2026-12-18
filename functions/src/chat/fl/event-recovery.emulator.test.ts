// Later checks of an unsettled event turn, against a stub ForeverLearning. Runs under
// `npm run test:emulator`; self-skips without FIRESTORE_EMULATOR_HOST.
import * as admin from "firebase-admin";

import { clearActivityCache } from "../fetch-activity";
import { handleMessageCreate } from "../handle-create";
import { clearCatalogCache } from "./catalog";
import { FL_EVENT_TURN_DEADLINE_MS, FL_REQUEST_TIMEOUT_MS } from "./constants";
import { assistants, displayEditedSse, editedSse, flHarness, serveActivities } from "./emulator-harness";
import { EventCheck, classLease, eventChecksOf } from "./event-recovery";
import { reservationRef } from "./reservation";
import { FlStub, startFlStub } from "./stub";
import suppressedReceipt from "./__fixtures__/probes/opportunity-receipt-suppressed.json";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(30000);

describeEmu("ForeverLearning later checks of an unsettled event turn [emulator]", () => {
  let db: admin.firestore.Firestore;
  let stub: FlStub;
  let restoreFetch: () => void;

  beforeAll(() => {
    if (!admin.apps.length) {
      admin.initializeApp({ projectId: "report-service-dev" });
    }
    db = admin.firestore();
  });

  beforeEach(async () => {
    stub = await startFlStub();
    restoreFetch = serveActivities();
  });

  afterEach(async () => {
    restoreFetch();
    await stub.close();
    clearActivityCache();
    clearCatalogCache();
    jest.restoreAllMocks();
  });

  const { depsFor, student, chats, bodyOf, replies } = flHarness(() => db, () => stub, "fl-recheck-uid");
  const events = { config: assistants({ eventTurns: true }) };
  const routes = () => stub.requests.map(r => r.route);
  const calls = (route: string) => stub.requests.filter(r => r.route === route);
  const checksOf = async (classRef: admin.firestore.DocumentReference) => eventChecksOf(await classRef.get());
  const onlyCheck = async (classRef: admin.firestore.DocumentReference): Promise<EventCheck> => {
    const all = Object.values(await checksOf(classRef));
    expect(all).toHaveLength(1);
    return all[0];
  };
  // Moves the session's check as if `agoMs` had passed since the turn and its next check were due.
  const age = async (classRef: admin.firestore.DocumentReference, c: EventCheck, agoMs = 70_000) => {
    await classRef.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "eventChecks", c.sessionId),
      { ...c, turnAt: Date.now() - agoMs, dueAt: Date.now() - 1 });
  };
  // The tutor requests still counted on the class doc's record of the check's session.
  const marksOf = async (classRef: admin.firestore.DocumentReference, c: EventCheck) => {
    const activities = (await classRef.get()).get("providerState.foreverlearning.activities") ?? {};
    const record: any = Object.values(activities).find((r: any) => r.sessionId === c.sessionId);
    expect(record).toBeDefined();
    return record.tutorRequests;
  };
  const inProgress = { json: "synthetic/refusal-409-request-in-progress.json", status: 409 };
  const inProgressNoId = { body: { error: true, code: "REQUEST_IN_PROGRESS", message: "in progress" }, status: 409 };

  // An event turn whose stream drops past its metadata, with /recover answering in_progress.
  const unsettled = async (offeringId: string) => {
    const s = student();
    const o = s.offering(offeringId);
    const { deps, provider } = depsFor(events);
    stub.script("chat", { cutAfter: "metadata" });
    stub.script("recover", { recover: "in_progress" });
    await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);
    const requestId = chats()[0].requestId;
    stub.requests.length = 0;
    return { s, o, deps, provider, requestId, check: await onlyCheck(s.classRef) };
  };

  it("records the check with the request's binding when /recover answers in_progress", async () => {
    const { o, check, requestId } = await unsettled("401");

    expect(requestId).toMatch(/^req_/);
    expect(check).toMatchObject({
      requestId, conversation: o.conversation.parentPath, checks: 0,
      binding: { page_visit_id: "pv-164319", interactive_id: null, basis: null },
    });
    expect(check.resend).toBeUndefined();
    expect(check.dueAt - check.turnAt).toBe(67_000);
  });

  it("makes no call before the check is due, and one /recover once it is; committed reserves and reports stale", async () => {
    const { s, o, deps, check } = await unsettled("402");

    await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);
    expect(routes()).not.toContain("recover");

    await age(s.classRef, check);
    await handleMessageCreate(await o.sendLog("l2"), o.conversation, deps);

    expect(calls("recover").map(r => JSON.parse(r.body))).toEqual([{ request_id: check.requestId }]);
    expect(calls("delivery").map(r => JSON.parse(r.body))).toEqual(["reserved", "stale"].map(status => ({
      request_id: check.requestId, component: "message", step_id: "", status, binding: check.binding,
    })));
    expect(routes()).not.toContain("requests");
    expect(await checksOf(s.classRef)).toEqual({});
    expect(await replies(o.messagesCol)).toHaveLength(0);
  });

  it("moves a check that stays to its next wait", async () => {
    const { s, o, deps, check } = await unsettled("403");
    await age(s.classRef, check);
    stub.script("recover", { recover: "in_progress" });

    await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);

    const after = await onlyCheck(s.classRef);
    expect(after.checks).toBe(1);
    expect(after.dueAt - Date.now()).toBeGreaterThan(190_000);
    expect(after.claimedUntil).toBeUndefined();
  });

  it("keeps a committed check when stale goes unanswered, and a later check's stale ends it", async () => {
    const { s, o, deps, check } = await unsettled("404");
    await age(s.classRef, check);
    stub.script("delivery", { json: "probes/delivery-reserved.json" }, { body: { error: true }, status: 503 });

    await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);

    const kept = await onlyCheck(s.classRef);
    expect(kept).toMatchObject({ committed: true, requestId: check.requestId });
    await age(s.classRef, kept);
    stub.requests.length = 0;

    await handleMessageCreate(await o.sendLog("l2"), o.conversation, deps);

    expect(routes()).not.toContain("recover");
    expect(calls("delivery").map(r => JSON.parse(r.body).status)).toEqual(["reserved", "stale"]);
    expect(await checksOf(s.classRef)).toEqual({});
  });

  it("checks a session's unsettled turn before its next event turn, and sends none while it stays", async () => {
    const { s, o, deps } = await unsettled("405");
    stub.script("recover", { recover: "in_progress" });

    await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);
    await handleMessageCreate(await o.sendEventLog("e2", { runId: "run-2" }), o.conversation, deps);

    expect(routes().filter(r => r === "chat" || r === "recover")).toEqual(["recover"]);
    expect(await replies(o.messagesCol)).toHaveLength(0);
    const state = (await o.parentRef.collection("server").doc("session").get()).get("providerState.foreverlearning");
    expect(state.buffer.entries.map((e: any) => e.event.event_id)).toEqual(expect.arrayContaining(["l1", "e2"]));
    expect((await onlyCheck(s.classRef)).checks).toBe(1);
  });

  it("sends an event turn on the activity's new session while the closed session's check stays", async () => {
    const { s, o, deps, check } = await unsettled("408");
    stub.script("chat", { sse: "replays/hosted-end-http-0.sse" });
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const records = async () => Object.values((await s.classRef.get()).get("providerState.foreverlearning.activities") ?? {});
    expect((await records()).find((r: any) => r.sessionId === check.sessionId)).toMatchObject({ closed: true });
    stub.requests.length = 0;
    stub.script("recover", { body: { error: true }, status: 503 });

    await handleMessageCreate(await o.sendEventLog("e2", { runId: "run-2" }), o.conversation, deps);

    expect(routes()).toContain("prepare");
    expect(routes()).not.toContain("recover");
    expect(chats()).toHaveLength(1);
    expect(bodyOf(chats()[0]).session_id).not.toBe(check.sessionId);
    expect((await replies(o.messagesCol)).map(r => r.get("sourceMessageId"))).toEqual(["u1", "e2"]);
    expect((await onlyCheck(s.classRef)).sessionId).toBe(check.sessionId);
  });

  it("sends the next event turn once the check before it settles", async () => {
    const { s, o, deps } = await unsettled("406");
    stub.script("recover", { recover: "retired" });

    await handleMessageCreate(await o.sendEventLog("e2", { runId: "run-2" }), o.conversation, deps);

    expect(routes().filter(r => r === "chat" || r === "recover")).toEqual(["recover", "chat"]);
    expect(await replies(o.messagesCol)).toHaveLength(1);
    expect(await checksOf(s.classRef)).toEqual({});
  });

  it("starts the next event turn's lease waits once the check before it settles", async () => {
    const { s, o } = await unsettled("407");
    const { deps } = depsFor({ ...events, newBudget: () => ({ deadline: Date.now() + 1_000 }) });
    stub.script("recover", { recover: "retired", delayMs: 1_500 });

    await handleMessageCreate(await o.sendEventLog("e2", { runId: "run-2" }), o.conversation, deps);

    expect(routes().filter(r => r === "chat" || r === "recover")).toEqual(["recover", "chat"]);
    expect(await replies(o.messagesCol)).toHaveLength(1);
    expect(await checksOf(s.classRef)).toEqual({});
  });

  describe("a typed turn on a session the check holds", () => {
    it("makes the check in place of the wait, and its same-key resend is answered once the lock clears", async () => {
      const { s, o, deps } = await unsettled("411");
      stub.lock();

      await handleMessageCreate(await o.send("u1"), o.conversation, deps);

      expect(routes().filter(r => r === "chat" || r === "recover" || r === "delivery"))
        .toEqual(["chat", "recover", "chat", "delivery", "delivery"]);
      const [first, again] = chats();
      expect(again.body).toBe(first.body);
      expect(again.headers["idempotency-key"]).toBe(first.headers["idempotency-key"]);
      expect(await replies(o.messagesCol)).toHaveLength(1);
      expect(await checksOf(s.classRef)).toEqual({});
    });

    it("records an unknown delivery after a second 409 while /recover is still in_progress", async () => {
      const { o, deps } = await unsettled("412");
      stub.lock();
      stub.script("recover", { recover: "in_progress" });

      await handleMessageCreate(await o.send("u1"), o.conversation, deps);

      expect(routes().filter(r => r === "chat" || r === "recover")).toEqual(["chat", "recover", "chat"]);
      expect((await o.parentRef.get()).get("delivery")).toMatchObject({ messageId: "u1", state: "unknown" });
    });
  });

  it("asks two concurrent idle drains' checks of ForeverLearning once", async () => {
    const { s, o, provider, check } = await unsettled("421");
    await age(s.classRef, check);
    stub.script("recover", { recover: "in_progress", delayMs: 300 });
    const idle = () => provider.atIdle!({ conversation: o.conversation, owner: o.owner, turnPending: false, startedAt: Date.now(),
      failing: false, studentWaiting: async () => false });

    await Promise.all([idle(), idle()]);

    expect(calls("recover")).toHaveLength(1);
  });

  it("starts a student's message that arrives during a due check once that check ends, ahead of the next", async () => {
    const { s, o, deps, check } = await unsettled("425");
    await age(s.classRef, check);
    await s.classRef.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "eventChecks", "other"),
      { ...check, sessionId: "other", requestId: "req_other", turnAt: Date.now() - 70_000, dueAt: Date.now() - 1 });
    const checkMs = 800;
    stub.script("recover", { recover: "in_progress", delayMs: checkMs }, { recover: "in_progress", delayMs: checkMs });
    stub.script("chat", { sse: "replays/hosted-new-http-1.sse" });

    const drain = handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);
    while (calls("recover").length === 0) {
      await new Promise(r => setTimeout(r, 10));
    }
    const sentAt = Date.now();
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    await drain;

    const chat = calls("chat")[0];
    expect(chat).toBeDefined();
    expect(calls("recover")[1]?.start ?? Infinity).toBeGreaterThan(chat.start);
    expect(chat.start - sentAt).toBeLessThan(checkMs + 500);
  });

  it("gives due checks the drain's limit, skipping one with less than a request's time left of it", async () => {
    const { s, o, provider, check } = await unsettled("426");
    await age(s.classRef, check);

    await provider.atIdle!({ conversation: o.conversation, owner: o.owner, turnPending: false,
      startedAt: Date.now() - FL_EVENT_TURN_DEADLINE_MS + 3_000, failing: false, studentWaiting: async () => false });

    expect(routes()).not.toContain("recover");
    expect((await onlyCheck(s.classRef)).checks).toBe(0);
  });

  it("runs no due check on a failure's idle work", async () => {
    const { s, o, provider, check } = await unsettled("427");
    await age(s.classRef, check);

    await provider.atIdle!({ conversation: o.conversation, owner: o.owner, turnPending: false, startedAt: Date.now(),
      failing: true, studentWaiting: async () => false });

    expect(routes()).not.toContain("recover");
    expect((await onlyCheck(s.classRef)).checks).toBe(0);
  });

  describe("closes at idle", () => {
    // A student with two closes waiting, of sessions no record names.
    const withCloses = async (offeringId: string) => {
      const { s, o, provider } = await unsettled(offeringId);
      await s.classRef.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "closes"), {
        a: { recordKey: "gone:1", kind: "end", operationId: "op-a", recordedAt: 1 },
        b: { recordKey: "gone:2", kind: "end", operationId: "op-b", recordedAt: 2 },
      });
      const idle = (startedAt: number, studentWaiting: () => Promise<boolean> = async () => false) =>
        provider.atIdle!({ conversation: o.conversation, owner: o.owner, turnPending: false, startedAt, failing: false,
          studentWaiting });
      return { idle };
    };

    it("sends no further close once a student's message is waiting", async () => {
      const { idle } = await withCloses("428");

      await idle(Date.now(), async () => calls("end").length >= 1);

      expect(calls("end")).toHaveLength(1);
    });

    it("starts no close later than a request's time before the drain's limit", async () => {
      const { idle } = await withCloses("429");
      stub.script("end", { json: "synthetic/close-completed.json", delayMs: 400 });

      await idle(Date.now() - FL_EVENT_TURN_DEADLINE_MS + FL_REQUEST_TIMEOUT_MS + 200);

      expect(calls("end")).toHaveLength(1);
    });
  });

  it("leaves a due check to the wake when the drain hands a waiting turn on", async () => {
    const { s, o, provider, check } = await unsettled("424");
    await age(s.classRef, check);

    await provider.atIdle!({ conversation: o.conversation, owner: o.owner, turnPending: true, startedAt: Date.now(),
      failing: false, studentWaiting: async () => false });

    expect(routes()).not.toContain("recover");
    expect((await onlyCheck(s.classRef)).checks).toBe(0);
  });

  it("hands a call the time its wait for the class lease left", async () => {
    const classRef = student().classRef;
    await classRef.set({ providerState: { foreverlearning: { lease: { holder: "other", expiresAt: Date.now() + 1_200 } } } });

    const given = await classLease(classRef, 3_000)(async timeoutMs => timeoutMs);

    expect(given).toBeGreaterThan(0);
    expect(given).toBeLessThanOrEqual(1_800);
  });

  it("checks against its own session after the activity's record moves to a new one", async () => {
    const { s, o, deps, check } = await unsettled("422");
    await age(s.classRef, check);
    const field = Object.keys((await s.classRef.get()).get("providerState.foreverlearning.activities"))[0];
    await s.classRef.update(`providerState.foreverlearning.activities.${field}.sessionId`, "another-session");

    await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);

    expect(calls("recover").map(r => r.path)).toEqual(
      [`/v1/activity-player/sessions/${encodeURIComponent(check.sessionId)}/recover`]);
  });

  it("ends a check 24 hours after its turn with no call, and warns", async () => {
    const { s, o, deps, check } = await unsettled("423");
    await age(s.classRef, check, 24 * 3_600_000 + 1_000);
    const warn = jest.spyOn(console, "warn");

    await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);

    expect(routes()).not.toContain("recover");
    expect(calls("delivery")).toHaveLength(0);
    expect(await checksOf(s.classRef)).toEqual({});
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("ended unsettled after 24 hours"));
  });

  it("records a check when the resend /recover asked for as recoverable is cut short", async () => {
    const s = student();
    const o = s.offering("432");
    const { deps } = depsFor(events);
    stub.script("chat", { cutAfter: "metadata" }, { cutAfter: "metadata" });
    stub.script("recover", { recover: "recoverable" });

    await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

    expect(chats()).toHaveLength(2);
    expect(chats()[1].headers["idempotency-key"]).toBe(chats()[0].headers["idempotency-key"]);
    expect(chats()[1].requestId).toBe(chats()[0].requestId);
    expect((await onlyCheck(s.classRef)).requestId).toBe(chats()[0].requestId);
  });

  it("leaves no check when /recover answers retired", async () => {
    const s = student();
    const o = s.offering("433");
    const { deps } = depsFor(events);
    stub.script("chat", { cutAfter: "metadata" });
    stub.script("recover", { recover: "retired" });

    await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

    expect(await checksOf(s.classRef)).toEqual({});
  });

  describe("answered suppressed", () => {
    it("stops the request counting toward its session's end", async () => {
      const { s, o, deps, check } = await unsettled("407");
      expect(check.key).toBeDefined();
      expect(await marksOf(s.classRef, check)).toEqual([check.key]);
      await age(s.classRef, check);
      stub.script("recover", { recover: "suppressed" });

      await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);

      expect(calls("recover")).toHaveLength(1);
      expect(await marksOf(s.classRef, check)).toEqual([]);
      expect(await checksOf(s.classRef)).toEqual({});
    });

    it("keeps the request counting when /recover answers retired", async () => {
      const { s, o, deps, check } = await unsettled("409");
      await age(s.classRef, check);
      stub.script("recover", { recover: "retired" });

      await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);

      expect(await marksOf(s.classRef, check)).toEqual([check.key]);
      expect(await checksOf(s.classRef)).toEqual({});
    });
  });

  it("leaves no check when /recover is refused", async () => {
    const s = student();
    const o = s.offering("435");
    const { deps } = depsFor(events);
    stub.script("chat", { cutAfter: "metadata" });
    stub.script("recover", { json: "probes/refusal-400-context.json", status: 400 });

    await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

    expect(calls("recover")).toHaveLength(1);
    expect(await checksOf(s.classRef)).toEqual({});
  });

  it("records a check when /recover is answered 503", async () => {
    const s = student();
    const o = s.offering("436");
    const { deps } = depsFor(events);
    stub.script("chat", { cutAfter: "metadata" });
    stub.script("recover", { json: "synthetic/refusal-503-unavailable.json", status: 503 });

    await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

    expect(calls("recover")).toHaveLength(1);
    expect((await onlyCheck(s.classRef)).requestId).toBe(chats()[0].requestId);
  });

  it("leaves no check when the resend /recover asked for as recoverable is refused", async () => {
    const s = student();
    const o = s.offering("437");
    const { deps } = depsFor(events);
    stub.script("chat", { cutAfter: "metadata" }, { json: "probes/refusal-400-context.json", status: 400 });
    stub.script("recover", { recover: "recoverable" });

    await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

    expect(chats()).toHaveLength(2);
    expect(await checksOf(s.classRef)).toEqual({});
  });

  it("commits the unit's logs, past the observation, while its event turn is in flight", async () => {
    const s = student();
    const o = s.offering("434");
    const { deps } = depsFor(events);
    stub.script("chat", { sse: "replays/hosted-new-http-1.sse", delayMs: 1_500 });
    await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);

    const turn = handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);
    const session = o.parentRef.collection("server").doc("session");
    let during: any;
    for (let i = 0; i < 40 && !during; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      if ((await o.parentRef.get()).get("delivery.code") === "REQUEST_PENDING") {
        during = (await session.get()).get("providerState.foreverlearning.buffer");
      }
    }
    await turn;

    expect(during.entries.map((e: any) => e.event.event_id)).toEqual(["l1", "e1"]);
    expect(during.nextCursor).toBe(4);
  });

  it("leaves no check for an event turn answered 409 twice with no request_id", async () => {
    const s = student();
    const o = s.offering("431");
    const { deps } = depsFor(events);
    stub.script("chat", inProgressNoId, inProgressNoId);

    await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

    expect(chats()).toHaveLength(2);
    expect(await checksOf(s.classRef)).toEqual({});
  });

  describe("in its resend form", () => {
    // An event turn whose chat gets no HTTP answer and whose resend is answered 409 in progress.
    const lostUnanswered = async (offeringId: string) => {
      const s = student();
      const o = s.offering(offeringId);
      const { deps } = depsFor({ ...events, chatTimeoutMs: 300 });
      stub.script("chat", { hang: true }, inProgress);
      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);
      const sent = chats()[0];
      stub.requests.length = 0;
      return { s, o, deps, sent, check: await onlyCheck(s.classRef) };
    };

    it("is recorded with the saved body and key and the conversation's path", async () => {
      const { o, sent, check } = await lostUnanswered("441");

      expect(check).toMatchObject({
        requestId: null, conversation: o.conversation.parentPath,
        resend: { key: sent.headers["idempotency-key"], bodyJson: sent.body },
      });
    });

    it("resends the saved body under the saved key, asks no /recover, and reserves and reports the stored reply stale", async () => {
      const { s, o, deps, sent, check } = await lostUnanswered("442");
      await age(s.classRef, check);

      await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);

      expect(chats()).toHaveLength(1);
      expect(chats()[0].body).toBe(sent.body);
      expect(chats()[0].headers["idempotency-key"]).toBe(sent.headers["idempotency-key"]);
      expect(routes()).not.toContain("recover");
      const stored = calls("delivery").map(r => JSON.parse(r.body));
      expect(stored.map(b => b.status)).toEqual(["reserved", "stale"]);
      expect(stored[0].request_id).toBe(chats()[0].requestId);
      expect(stored[0].request_id).toMatch(/^req_/);
      expect(stored[0].binding.page_visit_id).toBe(bodyOf(sent).context.activity_context.page_visit_id);
      expect(await replies(o.messagesCol)).toHaveLength(0);
      expect(await checksOf(s.classRef)).toEqual({});
    });

    it("stops the request counting toward its session's end when the resend's receipt is suppressed", async () => {
      const { s, o, deps, sent, check } = await lostUnanswered("446");
      expect(await marksOf(s.classRef, check)).toEqual([sent.headers["idempotency-key"]]);
      await age(s.classRef, check);
      stub.script("chat", { json: "probes/opportunity-receipt-suppressed.json" });

      await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);

      expect(chats()).toHaveLength(1);
      expect(await marksOf(s.classRef, check)).toEqual([]);
      expect(await checksOf(s.classRef)).toEqual({});
    });

    it("moves to /recover under the receipt's request id when the resend's receipt is still in progress", async () => {
      const { s, o, deps, check } = await lostUnanswered("447");
      await age(s.classRef, check);
      stub.script("chat", { body: { ...suppressedReceipt, status: "in_progress" } });

      await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);

      expect(chats()).toHaveLength(1);
      const after = await onlyCheck(s.classRef);
      expect(after).toMatchObject({ requestId: suppressedReceipt.request_id, key: check.key, checks: 1 });
      expect(after.resend).toBeUndefined();
      expect(after.claimedUntil).toBeUndefined();
      expect(after.dueAt - Date.now()).toBeGreaterThan(190_000);
      expect(await marksOf(s.classRef, after)).toEqual([check.key]);
      stub.requests.length = 0;

      await age(s.classRef, after);
      await handleMessageCreate(await o.sendLog("l2"), o.conversation, deps);

      expect(chats()).toHaveLength(0);
      expect(calls("recover").map(r => JSON.parse(r.body))).toEqual([{ request_id: suppressedReceipt.request_id }]);
      expect(calls("delivery").map(r => JSON.parse(r.body).status)).toEqual(["reserved", "stale"]);
      expect(await checksOf(s.classRef)).toEqual({});
    });

    it("moves to /recover under the request id the resend's stream named before it was cut", async () => {
      const { s, o, deps, check } = await lostUnanswered("440");
      await age(s.classRef, check);
      stub.script("chat", { cutAfter: "metadata" });

      await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);

      expect(chats()).toHaveLength(1);
      const after = await onlyCheck(s.classRef);
      expect(after.requestId).toBe(chats()[0].requestId);
      expect(after.requestId).toMatch(/^req_/);
      expect(after).toMatchObject({ key: check.key, checks: 1 });
      expect(after.resend).toBeUndefined();
      stub.requests.length = 0;

      await age(s.classRef, after);
      stub.script("recover", { recover: "committed" });
      await handleMessageCreate(await o.sendLog("l2"), o.conversation, deps);

      expect(chats()).toHaveLength(0);
      expect(calls("recover").map(r => JSON.parse(r.body))).toEqual([{ request_id: after.requestId }]);
      expect(await checksOf(s.classRef)).toEqual({});
    });

    it("reserves and reports stale the request a committed receipt from the resend names", async () => {
      const { s, o, deps, check } = await lostUnanswered("448");
      await age(s.classRef, check);
      stub.script("chat", { body: { ...suppressedReceipt, status: "committed" } });

      await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);

      expect(routes()).not.toContain("recover");
      expect(calls("delivery").map(r => JSON.parse(r.body))).toEqual(["reserved", "stale"].map(status => ({
        request_id: suppressedReceipt.request_id, component: "message", step_id: "", status, binding: check.binding,
      })));
      expect(await checksOf(s.classRef)).toEqual({});
      expect(await marksOf(s.classRef, check)).toEqual([check.key]);
    });

    it.each<[string, Record<string, unknown>, number]>([
      ["429", { error: true, code: "RATE_LIMITED", message: "slow down", request_id: "req_from_429" }, 429],
      ["503", { error: true, code: "DEVELOPER_UNAVAILABLE", message: "unavailable", request_id: "req_from_503" }, 503],
    ])("is recorded in resend form when the resend after a lost chat is answered %s naming a request id",
      async (label, body, status) => {
        const s = student();
        const o = s.offering(`444-${label}`);
        const { deps } = depsFor({ ...events, chatTimeoutMs: 300 });
        stub.script("chat", { hang: true }, { body, status });

        await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

        expect(chats()).toHaveLength(2);
        expect(routes()).not.toContain("recover");
        const check = await onlyCheck(s.classRef);
        expect(check).toMatchObject({
          requestId: null, resend: { key: chats()[0].headers["idempotency-key"], bodyJson: chats()[0].body },
        });
        expect(await marksOf(s.classRef, check)).toEqual([chats()[0].headers["idempotency-key"]]);
      });

    it("is not made in a typed turn answered 409, which waits and resends as without a check", async () => {
      const { s, o, deps } = await lostUnanswered("443");
      stub.script("chat", inProgress);

      await handleMessageCreate(await o.send("u1"), o.conversation, deps);

      expect(chats().map(r => bodyOf(r).context.trigger.kind)).toEqual(["learner_text", "learner_text"]);
      expect(routes()).not.toContain("recover");
      expect(await replies(o.messagesCol)).toHaveLength(1);
      expect((await onlyCheck(s.classRef)).checks).toBe(0);
    });
  });

  it("records the check of an event turn whose committed reply fails ap.response.v1", async () => {
    const s = student();
    const o = s.offering("444");
    const { deps } = depsFor(events);
    stub.script("chat", { sseText: editedSse("replays/hosted-new-http-1.sse", p => {
      delete p.delivery;
    }) });

    await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

    const sent = bodyOf(chats()[0]);
    expect(await onlyCheck(s.classRef)).toMatchObject({
      requestId: "req_2f4e1da230e24d094954d54637442d6a4d24104376fa58d242006df6ff2b9e95", sessionId: sent.session_id,
      binding: { page_visit_id: sent.context.activity_context.page_visit_id },
    });
    expect(await replies(o.messagesCol)).toHaveLength(0);
    expect((await o.parentRef.get()).get("status")).toBe("idle");
  });

  describe("with a committed reply whose display part does not parse", () => {
    const REPLY_ID = "req_2f4e1da230e24d094954d54637442d6a4d24104376fa58d242006df6ff2b9e95";
    const unparsed = () => ({ sseText: displayEditedSse("replays/hosted-new-http-1.sse", () => "not json") });

    it("records the check by request id, and a later check releases the reply", async () => {
      const s = student();
      const o = s.offering("447");
      const { deps } = depsFor(events);
      stub.script("chat", unparsed());

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

      const check = await onlyCheck(s.classRef);
      expect(check).toMatchObject({ requestId: REPLY_ID, sessionId: bodyOf(chats()[0]).session_id });
      expect(check.resend).toBeUndefined();
      expect(await replies(o.messagesCol)).toHaveLength(0);
      expect((await o.parentRef.get()).get("status")).toBe("idle");
      await age(s.classRef, check);
      stub.requests.length = 0;

      await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);

      expect(calls("recover").map(r => JSON.parse(r.body))).toEqual([{ request_id: REPLY_ID }]);
      expect(calls("delivery").map(r => JSON.parse(r.body).status)).toEqual(["reserved", "stale"]);
      expect(await checksOf(s.classRef)).toEqual({});
    });

    it("records the check by request id when it answers the resend after a lost chat", async () => {
      const s = student();
      const o = s.offering("448");
      const { deps } = depsFor({ ...events, chatTimeoutMs: 300 });
      stub.script("chat", { hang: true }, unparsed());

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

      expect(chats()).toHaveLength(2);
      const check = await onlyCheck(s.classRef);
      expect(check.requestId).toBe(REPLY_ID);
      expect(check.resend).toBeUndefined();
    });

    it("records the check by request id when it answers the resend /recover asked for as recoverable", async () => {
      const s = student();
      const o = s.offering("449");
      const { deps } = depsFor(events);
      stub.script("chat", { cutAfter: "metadata" }, unparsed());
      stub.script("recover", { recover: "recoverable" });

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

      expect(chats()).toHaveLength(2);
      expect((await onlyCheck(s.classRef)).requestId).toBe(REPLY_ID);
    });
  });

  describe("through the drain", () => {
    it("records the check of a dead drain's pending event turn and settles it", async () => {
      const s = student();
      const o = s.offering("461");
      const { deps } = depsFor(events);
      stub.script("chat", { cutAfter: "metadata" });
      stub.script("recover", { recover: "retired" });
      await handleMessageCreate(await o.sendEventLog("e0"), o.conversation, deps);
      const sent = chats()[0];
      await o.sendEventLog("e1", { runId: "run-2", createdAt: admin.firestore.Timestamp.fromMillis(Date.now()) });
      await reservationRef(o.parentRef).set({
        version: 1, sourceIds: ["e1"], sessionId: bodyOf(sent).session_id, key: "k-dead", bodyJson: sent.body, bodyHash: "h",
      });
      await o.parentRef.set({
        status: "generating", lockedAt: admin.firestore.Timestamp.fromMillis(Date.now() - 10 * 60 * 1000),
        delivery: { id: "d-dead", messageId: "e1", state: "unknown", code: "REQUEST_PENDING", requestId: "req_dead" },
      }, { merge: true });
      await o.parentRef.collection("server").doc("session")
        .set({ deliveryProvider: { deliveryId: "d-dead", provider: "foreverlearning" } }, { merge: true });

      await handleMessageCreate(await o.sendLog("l1", { createdAt: admin.firestore.Timestamp.fromMillis(Date.now()) }),
        o.conversation, deps);

      expect(await onlyCheck(s.classRef)).toMatchObject({
        requestId: "req_dead", sessionId: bodyOf(sent).session_id,
        binding: { page_visit_id: bodyOf(sent).context.activity_context.page_visit_id, interactive_id: null, basis: null },
      });
      expect((await o.parentRef.get()).get("delivery")).toBeUndefined();
      expect(await replies(o.messagesCol)).toHaveLength(0);
    });

    it("records the check of an event turn whose reply cannot be saved, and a later log keeps its logs", async () => {
      const s = student();
      const o = s.offering("462");
      const { deps } = depsFor(events);
      const commit = admin.firestore.WriteBatch.prototype.commit;
      let failed = false;
      jest.spyOn(admin.firestore.WriteBatch.prototype, "commit").mockImplementation(async function (this: any) {
        const caller = (new Error().stack ?? "").split("\n").find(line => line.includes("/src/chat/") && !line.includes(".test.ts")) ?? "";
        if (!failed && caller.includes("/drain.ts") && chats().some(r => r.end !== undefined)
            && (await o.parentRef.get()).get("delivery.code") === "REQUEST_PENDING") {
          failed = true;
          throw new Error("commit failed");
        }
        return commit.call(this);
      });
      await o.messagesCol.doc("l9").set({ ...o.docFor("log", 14384, 164319), createdAt: admin.firestore.Timestamp.fromMillis(9e12) });

      await handleMessageCreate(await o.sendEventLog("e1", { createdAt: admin.firestore.Timestamp.fromMillis(Date.now()) }),
        o.conversation, deps);

      expect(failed).toBe(true);
      expect(chats()).toHaveLength(1);
      expect((await onlyCheck(s.classRef)).requestId).toBe(chats()[0].requestId);
      expect(await replies(o.messagesCol)).toHaveLength(0);
      expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe("l9");
      const buffer = (await o.parentRef.collection("server").doc("session").get()).get("providerState.foreverlearning.buffer");
      expect(buffer.entries.map((e: any) => e.event.event_id)).toEqual(["e1", "l9"]);
      expect(buffer.entries[1].event.observation_cursor).toBe("3");
    });
  });

  describe("an event turn a dead drain lost", () => {
    // A saved request for e1 as a drain that died after sending it leaves one.
    const deadRequest = async (offeringId: string, requestId?: string) => {
      const s = student();
      const o = s.offering(offeringId);
      const { provider, deps } = depsFor(events);
      stub.script("chat", { cutAfter: "metadata" });
      stub.script("recover", { recover: "retired" });
      await handleMessageCreate(await o.sendEventLog("e0"), o.conversation, deps);
      const sent = chats()[0];
      await reservationRef(o.parentRef).set({
        version: 1, sourceIds: ["e1"], sessionId: bodyOf(sent).session_id, key: "k-dead", bodyJson: sent.body,
        bodyHash: "h", ...(requestId ? { requestId } : {}),
      });
      return { s, o, provider, sent };
    };

    it("is checked by the delivery's request id", async () => {
      const { s, o, provider, sent } = await deadRequest("451", "req_saved");

      await provider.lostEvent!({ conversation: o.conversation, owner: o.owner, requestId: "req_dead", turnAt: 1_000 });

      expect(await onlyCheck(s.classRef)).toMatchObject({
        requestId: "req_dead", sessionId: bodyOf(sent).session_id, turnAt: 1_000,
        binding: { page_visit_id: bodyOf(sent).context.activity_context.page_visit_id, interactive_id: null, basis: null },
      });
    });

    it("is checked by the saved request's id when the delivery has none", async () => {
      const { s, o, provider } = await deadRequest("452", "req_saved");

      await provider.lostEvent!({ conversation: o.conversation, owner: o.owner, turnAt: 1_000 });

      expect((await onlyCheck(s.classRef)).requestId).toBe("req_saved");
    });

    it("carries the saved request's record key and Idempotency-Key", async () => {
      const { s, o, provider } = await deadRequest("454", "req_saved");
      await reservationRef(o.parentRef).update({ recordKey: "r-dead" });

      await provider.lostEvent!({ conversation: o.conversation, owner: o.owner, turnAt: 1_000 });

      expect(await onlyCheck(s.classRef)).toMatchObject({ recordKey: "r-dead", key: "k-dead" });
    });

    it("is checked in its resend form when no request id was recorded", async () => {
      const { s, o, provider, sent } = await deadRequest("453");

      await provider.lostEvent!({ conversation: o.conversation, owner: o.owner, turnAt: 1_000 });

      expect(await onlyCheck(s.classRef)).toMatchObject({ requestId: null, resend: { key: "k-dead", bodyJson: sent.body } });
    });
  });
});
