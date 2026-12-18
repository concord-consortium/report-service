import {
  cutText, feedbackItems, flattenContext, FEEDBACK_ITEMS_KEY, MAX_FEEDBACK_TEXT, MAX_SNAPSHOT_STRING, parseContext,
} from "./interactive-context";

const codePoints = (s: string) => Array.from(s).length;
const hasLoneSurrogate = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

describe("parseContext", () => {
  it("gives the object for a JSON object string", () => {
    expect(parseContext('{"a":1}')).toEqual({ a: 1 });
  });

  it.each([
    ["undefined", undefined], ["a number", 3], ["text that is not JSON", "not json"],
    ["a JSON array", "[1]"], ["JSON null", "null"],
  ] as Array<[string, unknown]>)("gives undefined for %s", (_label, input) => {
    expect(parseContext(input)).toBeUndefined();
  });
});

describe("flattenContext", () => {
  it("keeps a __proto__ key as an ordinary key", () => {
    const { snapshot } = flattenContext(parseContext('{"__proto__": 1, "a": 2}'));
    expect(Object.keys(snapshot)).toEqual(["__proto__", "a"]);
    expect(Object.getOwnPropertyDescriptor(snapshot, "__proto__")?.value).toBe(1);
    expect(Object.getPrototypeOf(snapshot)).toBe(Object.prototype);
  });

  it("indexes arrays inside arrays", () => {
    const { snapshot } = flattenContext(parseContext('{"a": [[1, 2], [3]]}'));
    expect(snapshot).toEqual({ "a.0.0": 1, "a.0.1": 2, "a.1.0": 3 });
  });

  it("flattens a Hazbot-style context and leaves its feedback items out", () => {
    const context = { hazbot: { ruleSetId: "23", categoryId: 1 }, [FEEDBACK_ITEMS_KEY]: ["Try a lower wind speed."] };
    const result = flattenContext(context);
    expect(result.snapshot).toEqual({ "hazbot.categoryId": 1, "hazbot.ruleSetId": "23" });
    expect(Object.keys(result.snapshot)).toEqual(["hazbot.categoryId", "hazbot.ruleSetId"]);
    expect(result.dropped).toBe(0);
  });

  it("keeps exactly 12 values with none dropped, and drops the 13th", () => {
    const values = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${String(i).padStart(2, "0")}`, i]));
    const twelve = flattenContext(values(12));
    expect(Object.keys(twelve.snapshot)).toHaveLength(12);
    expect(twelve.dropped).toBe(0);
    const thirteen = flattenContext(values(13));
    expect(Object.keys(thirteen.snapshot)).toEqual(Object.keys(twelve.snapshot));
    expect(thirteen.dropped).toBe(1);
  });

  it("gives indexed paths for a list of maps", () => {
    const { snapshot } = flattenContext({ zones: [{ vegetation: "grass" }, { vegetation: "shrub" }] });
    expect(snapshot["zones.1.vegetation"]).toBe("shrub");
    expect(snapshot["zones.0.vegetation"]).toBe("grass");
  });

  it("normalizes leaf values", () => {
    const emoji = "🔥".repeat(70);
    const { snapshot } = flattenContext({
      empty: "", long: "x".repeat(65), emoji, flag: true, none: null, nan: NaN, inf: Infinity, map: {}, list: [], date: new Date(0),
    });
    expect(snapshot.empty).toBeNull();
    expect(snapshot.long).toBe("x".repeat(63) + "…");
    expect(codePoints(snapshot.long as string)).toBe(MAX_SNAPSHOT_STRING);
    expect(codePoints(snapshot.emoji as string)).toBe(MAX_SNAPSHOT_STRING);
    expect(hasLoneSurrogate(snapshot.emoji as string)).toBe(false);
    expect(snapshot.flag).toBe(true);
    expect(snapshot.none).toBeNull();
    expect(snapshot.nan).toBeNull();
    expect(snapshot.inf).toBeNull();
    expect(Object.keys(snapshot).sort()).toEqual(["emoji", "empty", "flag", "inf", "long", "nan", "none"]);
  });

  it("skips and counts a path over 64 characters", () => {
    const result = flattenContext({ ["p".repeat(65)]: 1, ["q".repeat(64)]: 2, ["🔥".repeat(40)]: 3 });
    expect(result.snapshot).toEqual({ ["q".repeat(64)]: 2, ["🔥".repeat(40)]: 3 });
    expect(result.dropped).toBe(1);
  });

  it("keeps the shallowest values first, then by path", () => {
    const deep: Record<string, number> = {};
    for (let i = 0; i < 13; i++) {
      deep[`v${String(i).padStart(2, "0")}`] = i;
    }
    const result = flattenContext({ deep, top: 1 });
    expect(Object.keys(result.snapshot)).toHaveLength(12);
    expect(result.snapshot.top).toBe(1);
    expect(result.snapshot["deep.v11"]).toBeUndefined();
    expect(result.snapshot["deep.v12"]).toBeUndefined();
    expect(result.snapshot["deep.v10"]).toBe(10);
    expect(result.dropped).toBe(2);
  });

  it("does not depend on the order keys arrive in", () => {
    const a = flattenContext({ a: { b: 1, a: 2 }, c: 3 }).snapshot;
    const b = flattenContext({ c: 3, a: { a: 2, b: 1 } }).snapshot;
    expect(a).toEqual(b);
    expect(Object.keys(a)).toEqual(Object.keys(b));
  });

  it("keeps the shallower of two leaves with the same path", () => {
    const result = flattenContext({ "f.g": 1, f: { g: 2 } });
    expect(result.snapshot).toEqual({ "f.g": 1 });
  });

  it("picks the same winner when two paths at one depth join to the same key", () => {
    const a = flattenContext({ "a.b": { c: 1 }, a: { "b.c": 2 } }).snapshot;
    const b = flattenContext({ a: { "b.c": 2 }, "a.b": { c: 1 } }).snapshot;
    expect(a).toEqual(b);
    expect(Object.keys(a)).toEqual(["a.b.c"]);
    expect(a["a.b.c"]).toBe(2);
  });

  it("keeps a 64-character path made of 65 empty keys", () => {
    let context: unknown = 1;
    for (let i = 0; i < 65; i++) {
      context = { "": context };
    }
    expect(flattenContext(context)).toEqual({ snapshot: { [".".repeat(64)]: 1 }, dropped: 0 });
  });

  it("counts a leaf nested 8,000 arrays deep as dropped without overflowing the stack", () => {
    const context = parseContext('{"a":' + "[".repeat(8000) + "1" + "]".repeat(8000) + "}");
    expect(flattenContext(context)).toEqual({ snapshot: {}, dropped: 1 });
  });

  it("never includes the feedback items", () => {
    expect(flattenContext({ [FEEDBACK_ITEMS_KEY]: ["a", "b"], x: 1 })).toEqual({ snapshot: { x: 1 }, dropped: 0 });
  });

  it("gives an empty snapshot for a value that is not a map", () => {
    expect(flattenContext([1, 2])).toEqual({ snapshot: {}, dropped: 0 });
  });
});

describe("cutText", () => {
  it("keeps a string at the limit whole", () => {
    expect(cutText("abc", 3)).toBe("abc");
  });
});

describe("feedbackItems", () => {
  it("turns strings into items in the interactive's order", () => {
    expect(feedbackItems({ [FEEDBACK_ITEMS_KEY]: ["first", "second"] })).toEqual([
      { source: "interactive", text: "first", run_id: null, rule_id: null },
      { source: "interactive", text: "second", run_id: null, rule_id: null },
    ]);
  });

  it("skips a map with text, a number, an empty string and null", () => {
    const items = feedbackItems({ [FEEDBACK_ITEMS_KEY]: [{ text: "x" }, 3, "", null, "kept"] });
    expect(items.map(i => i.text)).toEqual(["kept"]);
  });

  it("keeps at most four", () => {
    const items = feedbackItems({ [FEEDBACK_ITEMS_KEY]: ["", 3, "1", "2", "3", "4", "5"] });
    expect(items.map(i => i.text)).toEqual(["1", "2", "3", "4"]);
  });

  it("cuts a 600-character text to 512 and keeps a 162-character one whole", () => {
    const [long, short] = feedbackItems({ [FEEDBACK_ITEMS_KEY]: ["y".repeat(600), "z".repeat(162)] });
    expect(codePoints(long.text)).toBe(MAX_FEEDBACK_TEXT);
    expect(short.text).toBe("z".repeat(162));
  });

  it("gives nothing when the reserved key is not a list, or there is no context", () => {
    expect(feedbackItems({ [FEEDBACK_ITEMS_KEY]: "a string" })).toEqual([]);
    expect(feedbackItems(undefined)).toEqual([]);
    expect(feedbackItems(parseContext("not json"))).toEqual([]);
  });
});
