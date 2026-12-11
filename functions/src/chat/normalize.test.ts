import { activityKey, normalizeResourceUrl } from "./normalize";

describe("normalizeResourceUrl", () => {
  it.each([
    ["https://authoring.concord.org/sequences/855", "authoring.concord.org/sequences/855"],
    ["https://authoring.concord.org/api/v1/sequences/855.json", "authoring.concord.org/sequences/855"],
    ["http://authoring.concord.org/sequences/855", "authoring.concord.org/sequences/855"],
    ["https://Authoring.Concord.ORG/sequences/855", "authoring.concord.org/sequences/855"],
    ["https://authoring.concord.org/sequences/855/", "authoring.concord.org/sequences/855"],
    ["https://authoring.concord.org/sequences/855?x=1#top", "authoring.concord.org/sequences/855"],
    ["https://authoring.concord.org/activities/14384", "authoring.concord.org/activities/14384"],
    ["https://authoring.concord.org/api/v1/activities/14384.json", "authoring.concord.org/activities/14384"],
    ["https://authoring.concord.org/api/v1/activities/014384.json", "authoring.concord.org/activities/14384"],
    ["https://authoring.concord.org/activities/0", "authoring.concord.org/activities/0"],
  ])("normalizes %s", (url, key) => {
    expect(normalizeResourceUrl(url)).toBe(key);
  });

  it.each([
    "sample-activity-1",
    "",
    "https://authoring.concord.org/activities/abc",
    "https://authoring.concord.org/foo/activities/1",
    "ftp://authoring.concord.org/activities/1",
  ])("returns null for %p", (url) => {
    expect(normalizeResourceUrl(url)).toBeNull();
  });

  it("returns null for a non-string", () => {
    expect(normalizeResourceUrl(855)).toBeNull();
  });
});

describe("activityKey", () => {
  it("lower-cases the host and matches the normalizer's activity form", () => {
    expect(activityKey("Authoring.Concord.org", 14384))
      .toBe(normalizeResourceUrl("https://authoring.concord.org/activities/14384"));
  });
});
