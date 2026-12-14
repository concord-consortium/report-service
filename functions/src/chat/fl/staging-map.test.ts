import { PermanentUnitError } from "../permanent-error";
import { catalogPlace } from "./catalog";
import { buildStagingMapDoc } from "./seed-staging-map";
import { StagingIdMap, catalogIds, createStagingMapLoader } from "./staging-map";
import { catalogFixture, stagingMapFixture } from "./test-activity";

const STAGING_LESSON = "https://authoring.lara.staging.concord.org/api/v1/activities/1533.json";
const PRODUCTION_LESSON = "https://authoring.concord.org/api/v1/activities/14384.json";

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof PermanentUnitError ? e.code : `not a PermanentUnitError: ${e}`;
  }
  return "no error";
};

describe("catalogIds", () => {
  it("translates a staging place to the catalog's IDs", () => {
    expect(catalogIds(stagingMapFixture(), {
      lessonId: STAGING_LESSON, activityId: "1533", pageId: "3146", sequenceId: "767",
    })).toEqual({
      lessonId: PRODUCTION_LESSON, activityId: "14384", pageId: "164319", sequenceId: "855", taskId: "page:164319",
      contentSha256: "86887a4137f9a80146abed51834ce8b90f7bceea38aa490364e65134da51a63f",
    });
  });

  it("keeps a sequence the map does not list, and a turn that names none", () => {
    const place = { lessonId: STAGING_LESSON, activityId: "1533", pageId: "3146" };
    expect(catalogIds(stagingMapFixture(), { ...place, sequenceId: "999" }).sequenceId).toBe("999");
    expect(catalogIds(stagingMapFixture(), place).sequenceId).toBeUndefined();
  });

  it("leaves a place untouched with no map", () => {
    const place = { lessonId: STAGING_LESSON, activityId: "1533", pageId: "3146", sequenceId: "767" };
    expect(catalogIds(undefined, place)).toEqual({ ...place, taskId: "page:3146" });
  });

  it("leaves a lesson the map does not list untouched", () => {
    const place = { lessonId: PRODUCTION_LESSON, activityId: "14384", pageId: "164319", sequenceId: "855" };
    expect(catalogIds(stagingMapFixture(), place)).toEqual({ ...place, taskId: "page:164319" });
  });

  it("never translates a lesson already on the catalog's host, whatever the map says", () => {
    const map = stagingMapFixture();
    map.activities.push({
      ...map.activities[0], staging_lesson_id: PRODUCTION_LESSON, staging_activity_id: "14384",
      pages: [{ staging_page_id: "164319", page_id: "164310", task_ids: { "page:164319": "page:164310" } }],
    });
    const place = { lessonId: PRODUCTION_LESSON, activityId: "14384", pageId: "164319", sequenceId: "855" };

    expect(catalogIds(map, place)).toEqual({ ...place, taskId: "page:164319" });
  });

  it("refuses a staging page the map does not list as CATALOG_MISMATCH", () => {
    expect(codeOf(() => catalogIds(stagingMapFixture(), {
      lessonId: STAGING_LESSON, activityId: "1533", pageId: "99999",
    }))).toBe("CATALOG_MISMATCH");
  });
});

describe("createStagingMapLoader", () => {
  it("is no map for a missing doc or one with no activities", async () => {
    expect(await createStagingMapLoader(async () => undefined)()).toBeUndefined();
    expect(await createStagingMapLoader(async () => ({ sequences: [] }))()).toBeUndefined();
  });

  it("reads the doc once per ttl", async () => {
    let reads = 0;
    let clock = 0;
    const load = createStagingMapLoader(async () => {
      reads++;
      return stagingMapFixture();
    }, { ttlMs: 1000, now: () => clock });

    await load();
    clock = 999;
    await load();
    expect(reads).toBe(1);
    clock = 1000;
    expect((await load())?.activities).toHaveLength(10);
    expect(reads).toBe(2);
  });
});

describe("the committed staging ID map", () => {
  const map: StagingIdMap = buildStagingMapDoc(stagingMapFixture());
  const pages = map.activities.flatMap(a => a.pages.map(p => ({ activity: a, page: p })));

  it("lists ForeverLearning's 10 activities, 71 pages and 334 task IDs", () => {
    expect(map.activities).toHaveLength(10);
    expect(pages).toHaveLength(71);
    expect(pages.reduce((n, { page }) => n + Object.keys(page.task_ids).length, 0)).toBe(334);
  });

  it("translates every page to a place the pinned catalog lists, with the catalog's hash and tasks", () => {
    const catalog = catalogFixture();
    expect(pages).toHaveLength(71);
    for (const { activity, page } of pages) {
      const ids = catalogIds(map, {
        lessonId: activity.staging_lesson_id, activityId: activity.staging_activity_id, pageId: page.staging_page_id,
        sequenceId: activity.staging_sequence_id,
      });
      const place = catalogPlace(catalog, ids.activityId, ids.pageId, ids.taskId);
      expect(place.activity.content_sha256).toBe(ids.contentSha256);
      expect(place.activity.sequence_ids).toContain(ids.sequenceId);
      expect([...place.page.task_ids].sort()).toEqual(Object.values(page.task_ids).sort());
    }
  });
});
