// Event turns, their recovery and quiet turns on closed sessions, against a stub ForeverLearning. Runs
// under `npm run test:emulator`; self-skips without FIRESTORE_EMULATOR_HOST.
import * as fs from "fs";
import * as admin from "firebase-admin";
import * as path from "path";

import { FETCH_TIMEOUT_MS, clearActivityCache } from "../fetch-activity";
import { handleMessageCreate } from "../handle-create";
import { TutorProvider, createProviderRegistry } from "../provider";
import { sessionRef } from "../session";
import { clearCatalogCache } from "./catalog";
import { FL_CHAT_TIMEOUT_MS, FL_EVENT_TURN_DEADLINE_MS, FL_REQUEST_TIMEOUT_MS } from "./constants";
import { eventChecksOf } from "./event-recovery";
import {
  FIXTURES, WILDFIRE_INTERACTIVE, assistants, editedSse, flHarness, serveActivities,
} from "./emulator-harness";
import * as lease from "./lease";
import { reservationRef } from "./reservation";
import { markActivitySessionClosed, recordKeyOf } from "./session";
import { Answer, FlStub, startFlStub } from "./stub";
import { validateContext } from "./validate";

const HAS_EMULATOR = !!process.env.FIRESTORE_EMULATOR_HOST;
const describeEmu = HAS_EMULATOR ? describe : describe.skip;

jest.setTimeout(30000);

describeEmu("ForeverLearning event turns [emulator]", () => {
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

  const { depsFor, student, chats, bodyOf, replies, recordOf } = flHarness(() => db, () => stub, "fl-event-uid");
  const events = { config: assistants({ eventTurns: true }) };
  const routes = () => stub.requests.map(r => r.route);
  const keys = () => chats().map(r => r.headers["idempotency-key"]);
  const flState = async (o: { parentRef: admin.firestore.DocumentReference }) =>
    (await sessionRef(o.parentRef).get()).get("providerState.foreverlearning");
  const BASIS = { state_epoch: "epoch-1", state_cursor: "4" };
  const focusWind = {
    directive_id: "focus-wind", tier: "observe", basis: BASIS, evidence_refs: ["page 164319"], op: "focus",
    target: { interactive_id: WILDFIRE_INTERACTIVE, target_id: "terrain-wind" }, label: "Look at the wind",
  };
  const refusal = (code: string, requestId?: string) => ({
    error: true, code, message: code, ...(requestId ? { request_id: requestId } : {}),
  });

  it("sends a completed run's log as one system_event turn and writes its reply", async () => {
    const o = student().offering("301");
    const { deps } = depsFor(events);
    stub.script("chat", { sseText: editedSse("replays/hosted-new-http-1.sse", p => {
      p.directives = [focusWind];
    }) });
    await handleMessageCreate(await o.sendLog("l1", { action: "WindUpdated" }), o.conversation, deps);

    await handleMessageCreate(await o.sendEventLog("e1", {
      completeness: { collectionActive: false, unknownPeriods: true, dropped: 3 },
    }), o.conversation, deps);

    expect(chats()).toHaveLength(1);
    const body = bodyOf(chats()[0]);
    expect(validateContext(body.context)).toEqual({ ok: true, errors: [] });
    expect(body.prompt).toBe("");
    expect(body.context.trigger).toEqual({
      kind: "system_event", origin: "activity_player", opportunity_id: "opportunity-e1", reason: "run_completed",
    });
    expect(body.context.interactive_context).toMatchObject({ interactive_id: WILDFIRE_INTERACTIVE, basis: BASIS });
    const between = body.context.between_turn_activity;
    expect(between.completeness).toEqual({ collection_active: false, unknown_periods: true, dropped: 3, coalesced: 0 });
    expect(between.events.map((e: any) => e.event_id)).toEqual(["l1", "e1", "opportunity-e1"]);
    expect(between.events[2]).toMatchObject({
      name: "APOpportunityObserved", actor: "system", run_id: "run-1", observation_cursor: between.to_revision,
      details: { current: true, completed_run: true, run_active: false, learner_request_active: false, typing: false,
        guidance_active: false },
    });
    expect(between).toMatchObject({ from_revision: "0", to_revision: "3" });
    const [reply] = await replies(o.messagesCol);
    expect(reply.data()).toMatchObject({
      sourceMessageId: "e1",
      highlights: [{ op: "focus", interactiveId: WILDFIRE_INTERACTIVE, targetId: "terrain-wind", directiveId: "focus-wind" }],
    });
  });

  it("names the trigger and observation fields as ForeverLearning's own system_event example does", async () => {
    const o = student().offering("302");
    const { deps } = depsFor(events);

    await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

    const example = JSON.parse(fs.readFileSync(path.join(FIXTURES, "requests/system-event-chat.sanitized.json"), "utf8"));
    const context = bodyOf(chats()[0]).context;
    const sorted = (fields: object) => Object.keys(fields).sort();
    expect(sorted(context.trigger)).toEqual(sorted(example.context.trigger));
    const [mine, theirs] = [context, example.context].map(c => c.between_turn_activity.events.slice(-1)[0]);
    expect(sorted(mine)).toEqual(sorted(theirs));
    expect(sorted(mine.details)).toEqual(sorted(theirs.details));
  });

  it("sends a log without completeness with unknown periods", async () => {
    const o = student().offering("303");
    const { deps } = depsFor(events);

    await handleMessageCreate(await o.sendEventLog("e1", { completeness: undefined }), o.conversation, deps);

    expect(bodyOf(chats()[0]).context.between_turn_activity.completeness)
      .toEqual({ collection_active: true, unknown_periods: true, dropped: 0, coalesced: 0 });
  });

  it("sends 12 events after 12 buffered logs, the observation last and one more folded", async () => {
    const o = student().offering("304");
    const { deps } = depsFor(events);
    for (let i = 1; i <= 12; i++) {
      await handleMessageCreate(await o.sendLog(`l${i}`, { action: undefined }), o.conversation, deps);
    }

    await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

    const between = bodyOf(chats()[0]).context.between_turn_activity;
    expect(validateContext(bodyOf(chats()[0]).context).ok).toBe(true);
    expect(between.events).toHaveLength(12);
    expect(between.events.map((e: any) => e.event_id)).toEqual([
      ...Array.from({ length: 10 }, (_, i) => `l${i + 3}`), "e1", "opportunity-e1",
    ]);
    expect(between).toMatchObject({ to_revision: "14", completeness: { coalesced: 2 } });
  });

  it("counts folded logs ForeverLearning accepted only in coalesced, and others in dropped", async () => {
    const run = async (offeringId: string, accepted: (ids: string[]) => string[]) => {
      const { classRef, offering } = student();
      const o = offering(offeringId);
      const { deps } = depsFor(events);
      await handleMessageCreate(await o.send("u1"), o.conversation, deps);
      for (let i = 1; i <= 13; i++) {
        await handleMessageCreate(await o.sendLog(`w${i}`, { action: "WindUpdated" }), o.conversation, deps);
      }
      const ids = Array.from({ length: 13 }, (_, i) => `w${i + 1}`);
      await classRef.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "activities",
        recordKeyOf(o.owner, 14384), "acceptedLogs"), accepted(ids));

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

      return bodyOf(chats().slice(-1)[0]).context.between_turn_activity.completeness;
    };

    expect(await run("305", ids => ids)).toMatchObject({ dropped: 0, coalesced: 3 });
    expect(await run("306", ids => ids.filter(id => id !== "w2"))).toMatchObject({ dropped: 1, coalesced: 3 });
  });

  it("gives the next log a revision above the accepted observation", async () => {
    const o = student().offering("307");
    const { deps } = depsFor(events);
    await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);
    const first = bodyOf(chats()[0]).context.between_turn_activity;

    await handleMessageCreate(await o.sendLog("l2"), o.conversation, deps);
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);

    const next = bodyOf(chats()[1]).context.between_turn_activity;
    expect(next.capture_epoch).toBe(first.capture_epoch);
    expect(next.from_revision).toBe(first.to_revision);
    expect(next.events.map((e: any) => [e.event_id, Number(e.observation_cursor)]))
      .toEqual([["l2", Number(first.to_revision) + 1]]);
  });

  // A typed turn on activity 14384, then plain logs and a completed run's log drained as one unit on
  // activity 14385, which has nothing buffered: the next typed turn there sends no accepted log again.
  it.each<[string, Answer | undefined]>([
    ["a reply", undefined],
    ["a suppressed receipt", { json: "probes/opportunity-receipt-suppressed.json" }],
  ])("sends no event logs again once %s accepts them as the first unit on a new activity's session",
    async (_label, answer) => {
      const o = student().offering("309");
      const { deps } = depsFor(events);
      await handleMessageCreate(await o.send("u1"), o.conversation, deps);
      const onB = { activityId: 14385, pageId: 164327, pageVisitId: "pv-164327" };
      await o.sendLog("l1", onB);
      await o.sendLog("l2", onB);
      if (answer) {
        stub.script("chat", answer);
      }

      await handleMessageCreate(await o.sendEventLog("e1", onB), o.conversation, deps);
      await handleMessageCreate(await o.send("u2", 14385, 164327), o.conversation, deps);

      expect(chats()).toHaveLength(3);
      const [first, event, next] = chats().map(r => bodyOf(r).context.between_turn_activity);
      expect(event.capture_epoch).not.toBe(first.capture_epoch);
      expect(event.events.map((e: any) => e.event_id)).toEqual(["l1", "l2", "e1", "opportunity-e1"]);
      expect(next.capture_epoch).toBe(event.capture_epoch);
      expect(next.from_revision).toBe(event.to_revision);
      expect(next.events).toEqual([]);
    });

  it("carries a log on an activity whose session could not be prepared into that activity's first event turn", async () => {
    const o = student().offering("310");
    const { deps } = depsFor(events);
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const onB = { activityId: 14385, pageId: 164327, pageVisitId: "pv-164327" };
    stub.script("prepare", { json: "synthetic/refusal-503-unavailable.json", status: 503 });

    await handleMessageCreate(await o.sendLog("l1", onB), o.conversation, deps);
    await handleMessageCreate(await o.sendLog("l2", onB), o.conversation, deps);
    await handleMessageCreate(await o.sendEventLog("e1", onB), o.conversation, deps);

    expect(routes().filter(r => r === "prepare")).toHaveLength(3);
    expect(chats()).toHaveLength(2);
    expect(bodyOf(chats()[1]).context.between_turn_activity.events.map((e: any) => e.event_id))
      .toEqual(["l1", "l2", "e1", "opportunity-e1"]);
  });

  it("sends no log of an activity whose session could not be prepared with another activity's turn", async () => {
    const o = student().offering("312");
    const { deps } = depsFor(events);
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const onB = { activityId: 14385, pageId: 164327, pageVisitId: "pv-164327" };
    stub.script("prepare", { json: "synthetic/refusal-503-unavailable.json", status: 503 });

    await handleMessageCreate(await o.sendLog("l1", onB), o.conversation, deps);
    await handleMessageCreate(await o.send("u2"), o.conversation, deps);

    expect(chats()).toHaveLength(2);
    expect(bodyOf(chats()[1]).context.between_turn_activity.events).toEqual([]);
  });

  // The first event turn on activity 14385's session, whose drain dies after saving its request and
  // before sending it: the next drain resends the saved body, and the next typed turn sends none of the
  // unit's logs again.
  it("sends no event logs again once a resent first event turn on a session is accepted", async () => {
    const o = student().offering("311");
    const { deps } = depsFor(events);
    await handleMessageCreate(await o.send("u1"), o.conversation, deps);
    const onB = { activityId: 14385, pageId: 164327, pageVisitId: "pv-164327" };
    let dying = false;
    let died = false;
    const withClassLease = lease.withClassLease;
    jest.spyOn(lease, "withClassLease").mockImplementation((async (...args: Parameters<typeof withClassLease>) => {
      if (!died && args[2] === FL_CHAT_TIMEOUT_MS) {
        dying = true;
        throw new Error("the drain dies");
      }
      return withClassLease(...args);
    }) as typeof withClassLease);
    const commit = admin.firestore.WriteBatch.prototype.commit;
    jest.spyOn(admin.firestore.WriteBatch.prototype, "commit").mockImplementation(async function (this: any) {
      if (dying && !died) {
        died = true;
        throw new Error("the drain dies");
      }
      return commit.call(this);
    });
    await expect(handleMessageCreate(await o.sendEventLog("e1", onB), o.conversation, deps)).rejects.toThrow();
    expect(died).toBe(true);
    expect(chats()).toHaveLength(1);
    const saved = (await reservationRef(o.parentRef).get()).get("bodyJson");
    await o.parentRef.set({ lockedAt: admin.firestore.Timestamp.fromMillis(Date.now() - 10 * 60 * 1000) }, { merge: true });

    await handleMessageCreate(await o.messagesCol.doc("e1").get(), o.conversation, deps);
    await handleMessageCreate(await o.send("u2", 14385, 164327), o.conversation, deps);

    expect(chats()).toHaveLength(3);
    expect(chats()[1].body).toBe(saved);
    const [event, next] = chats().slice(1).map(r => bodyOf(r).context.between_turn_activity);
    expect(event.events.map((e: any) => e.event_id)).toEqual(["e1", "opportunity-e1"]);
    expect(next.capture_epoch).toBe(event.capture_epoch);
    expect(next.from_revision).toBe(event.to_revision);
    expect(next.events).toEqual([]);
  });

  it("sends nothing for a completed run where the entry does not take event turns", async () => {
    const o = student().offering("308");
    const { deps } = depsFor();

    await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

    expect(chats()).toHaveLength(0);
    expect(await replies(o.messagesCol)).toHaveLength(0);
  });

  describe("receipts and silent replies", () => {
    it("writes nothing for a suppressed receipt, clears the request and advances to its interval", async () => {
      const o = student().offering("311");
      const { deps } = depsFor(events);
      stub.script("chat", { json: "probes/opportunity-receipt-suppressed.json" });
      await handleMessageCreate(await o.sendLog("l1"), o.conversation, deps);

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

      expect(await replies(o.messagesCol)).toHaveLength(0);
      expect((await o.parentRef.collection("server").doc("request").get()).exists).toBe(false);
      const sent = bodyOf(chats()[0]).context.between_turn_activity;
      const buffer = (await flState(o)).buffer;
      expect(buffer).toMatchObject({ captureEpoch: sent.capture_epoch, acceptedRevision: Number(sent.to_revision), entries: [] });

      await handleMessageCreate(await o.sendLog("l2"), o.conversation, deps);
      await handleMessageCreate(await o.send("u1"), o.conversation, deps);

      const next = bodyOf(chats()[1]).context.between_turn_activity;
      expect(Number(next.events[0].observation_cursor)).toBeGreaterThan(Number(sent.to_revision));
      expect(await replies(o.messagesCol)).toHaveLength(1);
    });

    it("writes nothing for a no_reply", async () => {
      const o = student().offering("312");
      const { deps } = depsFor(events);
      stub.script("chat", { sse: "replays/local-v3-no-reply.sse" });

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

      expect(chats()).toHaveLength(1);
      expect(await replies(o.messagesCol)).toHaveLength(0);
      expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe("e1");
    });
  });

  describe("recovery", () => {
    it("fetches the result of a request /recover calls committed, with no second chat", async () => {
      const o = student().offering("321");
      const { deps } = depsFor(events);
      stub.script("chat", { cutAfter: "metadata" });

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

      const recover = stub.requests.find(r => r.route === "recover");
      const requestId = JSON.parse(recover?.body ?? "{}").request_id;
      expect(requestId).toBe(chats()[0].requestId);
      expect(requestId).toMatch(/^req_/);
      expect(routes().filter(r => r === "chat" || r === "requests" || r === "recover")).toEqual(["chat", "recover", "requests"]);
      expect(stub.requests.find(r => r.route === "requests")?.path).toBe(`/v1/requests/${requestId}`);
      const [reply] = await replies(o.messagesCol);
      expect(reply.get("sourceMessageId")).toBe("e1");
      expect(reply.get("userText")).toEqual(expect.any(String));
    });

    it("sends the same body under the same key once more when /recover calls it recoverable", async () => {
      const o = student().offering("322");
      const { deps } = depsFor(events);
      stub.script("chat", { cutAfter: "metadata" });
      stub.script("recover", { recover: "recoverable" });

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

      const [first, again] = chats();
      expect(chats()).toHaveLength(2);
      expect(again.body).toBe(first.body);
      expect(new Set(keys()).size).toBe(1);
      expect(await replies(o.messagesCol)).toHaveLength(1);
    });

    it.each(["in_progress", "retired", "failed"] as const)(
      "writes nothing and sends nothing more when /recover answers %s", async status => {
        const o = student().offering(`323-${status}`);
        const { deps } = depsFor(events);
        stub.script("chat", { cutAfter: "metadata" });
        stub.script("recover", { recover: status });

        await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

        expect(routes().filter(r => r === "chat" || r === "requests")).toEqual(["chat"]);
        expect(await replies(o.messagesCol)).toHaveLength(0);
        expect((await o.parentRef.get()).get("delivery")).toBeUndefined();
        expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe("e1");
      });

    it("advances to the interval a suppressed /recover answer accepted, and writes nothing", async () => {
      const o = student().offering("325");
      const { deps } = depsFor(events);
      stub.script("chat", { cutAfter: "metadata" });
      stub.script("recover", { recover: "suppressed" });

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

      expect(routes().filter(r => r === "chat" || r === "requests")).toEqual(["chat"]);
      expect(await replies(o.messagesCol)).toHaveLength(0);
      expect((await o.parentRef.collection("server").doc("request").get()).exists).toBe(false);
      const sent = bodyOf(chats()[0]).context.between_turn_activity;
      expect((await flState(o)).buffer).toMatchObject({
        captureEpoch: sent.capture_epoch, acceptedRevision: Number(sent.to_revision), entries: [],
      });
    });

    it("asks /recover nothing after a 409 in progress answered twice", async () => {
      const o = student().offering("326");
      const { deps } = depsFor(events);
      const inProgress = { json: "synthetic/refusal-409-request-in-progress.json", status: 409 };
      stub.script("chat", inProgress, inProgress);

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

      expect(chats()).toHaveLength(2);
      expect(routes().filter(r => r === "recover" || r === "requests")).toEqual([]);
      expect(await replies(o.messagesCol)).toHaveLength(0);
    });

    it("takes a receipt answering a typed turn as unconfirmed", async () => {
      const o = student().offering("327");
      const { deps } = depsFor(events);
      stub.script("chat", { json: "probes/opportunity-receipt-suppressed.json" });

      await handleMessageCreate(await o.send("u1"), o.conversation, deps);

      const receipt = JSON.parse(fs.readFileSync(path.join(FIXTURES, "probes/opportunity-receipt-suppressed.json"), "utf8"));
      expect((await o.parentRef.get()).get("delivery"))
        .toMatchObject({ state: "unknown", code: "DELIVERY_UNCONFIRMED", requestId: receipt.request_id });
    });

    it.each(["in_progress", "committed"])(
      "asks /recover for the request id of a receipt answering an event turn with any status but suppressed, and records the check it leaves open (%s)",
      async status => {
        const { classRef, offering } = student();
        const o = offering(`328-${status}`);
        const { deps } = depsFor(events);
        const receipt = JSON.parse(fs.readFileSync(path.join(FIXTURES, "probes/opportunity-receipt-suppressed.json"), "utf8"));
        stub.script("chat", { body: { ...receipt, status } });
        stub.script("recover", { recover: "in_progress" });

        await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

        const recover = stub.requests.find(r => r.route === "recover");
        expect(JSON.parse(recover?.body ?? "{}")).toEqual({ request_id: receipt.request_id });
        const checks = Object.values(eventChecksOf(await classRef.get()));
        expect(checks).toHaveLength(1);
        expect(checks[0]).toMatchObject({ requestId: receipt.request_id });
        expect(await replies(o.messagesCol)).toHaveLength(0);
      });

    it("asks /recover for the request id a 5xx refusal names", async () => {
      const o = student().offering("324");
      const { deps } = depsFor(events);
      stub.script("chat", { body: refusal("DEVELOPER_UNAVAILABLE", "req_from_refusal"), status: 503 });
      stub.script("recover", { recover: "in_progress" });

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

      const recover = stub.requests.find(r => r.route === "recover");
      expect(JSON.parse(recover?.body ?? "{}")).toEqual({ request_id: "req_from_refusal" });
    });

    describe("a chat with no HTTP answer", () => {
      const lost = async (offeringId: string, ...resend: Parameters<FlStub["script"]>[1][]) => {
        const { classRef, offering } = student();
        const o = offering(offeringId);
        const { deps } = depsFor({ ...events, chatTimeoutMs: 300 });
        stub.script("chat", { hang: true }, ...resend);
        await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);
        return { o, classRef };
      };

      it("is sent once more, the same body under the same key, and its reply written", async () => {
        const { o } = await lost("331");

        expect(chats()).toHaveLength(2);
        expect(chats()[1].body).toBe(chats()[0].body);
        expect(new Set(keys()).size).toBe(1);
        expect(routes()).not.toContain("recover");
        expect(await replies(o.messagesCol)).toHaveLength(1);
      });

      it.each<[string, Record<string, unknown>, number]>([
        ["409 REQUEST_FAILED", refusal("REQUEST_FAILED", "req_from_resend"), 409],
        ["409 REQUEST_IN_PROGRESS", refusal("REQUEST_IN_PROGRESS", "req_from_resend"), 409],
        ["422 IDEMPOTENCY_KEY_REUSED", refusal("IDEMPOTENCY_KEY_REUSED", "req_from_resend"), 422],
      ])("writes nothing and sends nothing more when the resend is answered %s", async (_label, body, status) => {
        const errors = jest.spyOn(console, "error");
        const { o, classRef } = await lost(`332-${status}-${String(body.code)}`, { body, status });
        const checks = Object.values(eventChecksOf(await classRef.get()));
        if (body.code === "REQUEST_IN_PROGRESS") {
          expect(checks).toHaveLength(1);
          expect(checks[0]).toMatchObject({
            requestId: null, resend: { key: keys()[0], bodyJson: chats()[0].body },
          });
        } else {
          expect(checks).toEqual([]);
        }

        expect(chats()).toHaveLength(2);
        expect(new Set(keys()).size).toBe(1);
        expect(routes()).not.toContain("recover");
        expect(await replies(o.messagesCol)).toHaveLength(0);
        expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe("e1");
        const keyReused = errors.mock.calls.some(c => String(c[0]).includes("refused its own key"));
        expect(keyReused).toBe(body.code === "IDEMPOTENCY_KEY_REUSED");
        errors.mockRestore();
      });
    });
  });

  describe("an event turn whose drain started long ago", () => {
    // Deps whose provider sees the drain as started long enough ago to leave `leftMs` of the event turn's limit.
    const leaving = (leftMs: number, opts: { requestTimeoutMs?: number } = {}) => {
      const { deps, provider } = depsFor({ ...events, ...opts });
      const late: TutorProvider = {
        ...provider,
        processTurn: turn => provider.processTurn({
          ...turn, drainStartedAt: turn.drainStartedAt - (FL_EVENT_TURN_DEADLINE_MS - leftMs),
        }),
      };
      return { ...deps, providers: () => createProviderRegistry({ foreverlearning: () => late }) };
    };

    it("prepares no session for an event log with less than a request's time left of its drain", async () => {
      const o = student().offering("337");
      const { deps, provider } = depsFor(events);
      const late: TutorProvider = {
        ...provider,
        switchActivity: doc => provider.switchActivity!({
          ...doc, drainStartedAt: doc.drainStartedAt - (FL_EVENT_TURN_DEADLINE_MS - 4_000),
        }),
        processTurn: turn => provider.processTurn({
          ...turn, drainStartedAt: turn.drainStartedAt - (FL_EVENT_TURN_DEADLINE_MS - 4_000),
        }),
      };
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation,
        { ...deps, providers: () => createProviderRegistry({ foreverlearning: () => late }) });

      expect(routes()).not.toContain("prepare");
      expect(chats()).toHaveLength(0);
      warn.mockRestore();
    });

    it.each([
      ["leaves the chat its whole timeout", FL_CHAT_TIMEOUT_MS + 3_000, 2],
      ["would cut into the chat's timeout", FL_CHAT_TIMEOUT_MS + 300, 1],
    ] as Array<[string, number, number]>)("reads the catalog a second time after a timeout only when that %s", async (_label, leftMs, reads) => {
      const o = student().offering(`338-${reads}`);
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      const deps = leaving(leftMs, { requestTimeoutMs: 500 });
      stub.script("catalog", { hang: true });

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps).catch(() => undefined);

      expect(routes().filter(r => r === "catalog")).toHaveLength(reads);
      warn.mockRestore();
    });

    it("ends a chat with no answer by the limit, and sends it no more", async () => {
      const o = student().offering("335");
      stub.script("chat", { hang: true });
      const started = Date.now();

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, leaving(6_500));

      expect(Date.now() - started).toBeLessThan(15_000);
      expect(chats()).toHaveLength(1);
      expect(await replies(o.messagesCol)).toHaveLength(0);
    });

    it("leaves /recover to the recorded check when less than a request's time is left", async () => {
      const { classRef, offering } = student();
      const o = offering("336");
      stub.script("chat", { body: refusal("DEVELOPER_UNAVAILABLE", "req_late"), status: 503, delayMs: 1_500 });
      stub.script("recover", { recover: "in_progress" });

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, leaving(6_000));

      expect(chats()).toHaveLength(1);
      expect(routes()).not.toContain("recover");
      const checks = Object.values(eventChecksOf(await classRef.get()));
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({ requestId: "req_late" });
    });

    it("ends a slow activity fetch by the limit", async () => {
      const o = student().offering("338");
      const served = (globalThis as any).fetch;
      let fetched = false;
      (globalThis as any).fetch = (url: string, init?: RequestInit) => /\/api\/v1\/activities\//.test(url)
        ? new Promise((_, reject) => {
          fetched = true;
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })
        : served(url, init);
      const started = Date.now();
      try {
        await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, leaving(2_500));
      } finally {
        (globalThis as any).fetch = served;
      }

      expect(fetched).toBe(true);
      expect(Date.now() - started).toBeLessThan(FETCH_TIMEOUT_MS - 1_500);
      expect(chats()).toHaveLength(0);
    });

    it("ends the status check after a refused session by the limit", async () => {
      const o = student().offering("339");
      stub.script("chat", { body: refusal("DEVELOPER_OPERATION_REFUSED"), status: 403, delayMs: 5_000 });
      stub.script("status", { hang: true });
      const started = Date.now();

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, leaving(6_000));

      expect(routes()).toContain("status");
      expect(Date.now() - started).toBeLessThan(5_000 + FL_REQUEST_TIMEOUT_MS - 1_500);
    });

    it("sends no chat when the limit leaves less than a request's time", async () => {
      const o = student().offering("337");

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, leaving(4_000));

      expect(chats()).toHaveLength(0);
      expect(await replies(o.messagesCol)).toHaveLength(0);
    });

    it("gives up waiting for the class lease a request's time before the limit, sending no chat", async () => {
      const { classRef, offering } = student();
      const o = offering("340");
      await handleMessageCreate(await o.send("u1"), o.conversation, depsFor(events).deps);
      stub.requests.length = 0;
      await classRef.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "lease"),
        { holder: "other", expiresAt: Date.now() + 5_000 });
      const started = Date.now();

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, leaving(9_000));

      const waited = Date.now() - started;
      expect(waited).toBeGreaterThanOrEqual(9_000 - FL_REQUEST_TIMEOUT_MS - 1_000);
      expect(waited).toBeLessThan(5_000);
      expect(chats()).toHaveLength(0);
      expect((await replies(o.messagesCol)).filter(r => r.get("sourceMessageId") === "e1")).toHaveLength(0);
    });
  });

  describe("a failed event turn", () => {
    let n = 0;
    it.each<[string, (o: any) => Promise<void>, Record<string, unknown>]>([
      ["a refused request", async () => {
        stub.script("chat", { json: "synthetic/refusal-409-request-failed.json", status: 409 });
      }, {}],
      ["a packet that fails validation", async () => undefined,
        { completeness: { collectionActive: true, unknownPeriods: false, dropped: -1 } }],
      ["a session that cannot be prepared", async () => {
        stub.setDefault("prepare", { json: "synthetic/refusal-503-unavailable.json", status: 503 });
      }, {}],
    ])("after %s keeps the unit's logs for the next typed turn", async (_label, arrange, fields) => {
      const o = student().offering(`341-${n++}`);
      const { deps } = depsFor(events);
      await arrange(o);

      await handleMessageCreate(await o.sendEventLog("e1", fields), o.conversation, deps);

      expect(await replies(o.messagesCol)).toHaveLength(0);
      expect((await o.parentRef.get()).get("delivery")).toBeUndefined();
      expect((await o.parentRef.get()).get("lastProcessedMessageId")).toBe("e1");
      stub.requests.length = 0;
      stub.setDefault("prepare", { json: "replays/hosted-new-http-0.response.json" });
      await handleMessageCreate(await o.send("u1"), o.conversation, deps);
      const between = bodyOf(chats()[0]).context.between_turn_activity;
      expect(between.events.map((e: any) => e.event_id)).toEqual(["e1"]);
      expect(between.to_revision).toBe("2");
    });
  });

  describe("quiet turns on a closed session", () => {
    // A conversation whose session for the activity is closed, with the record naming another open
    // session when `other`.
    const closedSetup = async (offeringId: string, other: boolean) => {
      const { classRef, offering } = student();
      const o = offering(offeringId);
      const { deps } = depsFor(events);
      await handleMessageCreate(await o.send("u0"), o.conversation, deps);
      const old = (await recordOf(classRef, o))?.sessionId as string;
      await markActivitySessionClosed(classRef, recordKeyOf(o.owner, 14384), old);
      if (other) {
        await classRef.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "activities",
          recordKeyOf(o.owner, 14384)), { sessionId: "open-session", preparedAt: Date.now() });
      }
      stub.requests.length = 0;
      return { o, deps, classRef, old };
    };

    it.each<[string, boolean]>([["the activity's open session", true], ["a newly prepared session", false]])(
      "sends an interactive-surface turn and an event turn on %s, with no delivery or notice", async (_label, other) => {
        for (const kind of ["interactive", "event"]) {
          const { o, deps, old } = await closedSetup(`351-${kind}-${other}`, other);
          const doc = kind === "interactive" ? await o.sendInteractive("q1") : await o.sendEventLog("q1");

          await handleMessageCreate(doc, o.conversation, deps);

          expect(chats()).toHaveLength(1);
          const sessionId = bodyOf(chats()[0]).session_id;
          expect(sessionId).not.toBe(old);
          if (kind === "event") {
            expect(bodyOf(chats()[0]).context.between_turn_activity.events.map((e: any) => e.event_id))
              .toEqual(["q1", "opportunity-q1"]);
          }
          if (other) {
            expect(sessionId).toBe("open-session");
          } else {
            expect(routes()).toContain("prepare");
          }
          expect((await o.parentRef.get()).get("delivery")).toBeUndefined();
          expect((await o.messagesCol.where("kind", "==", "delivery").get()).empty).toBe(true);
          expect((await flState(o)).sessions[recordKeyOf(o.owner, 14384)]).toBe(sessionId);
        }
      });

    it("records a typed turn's closed delivery in the same setup", async () => {
      const { o, deps } = await closedSetup("352", true);

      await handleMessageCreate(await o.send("u1"), o.conversation, deps);

      expect(chats()).toHaveLength(0);
      expect((await o.parentRef.get()).get("delivery")).toMatchObject({ messageId: "u1", state: "closed", code: "SESSION_CLOSED" });
    });

    it.each(["interactive", "event"])(
      "sends a quiet %s turn refused at the door on a closed session once more, on a new session under a new key",
      async kind => {
      const { classRef, offering } = student();
      const o = offering(`353-${kind}`);
      const { deps } = depsFor(events);
      await handleMessageCreate(await o.send("u0"), o.conversation, deps);
      const old = (await recordOf(classRef, o))?.sessionId;
      stub.requests.length = 0;
      stub.script("chat", { json: "probes/refusal-403.json", status: 403 });
      stub.script("status", { json: "probes/status-closed.json" });

      await handleMessageCreate(kind === "event" ? await o.sendEventLog("i1") : await o.sendInteractive("i1"),
        o.conversation, deps);

      expect(chats()).toHaveLength(2);
      const [refused, again] = chats();
      expect(bodyOf(refused).session_id).toBe(old);
      expect(bodyOf(again).session_id).not.toBe(old);
      if (kind === "event") {
        for (const body of [refused, again].map(bodyOf)) {
          expect(body.context.between_turn_activity.events.map((e: any) => e.event_id)).toEqual(["i1", "opportunity-i1"]);
        }
      }
      expect(new Set(keys()).size).toBe(2);
      expect(routes()).toContain("prepare");
      const [, reply] = await replies(o.messagesCol);
      expect(reply.get("sourceMessageId")).toBe("i1");
      expect((await recordOf(classRef, o))?.sessionId).toBe(bodyOf(again).session_id);
    });

    it.each(["interactive", "event"])("leaves the activity's session out of the state when a %s turn's resend is refused too",
      async kind => {
      const { classRef, offering } = student();
      const o = offering(`354-${kind}`);
      const { deps } = depsFor(events);
      await handleMessageCreate(await o.send("u0"), o.conversation, deps);
      stub.requests.length = 0;
      stub.script("chat", { json: "probes/refusal-403.json", status: 403 }, { json: "probes/refusal-403.json", status: 403 });
      stub.script("status", { json: "probes/status-closed.json" }, { json: "probes/status-closed.json" });

      await handleMessageCreate(kind === "event" ? await o.sendEventLog("i1") : await o.sendInteractive("i1"),
        o.conversation, deps);

      expect(chats()).toHaveLength(2);
      expect((await flState(o)).sessions?.[recordKeyOf(o.owner, 14384)]).toBeUndefined();
      stub.requests.length = 0;
      await handleMessageCreate(await o.sendInteractive("i2"), o.conversation, deps);
      expect(routes()).toContain("prepare");
      expect((await recordOf(classRef, o))?.sessionId).toBe(bodyOf(chats()[0]).session_id);
    });

    // A log and a completed run's log drained as one unit, refused at the door on a closed session and
    // moved to a new one, whose resend is refused too: the turn fails, or its drain dies once the
    // resend is sent.
    it.each<[string, boolean]>([["fails", false], ["dies with the resend pending", true]])(
      "keeps a moved event turn's logs for the next typed turn on the new session when the turn %s",
      async (_label, dies) => {
      const { classRef, offering } = student();
      const o = offering(`358-${dies}`);
      const { deps } = depsFor(events);
      await handleMessageCreate(await o.send("u0"), o.conversation, deps);
      const old = (await recordOf(classRef, o))?.sessionId;
      stub.requests.length = 0;
      stub.script("chat", { json: "probes/refusal-403.json", status: 403 },
        { body: refusal("DEVELOPER_WORKSPACE_NOT_READY"), status: 503 });
      stub.script("status", { json: "probes/status-closed.json" });
      let died = false;
      if (dies) {
        const commit = admin.firestore.WriteBatch.prototype.commit;
        jest.spyOn(admin.firestore.WriteBatch.prototype, "commit").mockImplementation(async function (this: any) {
          if (!died && chats().length === 2 && chats()[1].end !== undefined) {
            died = true;
            throw new Error("the drain dies");
          }
          return commit.call(this);
        });
      }
      await o.sendLog("l1");

      const drained = handleMessageCreate(await o.sendEventLog("i1"), o.conversation, deps);
      if (dies) {
        await expect(drained).rejects.toThrow();
        expect(died).toBe(true);
        expect((await o.parentRef.get()).get("delivery.code")).toBe("REQUEST_PENDING");
        await o.parentRef.set({ lockedAt: admin.firestore.Timestamp.fromMillis(Date.now() - 10 * 60 * 1000) }, { merge: true });
      } else {
        await drained;
      }

      expect(chats()).toHaveLength(2);
      const moved = bodyOf(chats()[1]).session_id;
      expect(moved).not.toBe(old);
      stub.requests.length = 0;
      await handleMessageCreate(await o.send("u1"), o.conversation, deps);
      const body = bodyOf(chats()[0]);
      expect(body.session_id).toBe(moved);
      expect(body.context.between_turn_activity.events.map((e: any) => e.event_id)).toEqual(["l1", "i1"]);
    });

    it("keeps a failed event turn's logs for the next typed turn on the session the turn itself prepared", async () => {
      const { o, deps, old } = await closedSetup("359", false);
      stub.script("prepare", { json: "synthetic/refusal-503-unavailable.json", status: 503 });
      stub.script("chat", { body: refusal("DEVELOPER_WORKSPACE_NOT_READY"), status: 503 });

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

      expect(routes().filter(r => r === "prepare")).toHaveLength(2);
      expect(chats()).toHaveLength(1);
      const moved = bodyOf(chats()[0]).session_id;
      expect(moved).not.toBe(old);
      stub.requests.length = 0;
      await handleMessageCreate(await o.send("u1"), o.conversation, deps);
      const body = bodyOf(chats()[0]);
      expect(body.session_id).toBe(moved);
      expect(body.context.between_turn_activity.events.map((e: any) => e.event_id)).toEqual(["e1"]);
    });

    describe("an unused session past its expiry", () => {
      const expiredSetup = async (offeringId: string) => {
        const { classRef, offering } = student();
        const o = offering(offeringId);
        const { deps } = depsFor(events);
        await handleMessageCreate(await o.send("u0"), o.conversation, deps);
        const old = (await recordOf(classRef, o))?.sessionId as string;
        await classRef.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "activities",
          recordKeyOf(o.owner, 14384)), { sessionId: old, preparedAt: Date.now(), tutorRequests: [],
          expiresAt: new Date(Date.now() - 1_000).toISOString() });
        stub.requests.length = 0;
        return { o, deps, classRef, old };
      };

      it("records a typed turn's closed delivery", async () => {
        const { o, deps } = await expiredSetup("356");

        await handleMessageCreate(await o.send("u1"), o.conversation, deps);

        expect(chats()).toHaveLength(0);
        expect((await o.parentRef.get()).get("delivery")).toMatchObject({ messageId: "u1", state: "closed", code: "SESSION_CLOSED" });
      });

      it("moves a quiet interactive turn to a new session", async () => {
        const { o, deps, old } = await expiredSetup("357");

        await handleMessageCreate(await o.sendInteractive("q1"), o.conversation, deps);

        expect(routes()).toContain("prepare");
        expect(chats()).toHaveLength(1);
        const sessionId = bodyOf(chats()[0]).session_id;
        expect(sessionId).not.toBe(old);
        expect((await o.parentRef.get()).get("delivery")).toBeUndefined();
        expect((await flState(o)).sessions[recordKeyOf(o.owner, 14384)]).toBe(sessionId);
      });
    });

    it("sends a later typed turn on the moved-to session, not the closed one, after the moved turn's reply is invalid",
      async () => {
      const { o, deps } = await closedSetup("355", false);
      stub.script("chat", { sseText: editedSse("replays/hosted-new-http-1.sse", p => {
        p.disposition = "not-a-disposition";
      }) });

      await handleMessageCreate(await o.sendEventLog("e1"), o.conversation, deps);

      expect(chats()).toHaveLength(1);
      const moved = bodyOf(chats()[0]).session_id;
      stub.requests.length = 0;
      await handleMessageCreate(await o.send("u1"), o.conversation, deps);
      expect((await o.parentRef.get()).get("delivery")).toBeUndefined();
      expect(bodyOf(chats()[0]).session_id).toBe(moved);
    });
  });
});
