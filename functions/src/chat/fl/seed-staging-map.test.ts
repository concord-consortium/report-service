import { buildStagingMapDoc, checkStagingMapProject } from "./seed-staging-map";
import { stagingMapFixture } from "./test-activity";

const problemOf = (change: (map: any) => void) => {
  const map: any = stagingMapFixture();
  change(map);
  try {
    buildStagingMapDoc(map);
  } catch (e: any) {
    return e.message;
  }
  return "accepted";
};

describe("checkStagingMapProject", () => {
  it("accepts only the dev project", () => {
    expect(() => checkStagingMapProject("report-service-dev")).not.toThrow();
    expect(() => checkStagingMapProject("report-service-pro")).toThrow(/never into report-service-pro/);
    expect(() => checkStagingMapProject(undefined)).toThrow(/never into \(none\)/);
  });
});

describe("buildStagingMapDoc", () => {
  it("passes the committed map through unchanged", () => {
    expect(buildStagingMapDoc(stagingMapFixture())).toEqual(stagingMapFixture());
  });

  it.each([
    ["a page whose page task maps elsewhere", (m: any) => {
      m.activities[0].pages[0].task_ids["page:3137"] = "page:1";
    }, /pages\[0\]: task_ids must map page:3137 to page:164310/],
    ["a lesson on the catalog's host", (m: any) => {
      m.activities[1].staging_lesson_id = m.activities[1].lesson_id;
    }, /activities\[1\]: staging_lesson_id must be on another host/],
    ["a sequence pair not in sequences", (m: any) => {
      m.activities[2].sequence_id = "856";
    }, /activities\[2\]: its sequence pair is not in sequences/],
    ["a staging sequence listed twice", (m: any) => {
      m.sequences.push({ ...m.sequences[0] });
    }, /sequences\[\d+\]: staging_sequence_id \d+ is listed twice/],
    ["a staging activity listed twice", (m: any) => {
      m.activities.push(JSON.parse(JSON.stringify(m.activities[0])));
    }, /activities\[\d+\]: staging activity \d+ of \S+ is listed twice/],
    ["a staging page listed twice in one activity", (m: any) => {
      m.activities[0].pages.push({ ...m.activities[0].pages[0] });
    }, /activities\[0\]\.pages\[\d+\]: staging_page_id \d+ is listed twice/],
    ["a malformed hash", (m: any) => {
      m.activities[3].content_sha256 = "abc";
    }, /activities\[3\]: content_sha256 must be 64 hex characters/],
    ["no activities", (m: any) => {
      m.activities = [];
    }, /non-empty activities list/],
  ] as Array<[string, (m: any) => void, RegExp]>)("refuses %s", (_, change, message) => {
    expect(problemOf(change)).toMatch(message);
  });
});
