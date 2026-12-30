import { MAX_ACTIONS, MAX_SETTINGS, capabilitiesOf } from "./declarations";
import { exampleDeclarations, settingChangesExample } from "./test-activity";

const example = settingChangesExample("place-spark").context.interactive_context;
const withoutUnit = ({ unit: _u, ...e }: any) => e;

const setting = (name: string, value: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  name, label: name, kind: "setting", parameters: { type: "object", properties: { value } }, ...over,
});
const command = (name: string, properties: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({
  name, label: name, kind: "command", parameters: { type: "object", properties }, ...over,
});
const BOTH = { settings: true, actions: true };
const of = (declarations: unknown[], snapshot: Record<string, any> = {}, take = BOTH) =>
  capabilitiesOf(JSON.stringify(declarations), snapshot, take);

describe("capabilitiesOf", () => {
  it("passes over, without a word, a declaration of a list the session does not take", () => {
    const declarations = [command("wind"), setting("wind", { type: "boolean" }), command("bad", { b: { type: "boolean" } })];
    expect(of(declarations, { wind: true }, { settings: true, actions: false }))
      .toEqual({ settings: [{ target_id: "wind", label: "wind", kind: "toggle" }], actions: [], left: [] });
    expect(of([setting("s", { type: "boolean" }), command("a")], {}, { settings: false, actions: true }))
      .toEqual({ settings: [], actions: [{ target_id: "a", label: "a", kind: "none" }], left: [] });
    expect(of([{ name: "x" }, setting("s", { type: "boolean" })], {}, { settings: false, actions: false }))
      .toEqual({ settings: [], actions: [], left: [] });
  });

  it("turns the contract example's declarations back into its settings and actions, but for unit", () => {
    const out = capabilitiesOf(JSON.stringify(exampleDeclarations(example)), example.snapshot, BOTH);
    expect(out.settings).toEqual(example.capabilities.settings.map(withoutUnit));
    expect(out.actions).toEqual(example.capabilities.actions.map(withoutUnit));
    expect(out.left).toEqual([]);
  });

  it("turns an integer range into a number with step 1", () => {
    expect(of([setting("w", { type: "integer", minimum: 0, maximum: 30 })], { w: 0 }).settings)
      .toEqual([{ target_id: "w", label: "w", kind: "number", min: 0, max: 30, step: 1 }]);
  });

  it("turns a number range into a number with no step", () => {
    expect(of([setting("w", { type: "number", minimum: 0.5, maximum: 2.25 })], { w: 1 }).settings)
      .toEqual([{ target_id: "w", label: "w", kind: "number", min: 0.5, max: 2.25 }]);
  });

  it("turns a list of strings into a choice", () => {
    expect(of([setting("t", { type: "string", enum: ["Plains", "Hills"] })], { t: "Plains" }).settings)
      .toEqual([{ target_id: "t", label: "t", kind: "choice", values: ["Plains", "Hills"] }]);
  });

  it("turns a boolean into a toggle setting", () => {
    expect(of([setting("b", { type: "boolean" })], { b: true }).settings)
      .toEqual([{ target_id: "b", label: "b", kind: "toggle" }]);
  });

  it("turns no parameter into an action of kind none, and a zone range into a number action", () => {
    expect(of([command("start"), command("placeSpark", { zone: { type: "integer", minimum: 1, maximum: 2 } })]).actions)
      .toEqual([
        { target_id: "start", label: "start", kind: "none" },
        { target_id: "placeSpark", label: "placeSpark", kind: "number", min: 1, max: 2, step: 1 },
      ]);
  });

  it("turns an object schema with no properties into an action of kind none, but no setting", () => {
    const out = of([
      { ...command("start"), parameters: { type: "object" } }, { ...setting("s", { type: "boolean" }), parameters: { type: "object" } },
      { ...command("bad"), parameters: "none" },
    ], { s: true });
    expect(out.actions).toEqual([{ target_id: "start", label: "start", kind: "none" }]);
    expect(out.left).toEqual(['"s": parameters', '"bad": parameters']);
  });

  it("sends kind setting as a setting and kind command as an action, and neither without one", () => {
    const out = of([
      setting("s", { type: "boolean" }), command("c"), command("k", {}, { kind: undefined }), command("o", {}, { kind: "other" }),
    ], { s: false });
    expect(out.settings.map(e => e.target_id)).toEqual(["s"]);
    expect(out.actions.map(e => e.target_id)).toEqual(["c"]);
    expect(out.left).toEqual(['"k": no kind', '"o": no kind']);
  });

  it("leaves out a setting with no value in the snapshot", () => {
    const out = of([setting("w", { type: "boolean" })], { other: 1 });
    expect(out.settings).toEqual([]);
    expect(out.left).toEqual(['"w": no value in the snapshot']);
  });

  it("leaves out a setting with no parameter and an action with a boolean", () => {
    const out = of([command("s", {}, { kind: "setting" }), command("a", { on: { type: "boolean" } })], { s: 1 });
    expect(out.settings).toEqual([]);
    expect(out.actions).toEqual([]);
    expect(out.left).toEqual(['"s": parameters', '"a": parameters']);
  });

  it("leaves out each shape the contract does not take, naming it", () => {
    const snapshot = Object.fromEntries(["two", "any", "big", "dec", "many", "lab", "desc", "dup"].map(k => [k, 0]));
    const out = of([
      { ...setting("two", { type: "boolean" }), parameters: { properties: { a: { type: "boolean" }, b: { type: "boolean" } } } },
      setting("any", { anyOf: [{ type: "integer" }] }),
      setting("big", { type: "integer", minimum: 0, maximum: 1_000_001 }),
      setting("dec", { type: "number", minimum: 0, maximum: 1.1234567 }),
      setting("many", { type: "string", enum: Array.from({ length: 17 }, (_, i) => `v${i}`) }),
      setting("lab", { type: "boolean" }, { label: "x".repeat(65) }),
      setting("desc", { type: "boolean" }, { description: "x".repeat(301) }),
      setting("dup", { type: "boolean" }),
      command("dup"),
    ], snapshot);
    expect(out.settings.map(e => e.target_id)).toEqual(["dup"]);
    expect(out.actions).toEqual([]);
    expect(out.left).toEqual([
      '"two": parameters', '"any": parameters', '"big": parameters', '"dec": parameters', '"many": parameters',
      '"lab": label or description', '"desc": label or description', '"dup": id',
    ]);
  });

  it("counts a label's and a choice value's length in code points, as the schema does", () => {
    const wide = "\u{1F525}".repeat(64);
    const out = of([
      setting("at", { type: "string", enum: [wide] }, { label: wide }),
      setting("over", { type: "boolean" }, { label: wide + "\u{1F525}" }),
    ], { at: wide, over: true });
    expect(out.settings).toEqual([{ target_id: "at", label: wide, kind: "choice", values: [wide] }]);
    expect(out.left).toEqual(['"over": label or description']);
  });

  it("leaves out a declaration whose name is not a string without reading the name as text", () => {
    const out = of([
      command("x", {}, { name: { toString: null } }),
      setting("y", { type: "boolean" }, { name: 7 }),
      { kind: "command", label: "no name", parameters: { type: "object" } },
    ]);
    expect(out.actions).toEqual([]);
    expect(out.settings).toEqual([]);
    expect(out.left).toEqual(Array(3).fill("a declaration with no string name: id"));
  });

  it("keeps the first 12 settings and 8 actions in order", () => {
    const names = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
    const settings = names("s", 13);
    const actions = names("a", 9);
    const out = of([...settings.map(n => setting(n, { type: "boolean" })), ...actions.map(n => command(n))],
      Object.fromEntries(settings.map(n => [n, true])));
    expect(out.settings.map(e => e.target_id)).toEqual(settings.slice(0, 12));
    expect(out.actions.map(e => e.target_id)).toEqual(actions.slice(0, 8));
    expect(out.left).toEqual(['"s12": over the limit', '"a8": over the limit']);
  });

  it.each<[string, unknown]>([["missing", undefined], ["malformed", "[{"], ["not a list", JSON.stringify({ name: "x" })]])(
    "reads nothing from a %s actionsJson", (_label, json) => {
      expect(capabilitiesOf(json, {}, BOTH)).toEqual({ settings: [], actions: [], left: [] });
    });

  it("takes the schema's limits: 12 settings and 8 actions", () => {
    expect(MAX_SETTINGS).toBe(12);
    expect(MAX_ACTIONS).toBe(8);
  });
});
