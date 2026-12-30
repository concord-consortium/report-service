// The emulator tests' shared setup: a learner of one class against a stub ForeverLearning, with the
// committed activity JSON served for authoring URLs and the drain's handlers called directly, since the
// emulator runs no triggers.
import * as fs from "fs";
import * as admin from "firebase-admin";
import * as path from "path";

import { AssistantConfigDoc, indexAssistants } from "../assistants";
import { learnerConversation } from "../conversation";
import { HandlerDeps } from "../handle-create";
import { ChatTurn, TutorProvider, createProviderRegistry, noDeliveryRecovery } from "../provider";
import { createFlClient } from "./client";
import { LeaseBudget } from "./lease";
import { createForeverLearningProvider } from "./provider";
import { classFlStateOf, recordKeyOf } from "./session";
import { createReceiptRelay } from "./receipts";
import { StagingIdMap, createStagingMapLoader, firestoreStagingMapReader } from "./staging-map";
import { FlStub } from "./stub";

export const FIXTURES = path.join(__dirname, "__fixtures__");
const realFetch: typeof fetch = globalThis.fetch.bind(globalThis);
export const SEQUENCE_URL = "https://authoring.concord.org/sequences/855";
export const ts = (ms: number) => admin.firestore.Timestamp.fromMillis(ms);
export const BASE = 1_700_000_000_000;

export const entry = (id: string, provider: string, over: Record<string, unknown> = {}) => ({
  id, enabled: true, provider, intro: null, view: "page" as const, studentCanChooseView: false,
  forwardLogsWhileClosed: true, ...over,
});
export const assistants = (flOver: Record<string, unknown> = {}): AssistantConfigDoc => ({
  assistants: [entry("wildfire-855", "foreverlearning", flOver), entry("plain", "openai")],
  resources: [
    { key: "authoring.concord.org/activities/14384", assistantId: "wildfire-855" },
    { key: "authoring.concord.org/activities/14385", assistantId: "wildfire-855" },
    { key: "authoring.concord.org/activities/999", assistantId: "plain" },
  ],
});

// Serves the committed activity JSON for authoring URLs, and `extra`'s bodies for its URLs, and passes
// everything else to the network.
export const serveActivities = (extra: Record<string, string> = {}) => {
  const g = globalThis as any;
  const previous = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    if (Object.prototype.hasOwnProperty.call(extra, url)) {
      return new Response(extra[url], { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const id = /^https:\/\/authoring\.concord\.org\/api\/v1\/activities\/(\d+)\.json$/.exec(url)?.[1];
    if (id) {
      const file = path.join(FIXTURES, `activity-${id}.json`);
      return fs.existsSync(file)
        ? new Response(fs.readFileSync(file, "utf8"), { status: 200, headers: { "Content-Type": "application/json" } })
        : new Response("", { status: 404 });
    }
    return realFetch(url, init);
  };
  return () => {
    g.fetch = previous;
  };
};

// A recorded reply stream with its display part's text replaced by `change` of it.
export const displayEditedSse = (rel: string, change: (text: string) => string): string =>
  fs.readFileSync(path.join(FIXTURES, rel), "utf8").split("\n\n").map(block => {
    if (!block.startsWith("data: {\"type\":\"content\"")) {
      return block;
    }
    const event = JSON.parse(block.slice("data: ".length));
    if (event.part !== "display") {
      return block;
    }
    return `data: ${JSON.stringify({ ...event, text: change(event.text) })}`;
  }).join("\n\n");

// A recorded reply stream with its display packet changed by `change`.
export const editedSse = (rel: string, change: (packet: any) => void): string =>
  displayEditedSse(rel, text => {
    const packet = JSON.parse(text);
    change(packet);
    return JSON.stringify(packet);
  });

// The Wildfire model on activity 14384's page 164319, as an interactive doc's map names it.
export const WILDFIRE_INTERACTIVE = "106719-MwInteractive";
export const WILDFIRE_URL = "https://wildfire.concord.org/branch/master/index.html?preset=plainsTwoZone";

export const wildfireMap = () => ({
  interactiveId: WILDFIRE_INTERACTIVE, basis: { stateEpoch: "epoch-1", stateCursor: "4" },
  targets: [{ id: "terrain-wind", label: "Wind", visible: true }, { id: "terrain-button", label: "Terrain", visible: true }],
  contextJson: JSON.stringify({ windSpeed: 12, aiFeedbackItems: ["Try a higher wind"] }),
});

const COMPLETED = {
  current: true, completedRun: true, runActive: false, learnerRequestActive: false, typing: false, guidanceActive: false,
};

export const fakeOpenAI = () => {
  const turns: ChatTurn[] = [];
  const provider: TutorProvider = {
    recover: noDeliveryRecovery,
    processTurn: async turn => {
      turns.push(turn);
      return { reply: turn.unit.kind === "user" ? { userText: "openai" } : null, state: {} };
    },
  };
  return { provider, turns };
};

export interface DepsOptions {
  chatTimeoutMs?: number;
  requestTimeoutMs?: number;
  config?: AssistantConfigDoc;
  openai?: TutorProvider;
  newBudget?: () => LeaseBudget;
  deadRelayWindowMs?: number;
  memoryKeySet?: boolean;
  now?: () => number;
  loadStagingMap?: () => Promise<StagingIdMap | undefined>;
}

// `db` and `stub` are read on every call: the app starts in beforeAll and each test starts its own stub.
export function flHarness(db: () => admin.firestore.Firestore, stub: () => FlStub, uidPrefix: string) {
  let n = 0;

  const clientFor = (opts: { chatTimeoutMs?: number; requestTimeoutMs?: number } = {}) => createFlClient({
    baseUrl: stub().url, assignmentId: "asg_test", apiKey: "key_test", fetchImpl: realFetch,
    chatTimeoutMs: opts.chatTimeoutMs, requestTimeoutMs: opts.requestTimeoutMs,
    memory: { apiKey: "mem_test", assignmentId: "asg_memory_test" },
  });

  const depsFor = (opts: DepsOptions = {}) => {
    const client = clientFor(opts);
    const loadAssistants = async () => indexAssistants(opts.config ?? assistants());
    const loadStagingMap = opts.loadStagingMap ?? createStagingMapLoader(firestoreStagingMapReader(db()));
    const newProvider = () => createForeverLearningProvider({
      client, db: db(), newBudget: opts.newBudget, memoryKeySet: opts.memoryKeySet, loadAssistants, now: opts.now,
      loadStagingMap,
    });
    // As in production, each invocation builds its own provider, so nothing held in memory outlives it;
    // `provider` is one more, for a test that calls the provider's hooks itself.
    const provider = newProvider();
    const deps: HandlerDeps = {
      providers: () => createProviderRegistry({
        foreverlearning: newProvider,
        openai: () => opts.openai ?? fakeOpenAI().provider,
      }),
      loadAssistants,
      relayReceipt: createReceiptRelay(client, db(), { retryDelayMs: 10, deadRelayWindowMs: opts.deadRelayWindowMs }),
    };
    return { deps, provider };
  };

  // One student, so every offering below shares the student's class doc. Its docs are dated a
  // millisecond apart, or from `clock` when it is given.
  const student = ({ clock }: { clock?: () => number } = {}) => {
    const uid = `${uidPrefix}-${n++}`;
    const classRef = db().doc(`sources/s/chats/${uid}/classes/class-a`);
    let at = BASE;
    const offering = (offeringId: string) => {
      const conversation = learnerConversation({ source: "s", uid, offeringId });
      const parentRef = db().doc(conversation.parentPath);
      const messagesCol = parentRef.collection("messages");
      const owner = {
        platform_id: "https://portal.concord.org", platform_user_id: "1234", context_id: "class-a",
        resource_link_id: offeringId,
      };
      const docFor = (kind: "user" | "log", activityId: number, pageId: number, text = "Why does wind matter?") => {
        at = clock ? Math.max(clock(), at + 1) : at + 1;
        return {
          ...owner, kind, createdAt: ts(at), activityId, pageId, pageVisitId: `pv-${pageId}`, activityUrl: SEQUENCE_URL,
          ...(kind === "user" ? { text } : { action: "SimulationStarted" }),
        };
      };
      const send = async (id: string, activityId = 14384, pageId = 164319, kind: "user" | "log" = "user") => {
        await messagesCol.doc(id).set(docFor(kind, activityId, pageId));
        return messagesCol.doc(id).get();
      };
      // An interactive doc on page 164319 from the Wildfire model, declaring two of the catalog's targets.
      const sendInteractive = async (id: string, fields: Record<string, unknown> = {}) => {
        await messagesCol.doc(id).set({
          ...docFor("user", 14384, 164319, "Where is the wind control?"), kind: "interactive", replyTo: "interactive",
          targetId: "terrain-wind", interactive: wildfireMap(), ...fields,
        });
        return messagesCol.doc(id).get();
      };
      // A log on page 164319 whose fields are `fields`, a field set to undefined left out.
      const sendLog = async (id: string, fields: Record<string, unknown> = {}) => {
        const data: Record<string, unknown> = { ...docFor("log", 14384, 164319), ...fields };
        await messagesCol.doc(id).set(Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)));
        return messagesCol.doc(id).get();
      };
      // The Wildfire model's log completing run-1: an event turn where its entry takes them.
      const sendEventLog = (id: string, fields: Record<string, unknown> = {}) => sendLog(id, {
        action: "SimulationEnded", interactive_id: WILDFIRE_INTERACTIVE, runId: "run-1", observation: COMPLETED,
        completeness: { collectionActive: true, unknownPeriods: false, dropped: 0 }, interactive: wildfireMap(), ...fields,
      });
      return { conversation, parentRef, messagesCol, owner, docFor, send, sendInteractive, sendLog, sendEventLog };
    };
    return { uid, classRef, offering };
  };

  const recordOf = async (classRef: admin.firestore.DocumentReference, o: { owner: Record<string, any> },
                          activityId = 14384) =>
    classFlStateOf(await classRef.get()).activities?.[recordKeyOf(o.owner, activityId)];

  const chats = () => stub().requests.filter(r => r.route === "chat");
  const bodyOf = (r: { body: string }) => JSON.parse(r.body);
  const replies = async (messagesCol: admin.firestore.CollectionReference) =>
    (await messagesCol.where("kind", "==", "assistant").orderBy("createdAt").get()).docs;

  return { depsFor, student, chats, bodyOf, replies, recordOf };
}
