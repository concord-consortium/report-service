import { learnerConversation, legacyConversation } from "./conversation";
import { clearActivityCache } from "./fetch-activity";
import { createOpenAIProvider, MAX_PROMPT_TITLE_CHARS } from "./openai-provider";
import { PermanentUnitError } from "./permanent-error";
import { ChatTurn } from "./provider";
import { stubActivityFetch } from "./test-helpers";

const makeFakeOpenAI = () => {
  const calls = { conversations: 0, items: [] as string[], prompts: [] as string[], responses: [] as any[] };
  return {
    calls,
    conversations: {
      create: async () => {
        calls.conversations++;
        return { id: `conv_${calls.conversations}` };
      },
      items: {
        create: async (conversationId: string, params: any) => {
          calls.items.push(conversationId);
          calls.prompts.push(params.items[0].content);
        },
      },
    },
    responses: {
      create: async (params: any) => {
        calls.responses.push(params);
        return { output_text: JSON.stringify({ userText: "a hint" }) };
      },
    },
  };
};

const snap = (id: string, data: any) => ({ id, data: () => data, get: (k: string) => data[k] } as any);

const learner = learnerConversation({ source: "s", uid: "u1", offeringId: "77" });
const anonymous = legacyConversation({ source: "s", key: "k", activityId: "9", pageId: "p-1" }, { run_key: "rk" });

const userDoc = (activityId: number, pageId: number, text = "why?") => snap(`m-${activityId}-${pageId}`, {
  kind: "user", text, activityId, pageId,
  activityUrl: `https://authoring.concord.org/api/v1/activities/${activityId}.json`,
});

const turnFor = (over: Partial<ChatTurn>): ChatTurn => ({
  conversation: learner,
  unit: { kind: "user", docs: [userDoc(1, 1000)] },
  activityId: "1",
  pageKey: "1000",
  assistant: null,
  owner: {},
  parent: {},
  session: {},
  state: {},
  learner: null,
  event: null,
  drainStartedAt: 0,
  markPending: async () => undefined,
  ...over,
});

describe("createOpenAIProvider", () => {
  let restore: ReturnType<typeof stubActivityFetch>;
  beforeEach(() => {
    restore = stubActivityFetch({ 1: [1000, 1001], 2: [1000, 2001] });
  });
  afterEach(() => {
    restore();
    clearActivityCache();
  });

  const provider = (openai: any) => createOpenAIProvider({ openai, model: "m", genericText: "generic" });

  it("creates a conversation, installs the prompt and replies on a learner page's first turn", async () => {
    const openai = makeFakeOpenAI();
    const result = await provider(openai).processTurn(turnFor({}));
    expect(openai.calls.conversations).toBe(1);
    expect(openai.calls.items).toEqual(["conv_1"]);
    expect(result.reply).toEqual({ userText: "a hint" });
    expect(result.state).toEqual({ pages: { "1/1000": { conversationId: "conv_1", promptInstalled: true } } });
  });

  it("keeps a conversation per page, per activity, even when page ids repeat across activities", async () => {
    const openai = makeFakeOpenAI();
    const p = provider(openai);
    const first = await p.processTurn(turnFor({}));
    const second = await p.processTurn(turnFor({
      unit: { kind: "user", docs: [userDoc(1, 1001)] }, pageKey: "1001", state: first.state,
    }));
    const third = await p.processTurn(turnFor({
      unit: { kind: "user", docs: [userDoc(2, 1000)] }, activityId: "2", pageKey: "1000", state: second.state,
    }));
    expect(openai.calls.conversations).toBe(3);
    expect(restore.urls).toEqual([
      "https://authoring.concord.org/api/v1/activities/1.json",
      "https://authoring.concord.org/api/v1/activities/2.json",
    ]);
    expect(third.state.pages).toEqual({
      "1/1000": { conversationId: "conv_1", promptInstalled: true },
      "1/1001": { conversationId: "conv_2", promptInstalled: true },
      "2/1000": { conversationId: "conv_3", promptInstalled: true },
    });
  });

  it("cuts each client-sent title to the cap in the installed prompt", async () => {
    const openai = makeFakeOpenAI();
    const longTitle = (c: string) => c.repeat(MAX_PROMPT_TITLE_CHARS) + "TAIL";
    const doc = snap("m-titles", {
      ...userDoc(1, 1000).data(),
      sequenceTitle: longTitle("s"), activityTitle: longTitle("a"), activityIndex: 0, activityCount: 2,
    });
    await provider(openai).processTurn(turnFor({ unit: { kind: "user", docs: [doc] } }));
    expect(openai.calls.prompts).toHaveLength(1);
    const prompt = openai.calls.prompts[0];
    expect(prompt).toContain(`Sequence: "${"s".repeat(MAX_PROMPT_TITLE_CHARS)}"`);
    expect(prompt).toContain(`Activity 1 of 2: "${"a".repeat(MAX_PROMPT_TITLE_CHARS)}"`);
    expect(prompt).not.toContain("TAIL");
  });

  it("leaves the activity line out of the installed prompt when the client's position is not an integer", async () => {
    const openai = makeFakeOpenAI();
    const doc = snap("m-position", {
      ...userDoc(1, 1000).data(), activityIndex: "INJECTED", activityCount: 2,
    });
    await provider(openai).processTurn(turnFor({ unit: { kind: "user", docs: [doc] } }));
    expect(openai.calls.prompts).toHaveLength(1);
    expect(openai.calls.prompts[0]).not.toContain("INJECTED");
    expect(openai.calls.prompts[0]).not.toMatch(/Activity .* of 2/);
  });

  it("makes no create or install call on a page with saved state", async () => {
    const openai = makeFakeOpenAI();
    const state = { pages: { "1/1000": { conversationId: "conv_saved", promptInstalled: true } } };
    const result = await provider(openai).processTurn(turnFor({ state }));
    expect(openai.calls.conversations).toBe(0);
    expect(openai.calls.items).toEqual([]);
    expect(openai.calls.responses[0].conversation).toBe("conv_saved");
    expect(result.state).toEqual(state);
  });

  it("uses the parent's conversation on an anonymous page with no saved state", async () => {
    const openai = makeFakeOpenAI();
    const result = await provider(openai).processTurn(turnFor({
      conversation: anonymous, activityId: "9", pageKey: "p-1",
      parent: { conversationId: "conv_parent", promptInstalled: true },
    }));
    expect(openai.calls.conversations).toBe(0);
    expect(openai.calls.items).toEqual([]);
    expect(result.state).toEqual({ pages: { "9/p-1": { conversationId: "conv_parent", promptInstalled: true } } });
  });

  it("ignores a parent conversationId on a learner conversation", async () => {
    const openai = makeFakeOpenAI();
    await provider(openai).processTurn(turnFor({ parent: { conversationId: "conv_parent", promptInstalled: true } }));
    expect(openai.calls.conversations).toBe(1);
    expect(openai.calls.responses[0].conversation).toBe("conv_1");
  });

  it("returns no reply for a log unit, with state", async () => {
    const openai = makeFakeOpenAI();
    const log = snap("l1", { kind: "log", action: "SimulationStarted", activityId: 1, pageId: 1000 });
    const result = await provider(openai).processTurn(turnFor({ unit: { kind: "log", docs: [log] } }));
    expect(result.reply).toBeNull();
    expect(result.state.pages).toEqual({ "1/1000": { conversationId: "conv_1", promptInstalled: true } });
    expect(openai.calls.responses[0].input[0].role).toBe("developer");
    expect(restore.urls).toEqual(["https://authoring.concord.org/api/v1/activities/1.json"]);
  });

  it("fetches a log-first page from the log's own activityUrl host", async () => {
    const log = snap("l1", {
      kind: "log", action: "SimulationStarted", activityId: 1, pageId: 1000,
      activityUrl: "https://authoring.lara.staging.concord.org/api/v1/activities/1.json",
    });
    await provider(makeFakeOpenAI()).processTurn(turnFor({ unit: { kind: "log", docs: [log] } }));
    expect(restore.urls).toEqual(["https://authoring.lara.staging.concord.org/api/v1/activities/1.json"]);
  });

  it("checks a per-page log with an activityUrl and no activityId against its path", async () => {
    const log = snap("l1", {
      kind: "log", action: "SimulationStarted",
      activityUrl: "https://authoring.lara.staging.concord.org/api/v1/activities/9.json",
    });
    await provider(makeFakeOpenAI()).processTurn(turnFor({
      conversation: anonymous, unit: { kind: "log", docs: [log] }, activityId: "9", pageKey: "1000",
    }));
    expect(restore.urls).toEqual(["https://authoring.lara.staging.concord.org/api/v1/activities/9.json"]);
  });

  const interactiveDoc = (text?: string) => snap("i1", {
    kind: "interactive", replyTo: "interactive", activityId: 1, pageId: 1000, targetId: "help-button",
    interactive: { interactiveId: "hazbot", targets: [], basis: { stateEpoch: "e", stateCursor: "1" } },
    activityTitle: "Wildfire Explorer", activityIndex: 0, activityCount: 5,
    activityUrl: "https://authoring.concord.org/api/v1/activities/1.json",
    ...(text === undefined ? {} : { text }),
  });

  it.each([["no text", undefined], ["an empty text", ""], ["whitespace", "   "]])(
    "answers an interactive doc with %s TEXT_REQUIRED, calling nothing", async (_label, text) => {
      const openai = makeFakeOpenAI();
      const result = await provider(openai).processTurn(turnFor({
        unit: { kind: "interactive", docs: [interactiveDoc(text)] }, state: { kept: true },
      }));
      expect(result).toEqual({ reply: { userText: null, errorCode: "TEXT_REQUIRED" }, state: { kept: true } });
      expect(openai.calls.conversations).toBe(0);
      expect(openai.calls.items).toEqual([]);
      expect(openai.calls.responses).toEqual([]);
      expect(restore.urls).toEqual([]);
    });

  it("answers an interactive doc's trimmed text as a user turn, with its orientation hints", async () => {
    const openai = makeFakeOpenAI();
    const result = await provider(openai).processTurn(turnFor({
      unit: { kind: "interactive", docs: [interactiveDoc("  why?  ")] },
    }));
    expect(result.reply).toEqual({ userText: "a hint" });
    expect(openai.calls.responses).toHaveLength(1);
    expect(openai.calls.responses[0].input).toEqual([{ role: "user", content: "why?" }]);
    expect(openai.calls.prompts[0]).toContain("Wildfire Explorer");
  });

  it("fetches a log's own production host when the default host is staging", async () => {
    const log = snap("l1", {
      kind: "log", action: "SimulationStarted", activityId: 1, pageId: 1000,
      activityUrl: "https://authoring.concord.org/activities/1",
    });
    const staging = createOpenAIProvider({
      openai: makeFakeOpenAI() as any, model: "m", genericText: "generic",
      defaultAuthoringHost: "authoring.lara.staging.concord.org",
    });
    await staging.processTurn(turnFor({ unit: { kind: "log", docs: [log] } }));
    expect(restore.urls).toEqual(["https://authoring.concord.org/api/v1/activities/1.json"]);
  });

  it("lets an OpenAI rejection propagate with its message", async () => {
    const openai = makeFakeOpenAI();
    openai.responses.create = async () => { throw new Error("503 upstream unavailable"); };
    await expect(provider(openai).processTurn(turnFor({}))).rejects.toThrow("503 upstream unavailable");
  });

  it("throws PAGE_NOT_FOUND for a page the activity does not show", async () => {
    const err = await provider(makeFakeOpenAI()).processTurn(turnFor({
      unit: { kind: "user", docs: [userDoc(1, 4242)] }, pageKey: "4242",
    })).catch(e => e);
    expect(err).toBeInstanceOf(PermanentUnitError);
    expect(err.code).toBe("PAGE_NOT_FOUND");
  });

  it("recovers nothing", async () => {
    await expect(provider(makeFakeOpenAI()).recover({} as any)).resolves.toStrictEqual({ disposition: "stale_or_invalid" });
  });
});
