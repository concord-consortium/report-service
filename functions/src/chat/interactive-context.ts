// An interactive's free-form AI context turned into ForeverLearning's flat snapshot and feedback items.
// functions/README.md ("Interactive context") states the convention interactives follow.
export const FEEDBACK_ITEMS_KEY = "aiFeedbackItems";
export const MAX_SNAPSHOT_VALUES = 12;
export const MAX_SNAPSHOT_STRING = 64;
export const MAX_SNAPSHOT_PATH = 64;
export const MAX_FEEDBACK_ITEMS = 4;
export const MAX_FEEDBACK_TEXT = 512;
export const DEFAULT_FEEDBACK_SOURCE = "interactive";

export type SnapshotValue = string | number | boolean | null;

export interface FeedbackItem {
  source: string;
  text: string;
  run_id: string | null;
  rule_id: string | null;
}

// The context JSON string an interactive sends; undefined when absent, unparsable or not a JSON object.
export function parseContext(contextJson: unknown): Record<string, unknown> | undefined {
  if (typeof contextJson !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(contextJson);
    return isPlainMap(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export interface Flattened {
  snapshot: Record<string, SnapshotValue>;
  dropped: number;
}

// A string's length in code points, as ForeverLearning's schema counts it.
export const textLength = (text: string): number => Array.from(text).length;

// Cuts by code point, as ForeverLearning's schema counts length, so a surrogate pair is never split.
export function cutText(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) {
    return text;
  }
  return chars.slice(0, max - 1).join("") + "…";
}

function leafValue(value: unknown): SnapshotValue | undefined {
  if (value === null) {
    return null;
  }
  if (typeof value === "string") {
    return value === "" ? null : cutText(value, MAX_SNAPSHOT_STRING);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "boolean") {
    return value;
  }
  return undefined;
}

// JSON objects and Firestore maps arrive as plain objects; anything else (a Date, a Timestamp) does not.
function isPlainMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

interface Leaf {
  path: string[];
  value: SnapshotValue;
}

// Iterative, so a deeply nested context cannot overflow the stack. Each segment after the first adds a ".", so
// a leaf more than MAX_SNAPSHOT_PATH + 1 segments deep is over the path limit: it is counted, not kept.
function collectLeaves(root: Record<string, unknown>, out: Leaf[]): number {
  let tooDeep = 0;
  const stack: Array<{ value: unknown; path: string[] }> = Object.entries(root)
    .filter(([key]) => key !== FEEDBACK_ITEMS_KEY)
    .map(([key, value]) => ({ value, path: [key] }))
    .reverse();
  while (stack.length > 0) {
    const { value, path } = stack.pop()!;
    const children = Array.isArray(value) ? value.map((item, index) => [String(index), item] as const)
      : isPlainMap(value) ? Object.entries(value) : null;
    if (children === null) {
      const leaf = leafValue(value);
      if (leaf !== undefined) {
        if (path.length > MAX_SNAPSHOT_PATH + 1) {
          tooDeep++;
        } else {
          out.push({ path, value: leaf });
        }
      }
      continue;
    }
    for (let i = children.length - 1; i >= 0; i--) {
      const [key, item] = children[i];
      stack.push({ value: item, path: path.length > MAX_SNAPSHOT_PATH + 1 ? path : [...path, key] });
    }
  }
  return tooDeep;
}

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Ranked by depth, path, then segments (two paths can join to one key), so arrival order never matters.
export function flattenContext(context: unknown): Flattened {
  if (!isPlainMap(context)) {
    return { snapshot: {}, dropped: 0 };
  }
  const leaves: Leaf[] = [];
  const tooDeep = collectLeaves(context, leaves);
  const ranked = leaves
    .map(leaf => ({ key: leaf.path.join("."), segments: JSON.stringify(leaf.path), depth: leaf.path.length, value: leaf.value }))
    .filter(leaf => Array.from(leaf.key).length <= MAX_SNAPSHOT_PATH)
    .sort((a, b) => a.depth - b.depth || byCodeUnit(a.key, b.key) || byCodeUnit(a.segments, b.segments));
  // defineProperty and a Set, so a "__proto__" path is an ordinary key rather than a prototype assignment.
  const snapshot: Record<string, SnapshotValue> = {};
  const seen = new Set<string>();
  for (const leaf of ranked) {
    if (seen.size === MAX_SNAPSHOT_VALUES) {
      break;
    }
    if (!seen.has(leaf.key)) {
      seen.add(leaf.key);
      Object.defineProperty(snapshot, leaf.key, { value: leaf.value, enumerable: true, writable: true, configurable: true });
    }
  }
  return { snapshot, dropped: leaves.length - seen.size + tooDeep };
}

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value !== "";

// The reserved key's items, at most MAX_FEEDBACK_ITEMS, in the interactive's order.
export function feedbackItems(context: unknown): FeedbackItem[] {
  const list = isPlainMap(context) ? context[FEEDBACK_ITEMS_KEY] : undefined;
  if (!Array.isArray(list)) {
    return [];
  }
  const items: FeedbackItem[] = [];
  for (const item of list) {
    if (items.length === MAX_FEEDBACK_ITEMS) {
      break;
    }
    if (nonEmptyString(item)) {
      items.push({ source: DEFAULT_FEEDBACK_SOURCE, text: cutText(item, MAX_FEEDBACK_TEXT), run_id: null, rule_id: null });
    }
  }
  return items;
}
