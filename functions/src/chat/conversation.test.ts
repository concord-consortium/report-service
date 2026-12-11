import { learnerConversation, legacyConversation, pageIdValue, placeOf } from "./conversation";

const legacyParams = { source: "s.org", key: "k1", activityId: "9", pageId: "p-1" };

describe("conversation builders", () => {
  it("builds an anonymous conversation for a run_key doc", () => {
    expect(legacyConversation(legacyParams, { run_key: "rk-0123456789" })).toEqual({
      type: "anonymous", parentPath: "sources/s.org/chats/k1/activities/9/pages/p-1",
      source: "s.org", key: "k1", activityId: "9", pageId: "p-1",
    });
  });

  it("builds an old-path learner conversation for a doc without run_key", () => {
    const c = legacyConversation(legacyParams, { platform_id: "https://portal.concord.org" });
    expect(c.type).toBe("legacyLearner");
    expect(c.parentPath).toBe("sources/s.org/chats/k1/activities/9/pages/p-1");
  });

  it("builds a learner conversation from the offering path", () => {
    expect(learnerConversation({ source: "s.org", uid: "u1", offeringId: "77" })).toEqual({
      type: "learner", parentPath: "sources/s.org/chats/u1/offerings/77", source: "s.org", uid: "u1", offeringId: "77",
    });
  });
});

describe("placeOf", () => {
  const learner = learnerConversation({ source: "s", uid: "u1", offeringId: "77" });

  it("takes the path's activity and page on an old conversation, ignoring the doc", () => {
    expect(placeOf(legacyConversation(legacyParams, {}), { activityId: 1, pageId: 2 }))
      .toEqual({ activityId: "9", pageKey: "p-1" });
  });

  it("takes the doc's integer fields on a learner conversation", () => {
    expect(placeOf(learner, { activityId: 14384, pageId: 164319 })).toEqual({ activityId: "14384", pageKey: "164319" });
  });

  it("is null for a learner doc missing either field or holding a string", () => {
    expect(placeOf(learner, { pageId: 1 })).toBeNull();
    expect(placeOf(learner, { activityId: 1 })).toBeNull();
    expect(placeOf(learner, { activityId: "1", pageId: 1 })).toBeNull();
    expect(placeOf(learner, { activityId: 1, pageId: "1" })).toBeNull();
  });
});

describe("pageIdValue", () => {
  it("is a number for a numeric key and the key otherwise", () => {
    expect(pageIdValue("164319")).toBe(164319);
    expect(pageIdValue("p-1")).toBe("p-1");
  });
});
