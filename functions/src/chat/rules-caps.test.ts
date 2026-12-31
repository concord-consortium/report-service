import { readFileSync } from "fs";
import { join } from "path";

import { ANSWER_TEXT_MAX } from "./fl/attention-answers";
import { MAX_ACTIONS_JSON } from "./fl/declarations";
import contextSchema from "./fl/schemas/ap.context.v1.schema.json";

const rules = readFileSync(join(__dirname, "../../../firestore.rules"), "utf8");

// The one number `pattern` captures in the rules, which must appear exactly once.
const cap = (pattern: RegExp) => {
  const found = [...rules.matchAll(new RegExp(pattern.source, "g"))].map(m => Number(m[1]));
  expect(found).toHaveLength(1);
  return found[0];
};

const props = (schema: any): Record<string, any> => schema.properties;
// The object branch of interactive_context, whose other branch is null.
const interactiveContext = (props(contextSchema).interactive_context.anyOf as any[]).find(b => b.type === "object");
const target = props(props(contextSchema).trigger).target;

describe("firestore.rules caps on an interactive doc", () => {
  const idCap = () => cap(/function chatIdOk\(v\) \{\s*return v is string && v\.size\(\) > 0 && v\.size\(\) <= (\d+);/);

  it("checks the doc's targetId and interactive.interactiveId as ids", () => {
    expect(rules).toContain("chatIdOk(d.targetId)");
    expect(rules).toContain("chatIdOk(m.interactiveId)");
  });

  it("caps targetId at the context's trigger target_id", () => {
    expect(idCap()).toBe(props(target).target_id.maxLength);
  });

  it("caps interactiveId at the context's interactive_id, in the trigger and in interactive_context", () => {
    expect(idCap()).toBe(props(target).interactive_id.maxLength);
    expect(idCap()).toBe(props(interactiveContext).interactive_id.maxLength);
  });

  it("caps the basis's stateEpoch and stateCursor at the context's state_epoch and state_cursor", () => {
    const basis = props(props(interactiveContext).basis);
    expect(cap(/b\.stateEpoch\.size\(\) <= (\d+)/)).toBe(basis.state_epoch.maxLength);
    expect(cap(/b\.stateCursor\.size\(\) <= (\d+)/)).toBe(basis.state_cursor.maxLength);
  });
});

describe("firestore.rules caps on an interactive map's actionsJson", () => {
  it("caps actionsJson at MAX_ACTIONS_JSON", () => {
    expect(cap(/m\.actionsJson\.size\(\) <= (\d+)/)).toBe(MAX_ACTIONS_JSON);
  });
});

describe("firestore.rules caps on an answer doc", () => {
  it("caps answerText where the backend cuts an answer", () => {
    expect(cap(/d\.answerText\.size\(\) <= (\d+)/)).toBe(ANSWER_TEXT_MAX);
  });
});
