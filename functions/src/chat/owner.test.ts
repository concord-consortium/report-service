import { readFileSync } from "fs";
import { join } from "path";
import { LEARNER_FIELDS, pickOwnerFields, sameOwner } from "./owner";

const learner = {
  platform_user_id: "1234", platform_id: "https://portal.concord.org", context_id: "ctx-1", resource_link_id: "77",
};

describe("pickOwnerFields", () => {
  it("keeps the learner fields, resource_link_id included, and drops anything else", () => {
    expect(pickOwnerFields({ ...learner, kind: "user", text: "hi" })).toEqual(learner);
  });

  it("leaves out a learner field the doc lacks instead of copying undefined", () => {
    const { resource_link_id, ...older } = learner;
    const out = pickOwnerFields({ ...older, kind: "user" });
    expect(out).toStrictEqual(older);
    expect("resource_link_id" in out).toBe(false);
  });

  it("keeps only run_key for an anonymous doc, dropping resource_link_id", () => {
    expect(pickOwnerFields({ run_key: "rk-0123456789", resource_link_id: "77", kind: "user" }))
      .toEqual({ run_key: "rk-0123456789" });
  });
});

describe("sameOwner", () => {
  it("matches equal fields, comparing platform_user_id as a string", () => {
    expect(sameOwner(learner, { ...learner, platform_user_id: 1234 })).toBe(true);
  });

  it("rejects a different platform_user_id", () => {
    expect(sameOwner(learner, { ...learner, platform_user_id: "999" })).toBe(false);
  });

  it("rejects a different resource_link_id", () => {
    expect(sameOwner(learner, { ...learner, resource_link_id: "78" })).toBe(false);
  });

  it("rejects a run_key doc against a learner owner", () => {
    expect(sameOwner(learner, { ...learner, run_key: "rk-0123456789" })).toBe(false);
  });

  it("rejects everything for an empty owner", () => {
    expect(sameOwner({}, learner)).toBe(false);
    expect(sameOwner({}, {})).toBe(false);
  });

  it("does not compare a field the owner record lacks", () => {
    const { resource_link_id, ...older } = learner;
    expect(sameOwner(older, learner)).toBe(true);
  });
});

describe("LEARNER_FIELDS", () => {
  it("matches the owner fields the rules let a learner write", () => {
    const rules = readFileSync(join(__dirname, "../../../firestore.rules"), "utf8");
    const body = rules.match(/function chatLearnerOwnerKeys\(\) \{\s*return \[([^\]]*)\]/);
    expect(body).not.toBeNull();
    const ruleFields = [...body![1].matchAll(/'([^']+)'/g)].map(m => m[1]);
    expect(ruleFields).toEqual(LEARNER_FIELDS);
  });
});
