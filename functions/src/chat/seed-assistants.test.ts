import * as fs from "fs";
import * as path from "path";

import { clearActivityCache } from "./fetch-activity";
import { FetchJson, SeedInput, buildAssistantConfig } from "./seed-assistants";
import { stubActivityFetch } from "./test-helpers";

const HOST = "authoring.concord.org";
const SEQ_URL = `https://${HOST}/api/v1/sequences/10.json`;

// A two-activity sequence: activity 1 has pages 11 and 12 (12 hidden), activity 2 has page 21.
const SEQUENCE = {
  activities: [
    { id: 1, pages: [{ id: 11, is_hidden: false }, { id: 12, is_hidden: true }] },
    { id: 2, pages: [{ id: 21, is_hidden: false }] },
  ],
};

const serving = (byUrl: Record<string, any>): FetchJson & { urls: string[] } => {
  const urls: string[] = [];
  const fetchJson = async (url: string) => {
    urls.push(url);
    if (!(url in byUrl)) {
      throw new Error(`no stub for ${url}`);
    }
    return byUrl[url];
  };
  return Object.assign(fetchJson, { urls });
};
const stub = serving({ [SEQ_URL]: SEQUENCE });

const entry = (over: Record<string, unknown> = {}) => ({
  id: "a", enabled: true, provider: "openai", activityUrls: [], sequenceUrls: [SEQ_URL], intro: null,
  view: "page", studentCanChooseView: false, forwardLogsWhileClosed: true, ...over,
});

const problemsOf = async (entries: unknown, fetchJson: FetchJson = stub) => {
  try {
    await buildAssistantConfig(entries, fetchJson);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected buildAssistantConfig to throw");
};

describe("buildAssistantConfig", () => {
  afterEach(() => clearActivityCache());

  it("expands a sequence to its own key and every activity's key on the same host", async () => {
    const fetchJson = serving({ [SEQ_URL]: SEQUENCE });
    const doc = await buildAssistantConfig([entry({ pageIds: [11, 21] })], fetchJson);

    expect(fetchJson.urls).toEqual([SEQ_URL]);
    expect(doc.resources).toEqual([
      { key: `${HOST}/sequences/10`, assistantId: "a" },
      { key: `${HOST}/activities/1`, assistantId: "a" },
      { key: `${HOST}/activities/2`, assistantId: "a" },
    ]);
    expect(doc.assistants).toEqual([{
      id: "a", enabled: true, provider: "openai", intro: null, view: "page",
      studentCanChooseView: false, forwardLogsWhileClosed: true, pageIds: [11, 21],
    }]);
  });

  it("keeps eventTurns and both upload switches on the built entry", async () => {
    const doc = await buildAssistantConfig([entry({
      pageIds: [11], eventTurns: true, uploadInteractiveLogs: true, uploadInteractiveState: true,
    })], serving({ [SEQ_URL]: SEQUENCE }));
    expect(doc.assistants[0]).toMatchObject({ eventTurns: true, uploadInteractiveLogs: true, uploadInteractiveState: true });
  });

  it("fetches a listed activity for its pages and keys it", async () => {
    const restore = stubActivityFetch({ 7: [71, 72] });
    try {
      const doc = await buildAssistantConfig(
        [entry({ sequenceUrls: [], activityUrls: [`https://${HOST}/activities/7`], pageIds: [72] })], stub);
      expect(restore.urls).toEqual([`https://${HOST}/api/v1/activities/7.json`]);
      expect(doc.resources).toEqual([{ key: `${HOST}/activities/7`, assistantId: "a" }]);
    } finally {
      restore();
    }
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["a missing id", { id: "" }, "entry 0: id must be a non-empty string"],
    ["a non-boolean enabled", { enabled: "yes" }, "a: enabled must be a boolean"],
    ["a non-boolean studentCanChooseView", { studentCanChooseView: 1 }, "a: studentCanChooseView must be a boolean"],
    ["a non-boolean forwardLogsWhileClosed", { forwardLogsWhileClosed: null },
      "a: forwardLogsWhileClosed must be a boolean"],
    ["an unknown provider", { provider: "other" }, "a: provider must be one of openai, foreverlearning"],
    ["an unknown view", { view: "class" }, "a: view must be one of sequence, activity, page"],
    ["a non-string intro", { intro: 3 }, "a: intro must be a string or null"],
    ["an empty pageIds", { pageIds: [] }, "a: pageIds must be a non-empty array of integers when present"],
    ["a non-integer page id", { pageIds: [1.5] }, "a: pageIds must be a non-empty array of integers when present"],
    ["a misspelled key", { pageId: [11] }, `a: unknown key "pageId"`],
    ["a non-boolean eventTurns", { eventTurns: "yes" }, "a: eventTurns must be a boolean when present"],
    ["a non-boolean uploadInteractiveLogs", { uploadInteractiveLogs: "yes" },
      "a: uploadInteractiveLogs must be a boolean when present"],
    ["a non-boolean uploadInteractiveState", { uploadInteractiveState: "yes" },
      "a: uploadInteractiveState must be a boolean when present"],
    ["a non-array URL list", { activityUrls: "x" }, "a: activityUrls must be an array of strings"],
    ["an activity URL in sequenceUrls", { sequenceUrls: [`https://${HOST}/activities/1`] },
      `a: sequenceUrls entry https://${HOST}/activities/1 is not an authoring sequence URL`],
    ["a sequence URL in activityUrls", { activityUrls: [SEQ_URL] },
      `a: activityUrls entry ${SEQ_URL} is not an authoring activity URL`],
    ["a URL that is not a resource", { sequenceUrls: ["https://example.com/page"] },
      "a: sequenceUrls entry https://example.com/page is not an authoring sequence URL"],
    ["a host outside the authoring hosts", { sequenceUrls: ["https://example.com/sequences/10"] },
      "a: sequenceUrls entry https://example.com/sequences/10 is not on an allowed authoring host"],
  ])("refuses %s", async (_name, over, message) => {
    expect((await problemsOf([entry(over)])).split("\n")).toContain(message);
  });

  it("refuses an entry that is not an object", async () => {
    expect(await problemsOf([null])).toBe("entry 0: not an object");
    expect(await problemsOf([42])).toBe("entry 0: not an object");
  });

  it("refuses a duplicate id and an entries value that is not an array", async () => {
    expect(await problemsOf([entry(), entry({ sequenceUrls: [] })])).toContain("a: id is used by more than one entry");
    expect(await problemsOf({ a: entry() })).toBe("the project's entries must be an array");
  });

  it("reports every problem of every entry in one error", async () => {
    const message = await problemsOf([entry({ view: "x" }), entry({ id: "b", provider: "x" })]);
    expect(message.split("\n")).toEqual([
      "a: view must be one of sequence, activity, page",
      "b: provider must be one of openai, foreverlearning",
    ]);
  });

  it("refuses a pageIds id on a hidden page or outside the entry's activities", async () => {
    expect((await problemsOf([entry({ pageIds: [11, 12, 99] })])).split("\n")).toEqual([
      "a: page 12 is not a visible page of the entry's activities",
      "a: page 99 is not a visible page of the entry's activities",
    ]);
  });

  it("refuses a sequence that fails to fetch or has no activities list", async () => {
    expect(await problemsOf([entry()], serving({}))).toBe(`a: no stub for ${SEQ_URL}`);
    expect(await problemsOf([entry()], serving({ [SEQ_URL]: {} })))
      .toBe(`a: sequence ${SEQ_URL} has no activities list`);
  });

  it("refuses a key two enabled entries share, and allows it when one is disabled", async () => {
    const restore = stubActivityFetch({ 2: [21] });
    try {
      const second = (enabled: boolean) =>
        entry({ id: "b", enabled, sequenceUrls: [], activityUrls: [`https://${HOST}/activities/2`] });
      expect(await problemsOf([entry(), second(true)])).toBe(`b: ${HOST}/activities/2 already belongs to a`);
      const doc = await buildAssistantConfig([entry(), second(false)], stub);
      expect(doc.assistants.map(a => a.id)).toEqual(["a", "b"]);
      expect(doc.resources.map(r => r.assistantId)).toEqual(["a", "a", "a"]);
    } finally {
      restore();
    }
  });

  it("keeps a disabled entry in assistants without resources", async () => {
    const doc = await buildAssistantConfig([entry({ enabled: false })], stub);
    expect(doc.assistants).toHaveLength(1);
    expect(doc.assistants[0].enabled).toBe(false);
    expect(doc.resources).toEqual([]);
  });

  const committed = () => JSON.parse(fs.readFileSync(path.join(__dirname, "../../chat-assistants.json"), "utf8"));

  it("builds the checked-in dev entries against recorded sequences 855 and 856", async () => {
    const file = committed();
    expect(Object.keys(file).sort()).toEqual(["report-service-dev", "report-service-pro"]);
    expect(file["report-service-dev"].map((e: SeedInput) => e.id))
      .toEqual(["wildfire-855", "wildfire-856", "wildfire-767", "wildfire-768"]);
    expect(file["report-service-pro"]).toEqual([]);
    const byId = new Map(file["report-service-dev"].map((e: SeedInput) => [e.id, e]));
    for (const id of ["wildfire-855", "wildfire-856", "wildfire-767", "wildfire-768"]) {
      expect(byId.get(id)).toMatchObject({ eventTurns: true, uploadInteractiveLogs: true, uploadInteractiveState: true });
    }
    for (const e of file["report-service-dev"]) {
      expect(e).toMatchObject({
        provider: "foreverlearning", view: "page", studentCanChooseView: false, forwardLogsWhileClosed: true,
      });
    }
    const dev = file["report-service-dev"].slice(0, 2);
    const fixture = (n: number) =>
      JSON.parse(fs.readFileSync(path.join(__dirname, `fixtures/sequence-${n}.json`), "utf8"));
    const fetchJson = serving({
      [`https://${HOST}/api/v1/sequences/855.json`]: fixture(855),
      [`https://${HOST}/api/v1/sequences/856.json`]: fixture(856),
    });

    const doc = await buildAssistantConfig(dev, fetchJson);

    expect(doc.assistants.map(a => a.id)).toEqual(["wildfire-855", "wildfire-856"]);
    expect(doc.resources.filter(r => r.assistantId === "wildfire-855").map(r => r.key)).toEqual([
      `${HOST}/sequences/855`,
      ...[14383, 14384, 14385, 14386, 14387].map(id => `${HOST}/activities/${id}`),
    ]);
    expect(doc.resources.filter(r => r.assistantId === "wildfire-856")).toHaveLength(6);
  });

  it("gives each staging copy's dev entry the staging pages the ID map pairs with its production entry's", () => {
    const map = JSON.parse(fs.readFileSync(path.join(__dirname, "../../fl-staging-id-map.json"), "utf8"));
    const stagingPage = new Map<string, string>();
    for (const a of map.activities) {
      for (const p of a.pages) {
        stagingPage.set(p.page_id, p.staging_page_id);
      }
    }
    const dev: SeedInput[] = committed()["report-service-dev"];
    const byId = new Map(dev.map(e => [e.id, e]));
    expect(map.sequences).toHaveLength(2);
    for (const { sequence_id: production, staging_sequence_id: staging } of map.sequences) {
      const prod = byId.get(`wildfire-${production}`) as SeedInput;
      const copy = byId.get(`wildfire-${staging}`) as SeedInput;
      expect(copy.sequenceUrls).toEqual([`https://authoring.lara.staging.concord.org/api/v1/sequences/${staging}.json`]);
      expect(copy.pageIds).toHaveLength((prod.pageIds as number[]).length);
      expect(copy.pageIds).toEqual((prod.pageIds as number[]).map(id => Number(stagingPage.get(String(id)))));
      const { id: _p, sequenceUrls: _ps, pageIds: _pp, ...prodRest } = prod;
      const { id: _c, sequenceUrls: _cs, pageIds: _cp, ...copyRest } = copy;
      expect(copyRest).toEqual(prodRest);
    }
  });
});
