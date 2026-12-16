import {
  AssistantConfigDoc, AssistantEntry, assistantSettings, createAssistantLoader, indexAssistants, matchResource,
  resolveAssistant,
} from "./assistants";

const HOST = "authoring.concord.org";
const STAGING = "authoring.lara.staging.concord.org";
const SEQUENCE_ACTIVITIES = [14384, 14385, 14386, 14387];

const entry = (over: Partial<AssistantEntry> = {}): AssistantEntry => ({
  id: "wildfire-855",
  enabled: true,
  provider: "foreverlearning",
  intro: null,
  view: "sequence",
  studentCanChooseView: false,
  forwardLogsWhileClosed: true,
  ...over,
});

const doc: AssistantConfigDoc = {
  assistants: [entry(), entry({ id: "off", enabled: false })],
  resources: [
    { key: `${HOST}/sequences/855`, assistantId: "wildfire-855" },
    ...SEQUENCE_ACTIVITIES.map(id => ({ key: `${HOST}/activities/${id}`, assistantId: "wildfire-855" })),
    { key: `${HOST}/sequences/900`, assistantId: "off" },
    { key: `${HOST}/sequences/901`, assistantId: "missing" },
  ],
};

describe("indexAssistants", () => {
  it("indexes an enabled entry's resources and drops disabled and unknown entries", () => {
    const index = indexAssistants(doc);
    expect(index.byKey.get(`${HOST}/sequences/855`)?.id).toBe("wildfire-855");
    expect(index.byKey.has(`${HOST}/sequences/900`)).toBe(false);
    expect(index.byKey.has(`${HOST}/sequences/901`)).toBe(false);
    expect(index.byKey.size).toBe(1 + SEQUENCE_ACTIVITIES.length);
  });

  it("is empty for a missing doc", () => {
    expect(indexAssistants(undefined).byKey.size).toBe(0);
  });
});

describe("matchResource", () => {
  const index = indexAssistants(doc);

  it("matches AP's sequence form, the API form and an activity in the sequence", () => {
    expect(matchResource(index, `https://${HOST}/sequences/855`)?.id).toBe("wildfire-855");
    expect(matchResource(index, `https://${HOST}/api/v1/sequences/855.json`)?.id).toBe("wildfire-855");
    expect(matchResource(index, `https://${HOST}/activities/14386`)?.id).toBe("wildfire-855");
  });

  it("returns null for a disabled entry's URL and for garbage", () => {
    expect(matchResource(index, `https://${HOST}/sequences/900`)).toBeNull();
    expect(matchResource(index, "sample-activity-1")).toBeNull();
    expect(matchResource(index, undefined)).toBeNull();
  });
});

describe("resolveAssistant", () => {
  const index = indexAssistants(doc);

  it("finds a listed activity on its host only", () => {
    expect(resolveAssistant(index, HOST, "14384")?.id).toBe("wildfire-855");
    expect(resolveAssistant(index, STAGING, "14384")).toBeNull();
  });

  it("agrees with matchResource for the sequence and every activity in it", () => {
    expect(SEQUENCE_ACTIVITIES.length).toBeGreaterThan(0);
    const fromSequence = matchResource(index, `https://${HOST}/sequences/855`);
    expect(fromSequence).not.toBeNull();
    for (const id of SEQUENCE_ACTIVITIES) {
      expect(matchResource(index, `https://${HOST}/api/v1/activities/${id}.json`)).toBe(fromSequence);
      expect(resolveAssistant(index, HOST, id)).toBe(fromSequence);
      expect(resolveAssistant(index, STAGING, id)).toBeNull();
      expect(matchResource(index, `https://${STAGING}/activities/${id}`)).toBeNull();
    }
  });
});

describe("assistantSettings", () => {
  const RESPONSE_KEYS = [
    "provider", "intro", "view", "studentCanChooseView", "forwardLogsWhileClosed", "uploadInteractiveState",
  ];

  it("returns exactly the response keys, without pageIds when there are none", () => {
    expect(Object.keys(assistantSettings(entry())).sort()).toEqual([...RESPONSE_KEYS].sort());
    expect(Object.keys(assistantSettings(entry({ pageIds: [] }))).sort()).toEqual([...RESPONSE_KEYS].sort());
  });

  it("adds pageIds when the entry has some", () => {
    const settings = assistantSettings(entry({ pageIds: [164319] }));
    expect(Object.keys(settings).sort()).toEqual([...RESPONSE_KEYS, "pageIds"].sort());
    expect(settings.pageIds).toEqual([164319]);
  });

  it.each<[string, Partial<AssistantEntry>]>([["with pageIds", { pageIds: [164319] }], ["without pageIds", {}]])(
    "leaves eventTurns out of the response, %s", (_label, over) => {
      expect(assistantSettings(entry({ ...over, eventTurns: true }))).toEqual(assistantSettings(entry(over)));
    });

  it("sends uploadInteractiveState, false when absent, and never uploadInteractiveLogs", () => {
    expect(assistantSettings(entry()).uploadInteractiveState).toBe(false);
    expect(assistantSettings(entry({ uploadInteractiveState: true })).uploadInteractiveState).toBe(true);
    const logsOnly = assistantSettings(entry({ uploadInteractiveLogs: true }));
    expect(logsOnly.uploadInteractiveState).toBe(false);
    expect(Object.keys(logsOnly)).not.toContain("uploadInteractiveLogs");
  });
});

describe("createAssistantLoader", () => {
  it("reads once within the TTL, then serves and caches the fresh read", async () => {
    const reseeded: AssistantConfigDoc = {
      assistants: [entry({ id: "other" })],
      resources: [{ key: `${HOST}/sequences/1`, assistantId: "other" }],
    };
    let reads = 0;
    let clock = 1000;
    const load = createAssistantLoader(async () => {
      reads++;
      return reads === 1 ? doc : reseeded;
    }, { ttlMs: 60_000, now: () => clock });
    await load();
    clock += 59_999;
    expect((await load()).byKey.size).toBe(1 + SEQUENCE_ACTIVITIES.length);
    expect(reads).toBe(1);
    clock += 1;
    const index = await load();
    expect(reads).toBe(2);
    expect(index.byKey.size).toBe(1);
    expect(index.byKey.has(`${HOST}/sequences/1`)).toBe(true);
    clock += 59_999;
    await load();
    expect(reads).toBe(2);
  });
});
