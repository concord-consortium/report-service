import * as fs from "fs";
import * as path from "path";

import { ACCEPTS_NONE, ApCatalog, acceptsOf, cachedCatalog, catalogPlace, clearCatalogCache } from "./catalog";
import { catalogFixture, codeOf } from "./test-activity";

const catalog = catalogFixture();


describe("catalogPlace", () => {
  it("finds the activity, page and page task", () => {
    const place = catalogPlace(catalog, "14384", "164319");
    expect(place.activity.activity_id).toBe("14384");
    expect(place.page.page_id).toBe("164319");
    expect(place.taskId).toBe("page:164319");
  });

  it("gives a page's advertised targets in the catalog's order and its operations, empty on a page with no interactive", () => {
    const wildfire = catalogPlace(catalog, "14384", "164319").page;
    expect(wildfire.target_ids).toEqual([
      "restart-button", "clear-all-button", "terrain-button", "spark-button", "start-button",
      "terrain-panel-container", "terrain-next", "terrain-wind",
    ]);
    expect(wildfire.operations).toEqual(["highlight", "focus", "tour"]);
    const plain = catalogPlace(catalog, "14383", "164310").page;
    expect(plain.target_ids).toEqual([]);
    expect(plain.operations).toEqual([]);
  });

  it("refuses an activity, a page or a page task the catalog does not list", () => {
    expect(codeOf(() => catalogPlace(catalog, "99999", "164319"))).toBe("CATALOG_MISMATCH");
    expect(codeOf(() => catalogPlace(catalog, "14384", "164325"))).toBe("CATALOG_MISMATCH");
    const noTask: ApCatalog = JSON.parse(JSON.stringify(catalog));
    const page = noTask.registry.activities.find(a => a.activity_id === "14384")!.pages.find(p => p.page_id === "164319")!;
    page.task_ids = page.task_ids.filter(t => t !== "page:164319");
    expect(page.task_ids.length).toBeGreaterThan(0);
    expect(codeOf(() => catalogPlace(noTask, "14384", "164319"))).toBe("CATALOG_MISMATCH");
    const noSequence: ApCatalog = JSON.parse(JSON.stringify(catalog));
    noSequence.registry.activities.find(a => a.activity_id === "14384")!.sequence_ids = [];
    expect(codeOf(() => catalogPlace(noSequence, "14384", "164319"))).toBe("CATALOG_MISMATCH");
  });

  it("refuses a catalog whose activity or page is missing its lists", () => {
    for (const damage of [
      (a: any) => { delete a.pages; },
      (a: any) => { delete a.sequence_ids; },
      (a: any) => { delete a.pages.find((p: any) => p.page_id === "164319").task_ids; },
    ]) {
      const damaged: ApCatalog = JSON.parse(JSON.stringify(catalog));
      damage(damaged.registry.activities.find(a => a.activity_id === "14384"));
      expect(codeOf(() => catalogPlace(damaged, "14384", "164319"))).toBe("CATALOG_MISMATCH");
    }
  });
});

describe("acceptsOf", () => {
  const withAccepts = (accepts: unknown): ApCatalog => ({ ...catalog, accepts });

  it("reads each entry on its own", () => {
    const only = (flag: string) => ({ ...ACCEPTS_NONE, listed: true, [flag]: true });
    expect(acceptsOf(withAccepts(["settings"]))).toEqual(only("settings"));
    expect(acceptsOf(withAccepts(["actions"]))).toEqual(only("actions"));
    expect(acceptsOf(withAccepts(["target_ids"]))).toEqual(only("targetIds"));
    expect(acceptsOf(withAccepts(["unsaved_answers"]))).toEqual(only("unsavedAnswers"));
  });

  it("reports a missing accepts as not listed, so the release list decides unsaved answers", () => {
    expect(acceptsOf(withAccepts(undefined))).toEqual(ACCEPTS_NONE);
  });

  it.each<[string, unknown]>([["an empty list", []], ["a string", "settings"], ["an object", { settings: true }]])(
    "reports %s as listed with nothing accepted, so nothing falls back", (_label, accepts) => {
      expect(acceptsOf(withAccepts(accepts))).toEqual({ ...ACCEPTS_NONE, listed: true });
    });

  it("accepts all of the contract's example catalog answer lists", () => {
    const example = JSON.parse(fs.readFileSync(
      path.join(__dirname, "__fixtures__", "setting-changes", "catalog-answer.synthetic.json"), "utf8"));
    expect(acceptsOf(example)).toEqual({ listed: true, unsavedAnswers: true, settings: true, actions: true, targetIds: true });
  });
});

describe("cachedCatalog", () => {
  beforeEach(clearCatalogCache);

  it("reads a session's catalog once", async () => {
    const read = jest.fn(async () => catalog);
    expect(await cachedCatalog("s1", read)).toBe(catalog);
    expect(await cachedCatalog("s1", read)).toBe(catalog);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("keeps at most 50 sessions, dropping the oldest", async () => {
    for (let i = 0; i < 51; i++) {
      await cachedCatalog(`s${i}`, async () => catalog);
    }
    const read = jest.fn(async () => catalog);
    await cachedCatalog("s50", read);
    expect(read).not.toHaveBeenCalled();
    await cachedCatalog("s0", read);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("caches nothing when the read fails", async () => {
    await expect(cachedCatalog("s1", async () => { throw new Error("down"); })).rejects.toThrow("down");
    const read = jest.fn(async () => catalog);
    await cachedCatalog("s1", read);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
