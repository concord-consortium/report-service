import { ACCEPTS_NONE, Accepts, ApCatalogPage, catalogPlace } from "./fl/catalog";
import { NO_OBSERVATION, betweenTurnActivity, newBuffer } from "./fl/activity-buffer";
import { buildContext } from "./fl/packet";
import { catalogFixture, exampleDeclarations, loadActivity, pageOf, settingChangesExample } from "./fl/test-activity";
import { validateContext } from "./fl/validate";
import contextSchema from "./fl/schemas/ap.context.v1.schema.json";
import {
  FEEDBACK_ITEMS_KEY, MAX_FEEDBACK_ITEMS, MAX_FEEDBACK_TEXT, MAX_SNAPSHOT_STRING, MAX_SNAPSHOT_VALUES,
} from "./interactive-context";
import {
  DISPLAY_ONLY_PARAMS, advertisedBy, completenessFlags, embedUrl, interactiveParts, opportunityObservedEvent,
  turnTrigger, withoutLastDeclaration,
} from "./interactive-packet";
import { EventObservation, EventTrigger } from "./provider";
import { Page } from "./types";

const activity = loadActivity(14384);
const page = pageOf(activity, 164319);
const catalogPage = catalogPlace(catalogFixture(), "14384", "164319").page;
const WILDFIRE = "106719-MwInteractive";
const MODEL_URL = (catalogFixture().registry.activities.find(a => a.activity_id === "14384") as any)
  .pages.find((p: any) => p.page_id === "164319").model_urls[0];
const VERSION = catalogFixture().registry.registry_version;

const interactiveSchema = (contextSchema.properties.interactive_context.anyOf[0] as any).properties;
const feedbackSchema = contextSchema.properties.feedback_context as any;

const basis = { stateEpoch: "epoch-1", stateCursor: "3" };
const map = (over: Record<string, unknown> = {}) => ({
  interactiveId: WILDFIRE,
  basis,
  targets: [
    { id: "terrain-wind", label: "Wind", visible: true },
    { id: "restart-button", label: "Restart", visible: false },
    { id: "not-in-catalog", label: "Other", visible: true },
  ],
  contextJson: JSON.stringify({ windSpeed: 12, [FEEDBACK_ITEMS_KEY]: ["Try a higher wind"] }),
  ...over,
});

// A copy of the page with one embed changed.
const withEmbed = (refId: string, change: (e: any) => void): Page => {
  const copy = JSON.parse(JSON.stringify(page));
  for (const section of copy.sections) {
    for (const e of section.embeddables) {
      if (e.ref_id === refId) {
        change(e);
      }
    }
  }
  return copy;
};

// The context packet of a turn on the page with `parts`, sending `trigger`.
const contextWith = (parts: ReturnType<typeof interactiveParts>, doc: Record<string, any> = {},
                     trigger?: ReturnType<typeof turnTrigger>["trigger"]) => buildContext({
  catalog: catalogFixture(), activity, page, lessonId: "https://authoring.concord.org/api/v1/activities/14384.json",
  doc: { activityId: 14384, pageId: 164319, pageVisitId: "pv-1", activityUrl: "https://authoring.concord.org/sequences/855", ...doc },
  trace: { clientRequestId: "req-1", investigationId: "inv-1", turn: 1 },
  between: betweenTurnActivity({ ...newBuffer(), captureEpoch: "epoch-1" }),
  trigger, interactiveContext: parts.interactiveContext, feedbackContext: parts.feedbackContext,
});

describe("the interactive context limits", () => {
  it("match ap.context.v1", () => {
    expect(MAX_SNAPSHOT_VALUES).toBe(interactiveSchema.snapshot.maxProperties);
    expect(MAX_SNAPSHOT_STRING)
      .toBe(interactiveSchema.snapshot.additionalProperties.anyOf.find((v: any) => v.type === "string").maxLength);
    expect(MAX_FEEDBACK_ITEMS).toBe(feedbackSchema.maxItems);
    expect(MAX_FEEDBACK_TEXT).toBe(feedbackSchema.items.properties.text.maxLength);
  });
});

describe("embedUrl", () => {
  it("returns an MwInteractive's url as authored", () => {
    expect(MODEL_URL).toEqual(expect.stringMatching(/^https:\/\/wildfire\.concord\.org\//));
    expect(embedUrl(page, WILDFIRE)).toBe(MODEL_URL);
  });

  it("returns a ManagedInteractive's library base_url", () => {
    expect(embedUrl(page, "374902-ManagedInteractive"))
      .toBe("https://models-resources.concord.org/question-interactives/open-response/");
  });

  it("returns null for an unknown ref_id and for a hidden embed", () => {
    expect(embedUrl(page, "999-MwInteractive")).toBeNull();
    expect(embedUrl(withEmbed(WILDFIRE, e => { e.is_hidden = true; }), WILDFIRE)).toBeNull();
  });

});

describe("interactiveParts", () => {
  it("advertises only declared ids the catalog lists, in the catalog's order, with the page's operations", () => {
    const parts = interactiveParts(map(), page, catalogPage, VERSION, ACCEPTS_NONE);
    expect(advertisedBy(parts.interactiveContext)).toEqual({
      interactiveId: WILDFIRE, targetIds: ["restart-button", "terrain-wind"], operations: ["highlight", "focus", "tour"],
      settings: [], actions: [],
    });
    expect(parts.interactiveContext).toEqual({
      interactive_id: WILDFIRE,
      model_url: MODEL_URL,
      basis: { state_epoch: "epoch-1", state_cursor: "3" },
      snapshot: { windSpeed: 12 },
      capabilities: { target_ids: ["restart-button", "terrain-wind"], operations: ["highlight", "focus", "tour"] },
    });
    expect(parts.feedbackContext).toEqual([{ source: "interactive", text: "Try a higher wind", run_id: null, rule_id: null }]);
    expect(parts.dropped).toBe(0);
    expect(parts.contextUnreadable).toBe(false);
  });

  it("skips a targets entry that is a string or has a numeric id", () => {
    const parts = interactiveParts(map({ targets: ["terrain-wind", { id: 7 }, { id: "spark-button" }] }), page, catalogPage, VERSION, ACCEPTS_NONE);
    expect(advertisedBy(parts.interactiveContext)?.targetIds).toEqual(["spark-button"]);
  });

  it("caps the advertised targets at the schema's limit, in a packet that validates", () => {
    const maxItems = interactiveSchema.capabilities.properties.target_ids.maxItems;
    expect(maxItems).toBe(16);
    const ids = Array.from({ length: 20 }, (_, i) => `t-${i}`);
    const wide = { ...catalogPage, target_ids: ids };
    const parts = interactiveParts(map({ targets: ids.map(id => ({ id })) }), page, wide, VERSION, ACCEPTS_NONE);
    expect(advertisedBy(parts.interactiveContext)?.targetIds).toEqual(ids.slice(0, maxItems));
    expect(validateContext(contextWith(parts))).toEqual({ ok: true, errors: [] });
  });

  it("gives no operations when nothing is advertised or the catalog page lists no targets", () => {
    expect(advertisedBy(interactiveParts(map({ targets: [] }), page, catalogPage, VERSION, ACCEPTS_NONE).interactiveContext))
      .toEqual({ interactiveId: WILDFIRE, targetIds: [], operations: [], settings: [], actions: [] });
    const bare = { page_id: "164319", task_ids: ["page:164319"], model_urls: [MODEL_URL] };
    expect(advertisedBy(interactiveParts(map(), page, bare, VERSION, ACCEPTS_NONE).interactiveContext))
      .toEqual({ interactiveId: WILDFIRE, targetIds: [], operations: [], settings: [], actions: [] });
  });

  it("gives no interactive context with no map or an unknown ref_id", () => {
    const none = { interactiveContext: null, feedbackContext: [], dropped: 0, contextUnreadable: false, left: [] };
    expect(interactiveParts(undefined, page, catalogPage, VERSION, ACCEPTS_NONE)).toEqual(none);
    expect(interactiveParts(map({ interactiveId: "999-MwInteractive" }), page, catalogPage, VERSION, ACCEPTS_NONE)).toEqual(none);
  });

  it("marks an unparsable contextJson unreadable, and a missing one not", () => {
    const broken = interactiveParts(map({ contextJson: "{" }), page, catalogPage, VERSION, ACCEPTS_NONE);
    expect(broken.interactiveContext?.snapshot).toEqual({});
    expect(broken.contextUnreadable).toBe(true);
    const { contextJson: _c, ...noContext } = map();
    const missing = interactiveParts(noContext, page, catalogPage, VERSION, ACCEPTS_NONE);
    expect(missing.interactiveContext?.snapshot).toEqual({});
    expect(missing.contextUnreadable).toBe(false);
  });

  describe("on a session that accepts target_ids", () => {
    const TARGET_IDS: Accepts = { ...ACCEPTS_NONE, targetIds: true };

    it("sends every declared guidance id in the interactive's order", () => {
      const parts = interactiveParts(map(), page, catalogPage, VERSION, TARGET_IDS);
      expect(advertisedBy(parts.interactiveContext)?.targetIds).toEqual(["terrain-wind", "restart-button", "not-in-catalog"]);
      expect(parts.left).toEqual([]);
    });

    it("caps declared ids at 16, in a packet that validates", () => {
      const ids = Array.from({ length: 20 }, (_, i) => `t-${i}`);
      const parts = interactiveParts(map({ targets: ids.map(id => ({ id })) }), page, catalogPage, VERSION, TARGET_IDS);
      expect(advertisedBy(parts.interactiveContext)?.targetIds).toEqual(ids.slice(0, 16));
      expect(validateContext(contextWith(parts))).toEqual({ ok: true, errors: [] });
    });

    it("leaves out an empty, an over-128-character and a repeated declared id, and names them in left", () => {
      const long = "x".repeat(129);
      const parts = interactiveParts(map({ targets: [{ id: "a" }, { id: "" }, { id: long }, { id: "a" }, { id: "b" }] }),
        page, catalogPage, VERSION, TARGET_IDS);
      expect(advertisedBy(parts.interactiveContext)?.targetIds).toEqual(["a", "b"]);
      expect(parts.left).toEqual(['guidance id ""', `guidance id ${JSON.stringify("x".repeat(80))}`, 'guidance id "a" repeated']);
      expect(validateContext(contextWith(parts))).toEqual({ ok: true, errors: [] });
    });

    it("counts a declared id's length in code points, as the schema does", () => {
      const wide = "\u{1F525}".repeat(128);
      const parts = interactiveParts(map({ targets: [{ id: wide }, { id: wide + "\u{1F525}" }] }),
        page, catalogPage, VERSION, TARGET_IDS);
      expect(advertisedBy(parts.interactiveContext)?.targetIds).toEqual([wide]);
      expect(parts.left).toEqual([`guidance id ${JSON.stringify(Array.from(wide).slice(0, 40).join(""))}`]);
      expect(validateContext(contextWith(parts))).toEqual({ ok: true, errors: [] });
    });

    it("sends the catalog's operations only with a guidance id", () => {
      expect(advertisedBy(interactiveParts(map(), page, catalogPage, VERSION, TARGET_IDS).interactiveContext)?.operations)
        .toEqual(["highlight", "focus", "tour"]);
      expect(advertisedBy(interactiveParts(map({ targets: [] }), page, catalogPage, VERSION, TARGET_IDS).interactiveContext)
        ?.operations).toEqual([]);
    });
  });

  describe("settings and actions", () => {
    const declarations = [
      { name: "windSpeed", label: "Wind speed", kind: "setting",
        parameters: { type: "object", properties: { value: { type: "integer", minimum: 0, maximum: 30 } } } },
      { name: "start", label: "Start", kind: "command", parameters: { type: "object", properties: {} } },
    ];
    const declaring = (over: Record<string, unknown> = {}) => map({ actionsJson: JSON.stringify(declarations), ...over });
    const capabilities = (accepts: Partial<Accepts>, m = declaring()) =>
      interactiveParts(m, page, catalogPage, VERSION, { ...ACCEPTS_NONE, listed: true, ...accepts }).interactiveContext
        ?.capabilities as any;
    const SETTING = { target_id: "windSpeed", label: "Wind speed", kind: "number", min: 0, max: 30, step: 1 };
    const ACTION = { target_id: "start", label: "Start", kind: "none" };

    it("sends settings and set only when the session accepts settings", () => {
      expect(capabilities({ settings: true })).toEqual({
        target_ids: ["restart-button", "terrain-wind"], operations: ["highlight", "focus", "tour", "set"], settings: [SETTING],
      });
      const actionsOnly = capabilities({ actions: true });
      expect(actionsOnly.settings).toBeUndefined();
      expect(actionsOnly.operations).not.toContain("set");
    });

    it("sends actions and do only when the session accepts actions", () => {
      expect(capabilities({ actions: true })).toEqual({
        target_ids: ["restart-button", "terrain-wind"], operations: ["highlight", "focus", "tour", "do"], actions: [ACTION],
      });
      const settingsOnly = capabilities({ settings: true });
      expect(settingsOnly.actions).toBeUndefined();
      expect(settingsOnly.operations).not.toContain("do");
    });

    it("leaves the settings key out, and set with it, when nothing is sendable, and names why in left", () => {
      const noValue = declaring({ contextJson: JSON.stringify({ other: 1 }), targets: [] });
      expect(capabilities({ settings: true }, noValue)).toEqual({ target_ids: [], operations: [] });
      expect(interactiveParts(noValue, page, catalogPage, VERSION, { ...ACCEPTS_NONE, settings: true }).left)
        .toEqual(['"windSpeed": no value in the snapshot']);
    });

    it("builds a context that passes validateContext from the place-spark example's declarations", () => {
      const example = settingChangesExample("place-spark").context.interactive_context;
      const actionsJson = JSON.stringify(exampleDeclarations(example));
      const parts = interactiveParts(map({ actionsJson, contextJson: JSON.stringify(example.snapshot) }), page, catalogPage,
        VERSION, { ...ACCEPTS_NONE, listed: true, settings: true, actions: true });
      expect((parts.interactiveContext?.capabilities as any).settings).toHaveLength(9);
      expect((parts.interactiveContext?.capabilities as any).actions).toHaveLength(4);
      expect(validateContext(contextWith(parts))).toEqual({ ok: true, errors: [] });
    });

    it("builds a context equal to today's on a session that accepts nothing", () => {
      expect(JSON.stringify(contextWith(interactiveParts(declaring(), page, catalogPage, VERSION, ACCEPTS_NONE))))
        .toBe(JSON.stringify(contextWith(interactiveParts(map(), page, catalogPage, VERSION, ACCEPTS_NONE))));
      expect(interactiveParts(declaring({ contextJson: JSON.stringify({ other: 1 }) }), page, catalogPage, VERSION, ACCEPTS_NONE)
        .left).toEqual([]);
    });

    it("advertisedBy reads back the body's settings and actions", () => {
      const parts = interactiveParts(declaring(), page, catalogPage, VERSION,
        { ...ACCEPTS_NONE, listed: true, settings: true, actions: true });
      expect(advertisedBy(parts.interactiveContext)).toEqual({
        interactiveId: WILDFIRE, targetIds: ["restart-button", "terrain-wind"],
        operations: ["highlight", "focus", "tour", "set", "do"], settings: ["windSpeed"], actions: ["start"],
      });
    });
  });

  it("counts the snapshot values left out", () => {
    const wide = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`k${String(i).padStart(2, "0")}`, i]));
    expect(interactiveParts(map({ contextJson: JSON.stringify(wide) }), page, catalogPage, VERSION, ACCEPTS_NONE).dropped).toBe(2);
  });
});

describe("interactiveParts' model_url", () => {
  // The fixture's model on a branch build, as an authored embed can carry it.
  const branchUrl = (url: string) =>
    url.replace("https://wildfire.concord.org/", "https://models-resources.concord.org/wildfire-model/branch/hazbot-chat-mode/");
  const otherSetup = (url: string, rules: string) => url.replace(/hazbotRules=\d+/, `hazbotRules=${rules}`);
  const sent = (authored: string, catalogEntry: any) =>
    interactiveParts(map(), withEmbed(WILDFIRE, e => { e.url = authored; }), catalogEntry, VERSION, ACCEPTS_NONE).interactiveContext;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it("has a fixture model whose setup names Hazbot's rules", () => {
    expect(MODEL_URL).toMatch(/[?&]hazbotRules=\d+/);
    expect(DISPLAY_ONLY_PARAMS).toContain("hazbotMode");
  });

  it("sends the catalog's URL for a branch build of its model in chat mode", () => {
    expect(sent(`${branchUrl(MODEL_URL)}&hazbotMode=chat`, catalogPage)?.model_url).toBe(MODEL_URL);
    expect(warn).not.toHaveBeenCalled();
  });

  it("sends the catalog's URL exactly as listed, whatever the authored URL's parameter order", () => {
    const listed = "https://wildfire.concord.org/index.html?b=2&showZoneLines&a=%2F";
    expect(sent("https://example.org/model/?a=%2F&hazbotMode=chat&showZoneLines&b=2", { ...catalogPage, model_urls: [listed] })
      ?.model_url).toBe(listed);
    expect(warn).not.toHaveBeenCalled();
  });

  it("picks the setup the authored URL has on a page listing several models", () => {
    const models = [otherSetup(MODEL_URL, "98"), MODEL_URL, otherSetup(MODEL_URL, "99")];
    expect(sent(`${branchUrl(MODEL_URL)}&hazbotMode=chat`, { ...catalogPage, model_urls: models })?.model_url).toBe(MODEL_URL);
    expect(warn).not.toHaveBeenCalled();
  });

  it("sends no interactive_context, and warns, when no listed model has the authored setup", () => {
    const authored = otherSetup(MODEL_URL, "97");
    const models = [otherSetup(MODEL_URL, "98"), otherSetup(MODEL_URL, "99")];
    expect(sent(authored, { ...catalogPage, model_urls: models })).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(`page ${page.id}`);
    expect(warn.mock.calls[0][0]).toContain(authored);
    expect(warn.mock.calls[0][0]).toContain(VERSION);
    expect(warn.mock.calls[0][0]).toContain("sent no interactive_context");
  });

  it("sends a page's one model whatever the authored setup, warning when the setup differs", () => {
    const authored = otherSetup(MODEL_URL, "97");
    expect(sent(authored, catalogPage)?.model_url).toBe(MODEL_URL);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(`sent its one model ${MODEL_URL}`);
  });

  it.each<[string, ApCatalogPage | null]>([
    ["no catalog page", null], ["a catalog page listing no model", { page_id: "164319", task_ids: [], model_urls: [] }],
  ])(
    "sends no interactive_context, and warns, with %s", (_label, catalogEntry) => {
      expect(sent(MODEL_URL, catalogEntry)).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain("sent no interactive_context");
    });
});

describe("advertisedBy", () => {
  it("advertises nothing for no interactive context, and no lists for a context without capabilities", () => {
    expect(advertisedBy(null)).toBeNull();
    expect(advertisedBy({ interactive_id: "x" })).toEqual({ interactiveId: "x", targetIds: [], operations: [], settings: [], actions: [] });
  });
});

describe("withoutLastDeclaration", () => {
  const entry = (target_id: string) => ({ target_id, label: target_id, kind: "none" });
  const withLists = (settings: unknown[], actions: unknown[]) => ({
    interactive_id: "i", capabilities: {
      target_ids: ["t"], operations: ["focus", "set", "do"], settings, actions,
    },
  });

  it("drops the last action before any setting, keeping do while an action is left", () => {
    const less = withoutLastDeclaration(withLists([entry("s0")], [entry("a0"), entry("a1")]));
    expect(less?.targetId).toBe("a1");
    expect(less?.interactiveContext.capabilities).toEqual({
      target_ids: ["t"], operations: ["focus", "set", "do"], settings: [entry("s0")], actions: [entry("a0")],
    });
  });

  it("drops do with the last action, then the settings from the end, then set with the last", () => {
    const steps: string[] = [];
    let context: Record<string, unknown> | null = withLists([entry("s0"), entry("s1")], [entry("a0")]);
    for (let less = withoutLastDeclaration(context); less; less = withoutLastDeclaration(context)) {
      steps.push(less.targetId);
      context = less.interactiveContext;
    }
    expect(steps).toEqual(["a0", "s1", "s0"]);
    expect(context?.capabilities).toEqual({ target_ids: ["t"], operations: ["focus"] });
  });

  it("is undefined for a context with no declarations and for none at all", () => {
    expect(withoutLastDeclaration({ capabilities: { target_ids: [], operations: [] } })).toBeUndefined();
    expect(withoutLastDeclaration(null)).toBeUndefined();
  });
});

describe("turnTrigger", () => {
  const doc = (text?: string) => ({ text, targetId: "hazbot-help-button", interactive: { interactiveId: "hazbot" } });

  it("gives a typed message learner_text from the chat with no target", () => {
    expect(turnTrigger("user", { text: "  why?  " })).toEqual({ prompt: "why?", trigger: { kind: "learner_text", origin: "chat" } });
  });

  it("gives an interactive's text learner_text from the interactive, naming its target", () => {
    expect(turnTrigger("interactive", doc("why?"))).toEqual({
      prompt: "why?",
      trigger: { kind: "learner_text", origin: "interactive", target: { interactive_id: "hazbot", target_id: "hazbot-help-button" } },
    });
  });

  it.each([["whitespace", "   "], ["an empty text", ""], ["no text", undefined]])(
    "gives an interactive with %s learner_help", (_label, text) => {
      expect(turnTrigger("interactive", doc(text))).toEqual({
        prompt: "",
        trigger: { kind: "learner_help", origin: "interactive", target: { interactive_id: "hazbot", target_id: "hazbot-help-button" } },
      });
    });
});

describe("the context packet with an interactive's parts", () => {
  const packetFor = (kind: "user" | "interactive", doc: Record<string, any>) =>
    contextWith(interactiveParts(doc.interactive, page, catalogPage, VERSION, ACCEPTS_NONE), doc, turnTrigger(kind, doc).trigger);

  it.each<[string, "user" | "interactive", Record<string, any>, string | undefined]>([
    ["a typed turn with an interactive map", "user", { text: "why?", interactive: map() }, undefined],
    ["a textless Help turn", "interactive", { targetId: "hazbot-help-button", interactive: map() }, "hazbot-help-button"],
    ["a turn whose target is advertised", "interactive", { text: "where?", targetId: "terrain-wind", interactive: map() },
      "terrain-wind"],
  ])("validates %s against ap.context.v1", (_label, kind, doc, targetId) => {
    const packet = packetFor(kind, doc);
    expect(validateContext(packet)).toEqual({ ok: true, errors: [] });
    expect((packet.trigger as { target?: { target_id?: string } }).target?.target_id).toBe(targetId);
    expect(packet.interactive_context).not.toBeNull();
    expect(packet.feedback_context).toHaveLength(1);
  });
});

describe("completenessFlags", () => {
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["collectionActive", { collectionActive: true, unknownPeriods: false, dropped: 0 }, { collection_active: true }],
    ["unknownPeriods", { collectionActive: false, unknownPeriods: true, dropped: 0 }, { unknown_periods: true }],
    ["dropped", { collectionActive: false, unknownPeriods: false, dropped: 4 }, { dropped: 4 }],
  ])("copies %s under ForeverLearning's name", (_label, completeness, expected) => {
    expect(completenessFlags({ completeness })).toEqual({
      collection_active: false, unknown_periods: false, dropped: 0, ...expected,
    });
  });

  it("gives the default without a map", () => {
    expect(completenessFlags({})).toBe(NO_OBSERVATION);
  });
});

describe("opportunityObservedEvent", () => {
  const FLAGS: [keyof EventObservation, string][] = [
    ["current", "current"], ["completedRun", "completed_run"], ["runActive", "run_active"],
    ["learnerRequestActive", "learner_request_active"], ["typing", "typing"], ["guidanceActive", "guidance_active"],
  ];
  const trigger = (observation: EventObservation): EventTrigger => ({
    opportunityId: "opportunity-d1", runId: "run-7", observation,
    occurredAt: new Date("2026-12-15T12:00:00Z"),
  });
  const allFalse = Object.fromEntries(FLAGS.map(([flag]) => [flag, false])) as unknown as EventObservation;

  it.each(FLAGS)("copies %s alone as %s", (flag, name) => {
    const event = opportunityObservedEvent(trigger({ ...allFalse, [flag]: true }), "5");

    expect(event.details).toEqual({ ...Object.fromEntries(FLAGS.map(([, n]) => [n, false])), [name]: true });
  });

  it("names the trigger's opportunity, run, time and cursor", () => {
    expect(opportunityObservedEvent(trigger(allFalse), "5")).toMatchObject({
      event_id: "opportunity-d1", observation_cursor: "5", name: "APOpportunityObserved", actor: "system",
      occurred_at: "2026-12-15T12:00:00.000Z", run_id: "run-7",
    });
  });
});
