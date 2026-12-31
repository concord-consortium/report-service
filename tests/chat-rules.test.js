// Chat security rules against the Firestore emulator: the old per-page path (anonymous and learner
// docs under chats/{key}/activities/{activityId}/pages/{pageId}), the learner path
// (chats/{uid}/offerings/{offeringId}), and the backend-only docs (server/session, the learner class
// doc and its attentionQueue, attentionBatches, attentionReceipts and sessionCatalogs, config/chatAssistants,
// config/flStagingIdMap, chatWakes).
//
// Run from tests/ with:  npx firebase -c ../firebase.json emulators:exec --only firestore "npm test"
// (the emulator from firebase-tools on Node 22, jest on Node 18; the @firebase/rules-unit-testing v1
// harness, where `auth` is the token). Admin app writes bypass rules, mirroring the report-service
// function's Admin SDK writes.
const firebase = require("@firebase/rules-unit-testing");

const PROJECT = "report-service-dev";
const RUN_KEY = "chat-run-key-0123456789"; // > 10 chars, anonymous owner field

// unique path per test so runs don't contaminate each other (the harness doesn't clear between tests)
let counter = 0;
function chatPaths() {
  const key = `${RUN_KEY}`;
  const act = `act-${counter}`;
  const page = `page-${counter++}`;
  const parent = `sources/example.com/chats/${key}/activities/${act}/pages/${page}`;
  return { parent, messages: `${parent}/messages` };
}

const anonApp = () => firebase.initializeTestApp({ projectId: PROJECT, auth: null });
const adminDb = () => firebase.initializeAdminApp({ projectId: PROJECT }).firestore(); // bypasses rules

const learnerApp = () => firebase.initializeTestApp({
  projectId: PROJECT,
  auth: { user_id: "learner-1", user_type: "learner", platform_id: "https://portal.concord.org", platform_user_id: 1234, class_hash: "ctx-1" },
});
const learnerOwner = {
  platform_id: "https://portal.concord.org",
  platform_user_id: "1234",
  context_id: "ctx-1",
};

const wellFormedUserMsg = (owner) => ({
  ...owner,
  kind: "user",
  text: "why does the fire spread uphill?",
  createdAt: Date.now(),
  activityUrl: "https://authoring.concord.org/api/v1/activities/9.json",
  activityId: "9",
  pageId: "page-1",
  pageVisitId: "pv-0123",
  sequenceTitle: "Wildfire",
  activityTitle: "Fire Spread",
  activityIndex: 1,
  activityCount: 3,
});

// An activity URL exactly n characters long.
const urlOf = (n) => {
  const prefix = "https://authoring.concord.org/";
  return prefix + "x".repeat(n - prefix.length);
};

describe("chat rules: create whitelisting", () => {
  let anon, learner;
  beforeAll(() => { anon = anonApp(); learner = learnerApp(); });
  afterAll(async () => { await anon.delete(); await learner.delete(); });

  it("ALLOWS a well-formed anonymous kind:'user' message", async () => {
    const { messages } = chatPaths();
    await firebase.assertSucceeds(anon.firestore().collection(messages).add(wellFormedUserMsg({ run_key: RUN_KEY })));
  });

  it("ALLOWS a well-formed learner kind:'user' message", async () => {
    const { messages } = chatPaths();
    await firebase.assertSucceeds(learner.firestore().collection(messages).add(wellFormedUserMsg(learnerOwner)));
  });

  it("DENIES a learner message that also carries run_key (anonymousRead would make it world-readable)", async () => {
    const { messages } = chatPaths();
    await firebase.assertFails(learner.firestore().collection(messages).add(
      wellFormedUserMsg({ ...learnerOwner, run_key: RUN_KEY })));
  });

  it("DENIES a client parent create (anonymous and learner fields)", async () => {
    await firebase.assertFails(anon.firestore().doc(chatPaths().parent).set({ run_key: RUN_KEY }));
    await firebase.assertFails(learner.firestore().doc(chatPaths().parent).set(learnerOwner));
  });

  it("ALLOWS a well-formed anonymous kind:'log' message", async () => {
    const { messages } = chatPaths();
    await firebase.assertSucceeds(anon.firestore().collection(messages).add({
      run_key: RUN_KEY,
      kind: "log",
      createdAt: Date.now(),
      interactive_id: "int-1",
      interactive_url: "https://wildfire.concord.org/index.html",
      action: "change",
      value: 3,
      data: { target_name: "answer", target_value: "2", target_label: "Overall increase" },
    }));
  });

  it("DENIES a log message with an unexpected extra field", async () => {
    const { messages } = chatPaths();
    await firebase.assertFails(anon.firestore().collection(messages).add({
      run_key: RUN_KEY, kind: "log", createdAt: Date.now(), interactive_id: "int-1",
      interactive_url: "https://wildfire.concord.org/x", action: "change", status: "generating",
    }));
  });

  it("DENIES a client kind:'assistant' message (forged tutor reply)", async () => {
    const { messages } = chatPaths();
    await firebase.assertFails(anon.firestore().collection(messages).add({
      run_key: RUN_KEY, kind: "assistant", userText: "the answer is 42", createdAt: Date.now(),
    }));
  });

  it("DENIES a message with an unexpected extra field", async () => {
    const { messages } = chatPaths();
    await firebase.assertFails(anon.firestore().collection(messages).add({
      ...wellFormedUserMsg({ run_key: RUN_KEY }), status: "generating",
    }));
  });

  it("DENIES a message missing createdAt (would silently escape the drain's orderBy)", async () => {
    const { messages } = chatPaths();
    const msg = wellFormedUserMsg({ run_key: RUN_KEY });
    delete msg.createdAt;
    await firebase.assertFails(anon.firestore().collection(messages).add(msg));
  });

  it("DENIES a createdAt of a non-orderable type (string would wedge the drain's orderBy)", async () => {
    const { messages } = chatPaths();
    await firebase.assertFails(anon.firestore().collection(messages).add({
      ...wellFormedUserMsg({ run_key: RUN_KEY }), createdAt: "2026-01-01",
    }));
  });
});

describe("chat read path: owner fields required on function-written docs", () => {
  let anon;
  beforeAll(() => { anon = anonApp(); });
  afterAll(async () => { await anon.delete(); });

  it("client CAN read a function-created parent that carries owner fields", async () => {
    const { parent } = chatPaths();
    await adminDb().doc(parent).set({ run_key: RUN_KEY, status: "generating" }); // function-init w/ owner field
    await firebase.assertSucceeds(anon.firestore().doc(parent).get());
  });

  it("client CANNOT read a function-created parent that lacks owner fields", async () => {
    const { parent } = chatPaths();
    await adminDb().doc(parent).set({ status: "generating" }); // function forgot owner fields
    await firebase.assertFails(anon.firestore().doc(parent).get());
  });

  it("client CAN read a parent that does not exist yet (every fresh conversation)", async () => {
    const { parent } = chatPaths();
    // Nothing is written first: this is the state of a page the student has never chatted on. Denying it
    // killed the status listener (Firestore tears an onSnapshot down after its error callback) before the
    // conversation began, which is exactly what chatParentRead()'s `resource == null` branch fixes.
    const snap = await firebase.assertSucceeds(anon.firestore().doc(parent).get());
    expect(snap.exists).toBe(false);
  });

  it("the missing-doc allowance does NOT widen reads of an existing parent owned by someone else", async () => {
    const { parent } = chatPaths();
    await adminDb().doc(parent).set({ ...learnerOwner, status: "idle" }); // a learner's conversation
    await firebase.assertFails(anon.firestore().doc(parent).get());       // anon still cannot read it
  });

  it("function-written assistant reply is VISIBLE to the client's filtered subscription when it carries owner fields", async () => {
    const { messages } = chatPaths();
    await adminDb().collection(messages).add({ run_key: RUN_KEY, kind: "user", text: "q", createdAt: 1 });
    await adminDb().collection(messages).add({ run_key: RUN_KEY, kind: "assistant", userText: "a hint", createdAt: 2 });
    const snap = await firebase.assertSucceeds(
      anon.firestore().collection(messages).where("run_key", "==", RUN_KEY).get());
    expect(snap.size).toBe(2); // both user + assistant reach the client
  });

  it("function-written assistant reply WITHOUT owner fields is unreadable (breaks the receive path)", async () => {
    const { messages } = chatPaths();
    await adminDb().collection(messages).add({ run_key: RUN_KEY, kind: "user", text: "q", createdAt: 1 });
    await adminDb().collection(messages).add({ kind: "assistant", userText: "a hint", createdAt: 2 }); // no run_key
    // an UNFILTERED subscription (which would include the owner-less doc) is rejected wholesale
    await firebase.assertFails(anon.firestore().collection(messages).get());
    // and the client's owner-filtered subscription simply never sees the reply
    const snap = await firebase.assertSucceeds(
      anon.firestore().collection(messages).where("run_key", "==", RUN_KEY).get());
    expect(snap.size).toBe(1); // only the user doc — the assistant reply is invisible
  });
});

describe("chat rules: old path pageVisitId", () => {
  let anon;
  beforeAll(() => { anon = anonApp(); });
  afterAll(async () => { await anon.delete(); });

  const anonDoc = (kind, extra) => (kind === "user"
    ? { ...wellFormedUserMsg({ run_key: RUN_KEY }), ...extra }
    : { run_key: RUN_KEY, kind: "log", createdAt: Date.now(), action: "change", ...extra });
  const withoutPageVisitId = (kind) => {
    const doc = anonDoc(kind, {});
    delete doc.pageVisitId;
    return doc;
  };

  const allowed = [
    ["user", "64 characters", anonDoc("user", { pageVisitId: "x".repeat(64) })],
    ["log", "64 characters", anonDoc("log", { pageVisitId: "x".repeat(64) })],
    ["user", "none", withoutPageVisitId("user")],
    ["log", "none", withoutPageVisitId("log")],
  ];
  it.each(allowed)("ALLOWS an anonymous %s doc with a pageVisitId of %s", async (_kind, _label, doc) => {
    await firebase.assertSucceeds(anon.firestore().collection(chatPaths().messages).add(doc));
  });

  const denied = [
    ["user", "empty", ""], ["log", "empty", ""],
    ["user", "65 characters", "x".repeat(65)], ["log", "65 characters", "x".repeat(65)],
    ["user", "a number", 12], ["log", "a number", 12],
  ];
  it.each(denied)("DENIES an anonymous %s doc whose pageVisitId is %s", async (kind, _label, pageVisitId) => {
    await firebase.assertFails(anon.firestore().collection(chatPaths().messages).add(anonDoc(kind, { pageVisitId })));
  });

  const atLimit = [
    ["user", "text", { text: "x".repeat(4000) }, { text: "x".repeat(4001) }],
    ["user", "activityUrl", { activityUrl: urlOf(2048) }, { activityUrl: urlOf(2049) }],
    ["log", "activityUrl", { activityUrl: urlOf(2048) }, { activityUrl: urlOf(2049) }],
  ];
  it.each(atLimit)("ALLOWS an anonymous %s doc whose %s is at its limit, DENIES one over it", async (kind, _f, at, over) => {
    await firebase.assertSucceeds(anon.firestore().collection(chatPaths().messages).add(anonDoc(kind, at)));
    await firebase.assertFails(anon.firestore().collection(chatPaths().messages).add(anonDoc(kind, over)));
  });

  it("DENIES an anonymous receipt on the old path", async () => {
    await firebase.assertFails(anon.firestore().collection(chatPaths().messages).add({
      ...wellFormedUserMsg({ run_key: RUN_KEY }), kind: "receipt",
    }));
  });
});

const LEARNER_UID = "learner-uid-1";
const PLATFORM_ID = "https://portal.concord.org";
const learnerTokenApp = (over = {}) => firebase.initializeTestApp({
  projectId: PROJECT,
  auth: {
    uid: LEARNER_UID, user_type: "learner", platform_id: PLATFORM_ID, platform_user_id: 1234,
    class_hash: "ctx-1", offering_id: 77, ...over,
  },
});

const serverTime = () => firebase.firestore.FieldValue.serverTimestamp();

let learnerCounter = 0;
const offeringPath = (uid = LEARNER_UID, offering = "77") => `sources/example.com/chats/${uid}/offerings/${offering}`;
const learnerMessagePath = (uid, offering) => `${offeringPath(uid, offering)}/messages/m-${learnerCounter++}`;

const learnerFields = {
  platform_id: PLATFORM_ID, platform_user_id: "1234", context_id: "ctx-1", resource_link_id: "77",
};
const place = { activityId: 14384, pageId: 164319, pageVisitId: "pv-0123" };
const interactiveMap = (over = {}) => ({
  interactiveId: "interactive-6363",
  targets: [{ id: "wind-speed", label: "Wind speed", visible: true }, { id: "run-button", label: "Run", visible: true }],
  basis: { stateEpoch: "epoch-1", stateCursor: "12" }, contextJson: '{"windSpeed":12}', ...over,
});
const learnerDocs = {
  user: () => ({
    ...learnerFields, ...place, kind: "user", text: "why does the fire spread uphill?", createdAt: serverTime(),
    activityUrl: "https://authoring.concord.org/api/v1/activities/14384.json",
    sequenceTitle: "Wildfire", activityTitle: "Fire Spread", activityIndex: 1, activityCount: 3,
  }),
  log: () => ({
    ...learnerFields, ...place, kind: "log", createdAt: serverTime(),
    activityUrl: "https://authoring.concord.org/api/v1/activities/14384.json",
    interactive_id: "int-1", interactive_url: "https://wildfire.concord.org/index.html",
    action: "SimulationStarted", value: 3, data: { speed: 2 },
  }),
  recovery: () => ({
    ...learnerFields, ...place, kind: "recovery", createdAt: serverTime(), action: "retry", recoveryId: "rec-1",
  }),
  receipt: () => ({
    ...learnerFields, ...place, kind: "receipt", createdAt: serverTime(), sourceMessageId: "m-1",
    component: "message", stepId: "", status: "rendered",
  }),
  interactive: () => ({
    ...learnerFields, ...place, kind: "interactive", createdAt: serverTime(),
    activityUrl: "https://authoring.concord.org/api/v1/activities/14384.json",
    text: "what does this do?", replyTo: "interactive", targetId: "help-button", interactive: interactiveMap(),
  }),
  answer: () => ({
    ...learnerFields, ...place, kind: "answer", createdAt: serverTime(),
    activityUrl: "https://authoring.concord.org/api/v1/activities/14384.json",
    refId: "404-ManagedInteractive", answerText: "the fire spreads faster uphill", cleared: false,
  }),
};
const KINDS = ["user", "log", "recovery", "receipt", "interactive", "answer"];
const learnerDoc = (kind, extra = {}, drop = []) => {
  const doc = { ...learnerDocs[kind](), ...extra };
  drop.forEach((key) => { delete doc[key]; });
  return doc;
};

describe("chat rules: learner path creates", () => {
  let learner;
  beforeAll(() => { learner = learnerTokenApp(); });
  afterAll(async () => { await Promise.all(firebase.apps().map((app) => app.delete())); });

  const create = (app, doc, path = learnerMessagePath()) => app.firestore().doc(path).set(doc);

  it.each(KINDS)("ALLOWS an own %s doc", async (kind) => {
    await firebase.assertSucceeds(create(learner, learnerDoc(kind)));
  });

  it.each(["reserved", "rendered", "stale", "unavailable", "unknown", "dismissed"])("ALLOWS a receipt with status %s", async (status) => {
    await firebase.assertSucceeds(create(learner, learnerDoc("receipt", { status })));
  });

  it("ALLOWS a user doc from a second activity and page in the same offering", async () => {
    await firebase.assertSucceeds(create(learner, learnerDoc("user", {
      activityId: 14385, pageId: 164327, activityUrl: "https://authoring.concord.org/api/v1/activities/14385.json",
    })));
  });

  it.each([["1 character", "a"], ["64 characters", "x".repeat(64)]])(
    "ALLOWS a pageVisitId of %s on each kind", async (_label, pageVisitId) => {
      for (const kind of KINDS) {
        await firebase.assertSucceeds(create(learner, learnerDoc(kind, { pageVisitId })));
      }
    });

  const receiptDenials = [
    ["status hidden", { status: "hidden" }, []],
    ["an empty sourceMessageId", { sourceMessageId: "" }, []],
    ["an empty component", { component: "" }, []],
    ["a numeric stepId", { stepId: 3 }, []],
    ["a client mayPresent", { mayPresent: true }, []],
    ["a client relayedAt", { relayedAt: Date.now() }, []],
    ["a client relayingAt", { relayingAt: Date.now() }, []],
    ["a client relayFailedAt", { relayFailedAt: Date.now() }, []],
    ["no pageVisitId", {}, ["pageVisitId"]],
  ];
  it.each(receiptDenials)("DENIES a receipt with %s", async (_label, extra, drop) => {
    await firebase.assertFails(create(learner, learnerDoc("receipt", extra, drop)));
  });

  const pathDenials = [
    ["a foreign uid", () => learnerMessagePath("someone-else")],
    ["a foreign offering", () => learnerMessagePath(LEARNER_UID, "78")],
  ];
  it.each(pathDenials)("DENIES a user doc under %s", async (_label, path) => {
    await firebase.assertFails(create(learner, learnerDoc("user"), path()));
  });

  const identityDenials = [
    ["a classmate's platform_user_id", { platform_user_id: "9999" }],
    ["another class's context_id", { context_id: "ctx-2" }],
    ["another portal's platform_id", { platform_id: "https://other.portal" }],
  ];
  it.each(identityDenials)("DENIES a user doc carrying %s", async (_label, extra) => {
    await firebase.assertFails(create(learner, learnerDoc("user", extra)));
  });

  it.each([["a number", () => Date.now()], ["a client timestamp", () => firebase.firestore.Timestamp.now()]])(
    "DENIES a createdAt of %s", async (_label, createdAt) => {
      await firebase.assertFails(create(learner, learnerDoc("user", { createdAt: createdAt() })));
    });

  it("DENIES resource_link_id 78 and a missing resource_link_id", async () => {
    await firebase.assertFails(create(learner, learnerDoc("user", { resource_link_id: "78" })));
    await firebase.assertFails(create(learner, learnerDoc("user", {}, ["resource_link_id"])));
  });

  it("DENIES a doc under another offering whose resource_link_id matches that offering", async () => {
    const path = learnerMessagePath(LEARNER_UID, "78");
    await firebase.assertFails(create(learner, learnerDoc("user", { resource_link_id: "78" }), path));
  });

  it("DENIES a researcher token carrying offering_id", async () => {
    const researcher = learnerTokenApp({ user_type: "user", target_user_id: 1234 });
    await firebase.assertFails(create(researcher, learnerDoc("user")));
  });

  it("DENIES a run_key doc", async () => {
    await firebase.assertFails(create(learner, learnerDoc("user", { run_key: RUN_KEY })));
  });

  const perKindDenials = KINDS.flatMap((kind) => [
    [kind, "an extra field", { unexpected: true }, []],
    [kind, "no activityId", {}, ["activityId"]],
    [kind, "no pageId", {}, ["pageId"]],
    [kind, "no pageVisitId", {}, ["pageVisitId"]],
    [kind, "a numeric pageVisitId", { pageVisitId: 12 }, []],
    [kind, "an empty pageVisitId", { pageVisitId: "" }, []],
    [kind, "a 65-character pageVisitId", { pageVisitId: "x".repeat(65) }, []],
    [kind, "a string activityId", { activityId: "14384" }, []],
    [kind, "a fractional pageId", { pageId: 1.5 }, []],
    [kind, "a zero activityId", { activityId: 0 }, []],
    [kind, "a negative pageId", { pageId: -1 }, []],
  ]);
  it.each(perKindDenials)("DENIES a %s doc with %s", async (kind, _label, extra, drop) => {
    await firebase.assertFails(create(learner, learnerDoc(kind, extra, drop)));
  });

  const mapOf = (n) => Object.fromEntries(Array.from({ length: n }, (_, k) => [`k${k}`, k]));
  it.each([
    ["absent", {}, ["value", "data"]], ["numbers", { value: 2.5, data: 7 }, []],
    ["a boolean and null", { value: true, data: null }, []], ["a nested map", { data: { a: { b: [1, { c: "d" }] } } }, []],
  ])("ALLOWS a log whose value and data are %s", async (_label, extra, drop) => {
    await firebase.assertSucceeds(create(learner, learnerDoc("log", extra, drop)));
  });
  it.each([
    ["interactive_id", 7], ["interactive_url", { u: 1 }], ["action", ["a"]],
  ])("DENIES a log whose %s is not a string", async (key, bad) => {
    await firebase.assertFails(create(learner, learnerDoc("log", { [key]: bad })));
  });

  const learnerAtLimit = [
    ["user", "text", { text: "x".repeat(4000) }, { text: "x".repeat(4001) }],
    ["interactive", "text", { text: "x".repeat(4000) }, { text: "x".repeat(4001) }],
    ["user", "activityUrl", { activityUrl: urlOf(2048) }, { activityUrl: urlOf(2049) }],
    ["log", "activityUrl", { activityUrl: urlOf(2048) }, { activityUrl: urlOf(2049) }],
    ["recovery", "recoveryId", { recoveryId: "r".repeat(80) }, { recoveryId: "r".repeat(81) }],
    ["log", "interactive_id", { interactive_id: "i".repeat(256) }, { interactive_id: "i".repeat(257) }],
    ["log", "interactive_url", { interactive_url: urlOf(4096) }, { interactive_url: urlOf(4097) }],
    ["log", "action", { action: "a".repeat(256) }, { action: "a".repeat(257) }],
    ["log", "value", { value: "v".repeat(16384) }, { value: "v".repeat(16385) }],
    ["log", "data", { data: "d".repeat(16384) }, { data: "d".repeat(16385) }],
    ["log", "data map", { data: mapOf(100) }, { data: mapOf(101) }],
    ["log", "value list", { value: Array(100).fill(1) }, { value: Array(101).fill(1) }],
    ["receipt", "sourceMessageId", { sourceMessageId: "m".repeat(128) }, { sourceMessageId: "m".repeat(129) }],
    ["receipt", "component", { component: "c".repeat(128) }, { component: "c".repeat(129) }],
    ["receipt", "stepId", { stepId: "s".repeat(128) }, { stepId: "s".repeat(129) }],
  ];
  it.each(learnerAtLimit)("ALLOWS a %s doc whose %s is at its limit, DENIES one over it", async (kind, _f, at, over) => {
    await firebase.assertSucceeds(create(learner, learnerDoc(kind, at)));
    await firebase.assertFails(create(learner, learnerDoc(kind, over)));
  });

  const otherDenials = [
    ["a user doc without activityUrl", learnerDoc("user", {}, ["activityUrl"])],
    ["a user doc with empty text", learnerDoc("user", { text: "" })],
    ["a log doc without activityUrl", learnerDoc("log", {}, ["activityUrl"])],
    ["a recovery doc with a bad action", learnerDoc("recovery", { action: "restart" })],
    ["a recovery doc with an empty recoveryId", learnerDoc("recovery", { recoveryId: "" })],
    ["a recovery doc with a numeric recoveryId", learnerDoc("recovery", { recoveryId: 7 })],
    ["a recovery doc with a client processedAt", learnerDoc("recovery", { processedAt: Date.now() })],
    ["an assistant doc", { ...learnerFields, ...place, kind: "assistant", userText: "the answer", createdAt: serverTime() }],
    ["a delivery doc", { ...learnerFields, ...place, kind: "delivery", createdAt: serverTime() }],
  ];
  it.each(otherDenials)("DENIES %s", async (_label, doc) => {
    await firebase.assertFails(create(learner, doc));
  });

  it.each(["retry", "continue", "new_session"])("ALLOWS a recovery doc whose action is %s", async (action) => {
    await firebase.assertSucceeds(create(learner, learnerDoc("recovery", { action })));
  });

  it("DENIES a parent create", async () => {
    await firebase.assertFails(learner.firestore().doc(offeringPath()).set({ ...learnerFields }));
  });

  it("DENIES docs under activities paths below the offering", async () => {
    await firebase.assertFails(learner.firestore()
      .doc(`${offeringPath()}/activities/14384/messages/m-${learnerCounter++}`).set(learnerDoc("user")));
    await firebase.assertFails(learner.firestore()
      .doc(`${offeringPath()}/activities/14384/pages/164319/messages/m-${learnerCounter++}`).set(learnerDoc("user")));
  });

  it("DENIES an update of the learner's own message", async () => {
    const path = learnerMessagePath();
    await firebase.assertSucceeds(create(learner, learnerDoc("user"), path));
    await firebase.assertFails(learner.firestore().doc(path).update({ text: "edited" }));
  });

  // AP writes a reply's final receipt at a fixed id so that, of two tabs deciding the same reply,
  // only the first write lands.
  it("DENIES a second set of a receipt at the same id", async () => {
    const path = `${offeringPath()}/messages/reply-${learnerCounter++}-final`;
    await firebase.assertSucceeds(create(learner, learnerDoc("receipt", { status: "rendered" }), path));
    await firebase.assertFails(create(learner, learnerDoc("receipt", { status: "stale" }), path));
  });
});

describe("chat rules: learner path reads and backend-only docs", () => {
  let learner;
  beforeAll(() => { learner = learnerTokenApp(); });
  afterAll(async () => { await Promise.all(firebase.apps().map((app) => app.delete())); });

  it("ALLOWS reading a missing parent", async () => {
    const snap = await firebase.assertSucceeds(learner.firestore().doc(offeringPath(LEARNER_UID, "missing-1")).get());
    expect(snap.exists).toBe(false);
  });

  it("ALLOWS AP's owner query over an admin-written reply", async () => {
    const offering = `owner-query-${learnerCounter++}`;
    const messages = `${offeringPath(LEARNER_UID, offering)}/messages`;
    await adminDb().collection(messages).add({ ...learnerFields, kind: "assistant", userText: "a hint", createdAt: 2 });
    const snap = await firebase.assertSucceeds(learner.firestore().collection(messages)
      .where("platform_user_id", "==", "1234")
      .where("platform_id", "==", PLATFORM_ID)
      .orderBy("createdAt").get());
    expect(snap.size).toBe(1);
  });

  it("DENIES a classmate and an anonymous reader the parent and its messages", async () => {
    const offering = `foreign-read-${learnerCounter++}`;
    const parent = offeringPath(LEARNER_UID, offering);
    const reply = `${parent}/messages/a-1`;
    await adminDb().doc(parent).set({ ...learnerFields, status: "idle" });
    await adminDb().doc(reply).set({ ...learnerFields, kind: "assistant", userText: "a hint", createdAt: 2 });
    const classmate = learnerTokenApp({ uid: "classmate-uid", platform_user_id: 9999 });
    for (const app of [classmate, anonApp()]) {
      await firebase.assertFails(app.firestore().doc(parent).get());
      await firebase.assertFails(app.firestore().doc(reply).get());
    }
  });

  it("DENIES the owner reading or writing the session doc and the learner class doc", async () => {
    const session = `${offeringPath()}/server/session`;
    const classDoc = `sources/example.com/chats/${LEARNER_UID}/classes/ctx-1`;
    await adminDb().doc(session).set({ ...learnerFields, provider: "openai" });
    await adminDb().doc(classDoc).set({ owner: learnerFields, learnerId: "ap-1" });
    await firebase.assertFails(learner.firestore().doc(session).get());
    await firebase.assertFails(learner.firestore().doc(session).set({ provider: "x" }));
    await firebase.assertFails(learner.firestore().doc(classDoc).get());
    await firebase.assertFails(learner.firestore().doc(classDoc).set({ learnerId: "ap-2" }));
  });

  it("DENIES the owner reading or writing the class doc's Attention queue, saved batch, receipts and kept catalogs", async () => {
    const classDoc = `sources/example.com/chats/${LEARNER_UID}/classes/ctx-1`;
    for (const path of [`${classDoc}/attentionQueue/s1:l1`, `${classDoc}/attentionBatches/b1`,
      `${classDoc}/attentionReceipts/b1`, `${classDoc}/sessionCatalogs/s1`]) {
      await adminDb().doc(path).set({ sessionId: "s1" });
      await firebase.assertFails(learner.firestore().doc(path).get());
      await firebase.assertFails(learner.firestore().doc(path).set({ sessionId: "s2" }));
    }
  });

  it("DENIES reading and writing config/chatAssistants and a chatWakes doc", async () => {
    await adminDb().doc("config/chatAssistants").set({ entries: [] });
    await adminDb().doc("chatWakes/w1").set({ conversation: {} });
    await firebase.assertFails(learner.firestore().doc("config/chatAssistants").get());
    await firebase.assertFails(learner.firestore().doc("chatWakes/w1").get());
    await firebase.assertFails(learner.firestore().doc("config/chatAssistants").set({ entries: [] }));
    await firebase.assertFails(learner.firestore().doc("chatWakes/w2").set({ conversation: {} }));
  });

  it("DENIES reading and writing config/flStagingIdMap", async () => {
    await adminDb().doc("config/flStagingIdMap").set({ sequences: [], activities: [] });
    await firebase.assertFails(learner.firestore().doc("config/flStagingIdMap").get());
    await firebase.assertFails(learner.firestore().doc("config/flStagingIdMap").set({ sequences: [], activities: [] }));
  });
});

describe("chat rules: interactive turns, event observations and answer docs", () => {
  let learner;
  beforeAll(() => { learner = learnerTokenApp(); });
  afterAll(async () => { await Promise.all(firebase.apps().map((app) => app.delete())); });

  const create = (app, doc, path = learnerMessagePath()) => app.firestore().doc(path).set(doc);
  const observation = (over = {}) => ({
    current: true, completedRun: true, runActive: false, learnerRequestActive: false,
    typing: false, guidanceActive: false, ...over,
  });
  const completeness = (over = {}) => ({ collectionActive: true, unknownPeriods: false, dropped: 0, ...over });
  const interactiveDoc = (over = {}, drop = []) => learnerDoc("interactive", over, drop);
  const answerDoc = (over = {}, drop = []) => learnerDoc("answer", over, drop);
  const target = { id: "t", label: "t", visible: true };
  const without = (obj, key) => { const copy = { ...obj }; delete copy[key]; return copy; };

  const allowed = [
    ["an interactive doc with text", interactiveDoc()],
    ["an interactive doc without text", interactiveDoc({}, ["text"])],
    ["an interactive doc with empty text", interactiveDoc({ text: "" })],
    ["an interactive doc replying in the chat", interactiveDoc({ replyTo: "chat" })],
    ["an interactive doc with the orientation fields", interactiveDoc({
      sequenceTitle: "Wildfire", activityTitle: "Fire Spread", activityIndex: 1, activityCount: 3,
    })],
    ["a map without contextJson", interactiveDoc({ interactive: without(interactiveMap(), "contextJson") })],
    ["a 16,384-character contextJson", interactiveDoc({ interactive: interactiveMap({ contextJson: "x".repeat(16384) }) })],
    ["a 16,384-character actionsJson", interactiveDoc({ interactive: interactiveMap({ actionsJson: "x".repeat(16384) }) })],
    ["64 targets", interactiveDoc({ interactive: interactiveMap({ targets: Array(64).fill(target) }) })],
    ["a user doc with an interactive map", learnerDoc("user", { interactive: interactiveMap() })],
    ["a log doc with an observation, runId and completeness", learnerDoc("log", {
      observation: observation(), runId: "run-1", completeness: completeness(),
    })],
    ["a log doc with dropped 3", learnerDoc("log", {
      observation: observation(), runId: "run-1", completeness: completeness({ dropped: 3 }),
    })],
    ["a log doc with an observation and no runId", learnerDoc("log", {
      observation: observation({ runActive: false }), completeness: completeness(),
    })],
    ["a log doc with only an observation", learnerDoc("log", { observation: observation() })],
    ["a log doc with only a runId", learnerDoc("log", { runId: "run-1" })],
    ["a log doc with only a completeness", learnerDoc("log", { completeness: completeness() })],
    ["a 128-character stateEpoch and a 20-character stateCursor", interactiveDoc({ interactive: interactiveMap({
      basis: { stateEpoch: "e".repeat(128), stateCursor: "1".repeat(20) } }) })],
    ["a log doc with an interactive map", learnerDoc("log", { interactive: interactiveMap() })],
    ["an answer doc with text", answerDoc()],
    ["a cleared answer doc", answerDoc({ cleared: true }, ["answerText"])],
    ["a 16,384-character answerText", answerDoc({ answerText: "a".repeat(16384) })],
  ];
  it.each(allowed)("ALLOWS %s", async (_label, doc) => {
    await firebase.assertSucceeds(create(learner, doc));
  });

  const denied = [
    ["an interactive doc without interactive", interactiveDoc({}, ["interactive"])],
    ["an interactive doc without replyTo", interactiveDoc({}, ["replyTo"])],
    ["an interactive doc without activityUrl", interactiveDoc({}, ["activityUrl"])],
    ["an interactive doc with a bad replyTo", interactiveDoc({ replyTo: "panel" })],
    ["an interactive doc without targetId", interactiveDoc({}, ["targetId"])],
    ["an interactive doc with an empty targetId", interactiveDoc({ targetId: "" })],
    ["an interactive doc with a 129-character targetId", interactiveDoc({ targetId: "t".repeat(129) })],
    ["an interactive doc with a numeric text", interactiveDoc({ text: 7 })],
    ["a map with an extra key", interactiveDoc({ interactive: interactiveMap({ interactiveUrl: "https://x" }) })],
    ["a map without interactiveId", interactiveDoc({ interactive: without(interactiveMap(), "interactiveId") })],
    ["an empty interactiveId", interactiveDoc({ interactive: interactiveMap({ interactiveId: "" }) })],
    ["a 129-character interactiveId", interactiveDoc({ interactive: interactiveMap({ interactiveId: "i".repeat(129) }) })],
    ["a string targets", interactiveDoc({ interactive: interactiveMap({ targets: "wind-speed" }) })],
    ["65 targets", interactiveDoc({ interactive: interactiveMap({ targets: Array(65).fill(target) }) })],
    ["a basis with an extra key", interactiveDoc({ interactive: interactiveMap({
      basis: { stateEpoch: "e", stateCursor: "1", extra: 1 } }) })],
    ["a basis with a missing key", interactiveDoc({ interactive: interactiveMap({ basis: { stateEpoch: "e" } }) })],
    ["a 21-character stateCursor", interactiveDoc({ interactive: interactiveMap({
      basis: { stateEpoch: "e", stateCursor: "1".repeat(21) } }) })],
    ["an empty stateEpoch", interactiveDoc({ interactive: interactiveMap({ basis: { stateEpoch: "", stateCursor: "1" } }) })],
    ["a 129-character stateEpoch", interactiveDoc({ interactive: interactiveMap({
      basis: { stateEpoch: "e".repeat(129), stateCursor: "1" } }) })],
    ["a numeric stateEpoch", interactiveDoc({ interactive: interactiveMap({ basis: { stateEpoch: 1, stateCursor: "1" } }) })],
    ["an empty stateCursor", interactiveDoc({ interactive: interactiveMap({ basis: { stateEpoch: "e", stateCursor: "" } }) })],
    ["a map contextJson", interactiveDoc({ interactive: interactiveMap({ contextJson: { a: 1 } }) })],
    ["a 16,385-character contextJson", interactiveDoc({ interactive: interactiveMap({ contextJson: "x".repeat(16385) }) })],
    ["a map actionsJson", interactiveDoc({ interactive: interactiveMap({ actionsJson: { a: 1 } }) })],
    ["a 16,385-character actionsJson", interactiveDoc({ interactive: interactiveMap({ actionsJson: "x".repeat(16385) }) })],
    ["a user doc with a malformed interactive map", learnerDoc("user", { interactive: interactiveMap({ interactiveUrl: "https://x" }) })],
    ["a log doc with a malformed interactive map", learnerDoc("log", { interactive: interactiveMap({ interactiveUrl: "https://x" }) })],
    ["a targetId on a user doc", learnerDoc("user", { targetId: "help-button" })],
    ["an observation with a string flag", learnerDoc("log", { observation: observation({ typing: "false" }) })],
    ["an observation with a missing flag", learnerDoc("log", { observation: without(observation(), "typing") })],
    ["an observation with runId inside it", learnerDoc("log", { observation: observation({ runId: "run-1" }) })],
    ["an empty runId", learnerDoc("log", { runId: "" })],
    ["a completeness with a missing key", learnerDoc("log", { completeness: without(completeness(), "dropped") })],
    ["a completeness with an extra key", learnerDoc("log", { completeness: completeness({ coalesced: 1 }) })],
    ["a completeness with a string flag", learnerDoc("log", { completeness: completeness({ unknownPeriods: "no" }) })],
    ["a completeness with dropped -1", learnerDoc("log", { completeness: completeness({ dropped: -1 }) })],
    ["a completeness with dropped 1.5", learnerDoc("log", { completeness: completeness({ dropped: 1.5 }) })],
    ["an answer doc without refId", answerDoc({}, ["refId"])],
    ["an answer doc with an empty refId", answerDoc({ refId: "" })],
    ["an answer doc with a 129-character refId", answerDoc({ refId: "r".repeat(129) })],
    ["a 16,385-character answerText", answerDoc({ answerText: "a".repeat(16385) })],
    ["a numeric answerText", answerDoc({ answerText: 7 })],
    ["a string cleared", answerDoc({ cleared: "true" })],
    ["a cleared answer doc with answerText", answerDoc({ cleared: true })],
    ["an uncleared answer doc without answerText", answerDoc({}, ["answerText"])],
    ["an answer doc with answer_text", answerDoc({ answer_text: "x" })],
    ["an answer doc without activityUrl", answerDoc({}, ["activityUrl"])],
  ];
  it.each(denied)("DENIES %s", async (_label, doc) => {
    await firebase.assertFails(create(learner, doc));
  });

  it.each(["interactive", "answer"])("DENIES an anonymous %s doc on the old path", async (kind) => {
    await firebase.assertFails(anonApp().firestore().collection(chatPaths().messages).add({
      ...wellFormedUserMsg({ run_key: RUN_KEY }), kind,
    }));
  });
});
