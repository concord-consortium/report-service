import { ASSISTANT_VIEWS, AssistantConfigDoc, AssistantEntry, AssistantView } from "./assistants";
import { AUTHORING_HOSTS, getActivityResource } from "./fetch-activity";
import { activityKey, normalizeResourceUrl } from "./normalize";
import { getVisiblePages } from "./page-walk";
import { KNOWN_PROVIDER_IDS } from "./provider-ids";
import { Activity } from "./types";

export type FetchJson = (url: string) => Promise<any>;

export interface SeedInput {
  id: string; enabled: boolean; provider: string; activityUrls: string[]; sequenceUrls: string[];
  intro: string | null; view: AssistantView; studentCanChooseView: boolean; forwardLogsWhileClosed: boolean;
  pageIds?: number[]; eventTurns?: boolean; uploadInteractiveLogs?: boolean; uploadInteractiveState?: boolean;
}

const OPTIONAL_BOOLEAN_KEYS = ["eventTurns", "uploadInteractiveLogs", "uploadInteractiveState"];
const SEED_KEYS = [
  "id", "enabled", "provider", "activityUrls", "sequenceUrls", "intro", "view",
  "studentCanChooseView", "forwardLogsWhileClosed", "pageIds", ...OPTIONAL_BOOLEAN_KEYS,
];
const BOOLEAN_KEYS = ["enabled", "studentCanChooseView", "forwardLogsWhileClosed"];

interface Expanded {
  entry: AssistantEntry;
  keys: string[];
  visiblePageIds: Set<number>;
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(s => typeof s === "string");

// An empty list means the shape is valid and the URLs can be expanded.
function shapeProblems(raw: any, label: string): string[] {
  const problems: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return [`${label}: not an object`];
  }
  for (const key of Object.keys(raw)) {
    if (!SEED_KEYS.includes(key)) {
      problems.push(`${label}: unknown key "${key}"`);
    }
  }
  if (typeof raw.id !== "string" || raw.id === "") {
    problems.push(`${label}: id must be a non-empty string`);
  }
  for (const key of BOOLEAN_KEYS) {
    if (typeof raw[key] !== "boolean") {
      problems.push(`${label}: ${key} must be a boolean`);
    }
  }
  for (const key of OPTIONAL_BOOLEAN_KEYS) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") {
      problems.push(`${label}: ${key} must be a boolean when present`);
    }
  }
  if (!(KNOWN_PROVIDER_IDS as readonly unknown[]).includes(raw.provider)) {
    problems.push(`${label}: provider must be one of ${KNOWN_PROVIDER_IDS.join(", ")}`);
  }
  if (!(ASSISTANT_VIEWS as readonly unknown[]).includes(raw.view)) {
    problems.push(`${label}: view must be one of ${ASSISTANT_VIEWS.join(", ")}`);
  }
  if (raw.intro !== null && typeof raw.intro !== "string") {
    problems.push(`${label}: intro must be a string or null`);
  }
  if (raw.pageIds !== undefined &&
      !(Array.isArray(raw.pageIds) && raw.pageIds.length > 0 && raw.pageIds.every(Number.isInteger))) {
    problems.push(`${label}: pageIds must be a non-empty array of integers when present`);
  }
  for (const [key, type, noun] of [["activityUrls", "activities", "activity"], ["sequenceUrls", "sequences", "sequence"]]) {
    if (!isStringArray(raw[key])) {
      problems.push(`${label}: ${key} must be an array of strings`);
      continue;
    }
    for (const url of raw[key]) {
      const normalized = normalizeResourceUrl(url);
      const [host, kind] = normalized?.split("/") ?? [];
      if (!normalized || kind !== type) {
        problems.push(`${label}: ${key} entry ${url} is not an authoring ${noun} URL`);
      } else if (!AUTHORING_HOSTS.includes(host)) {
        problems.push(`${label}: ${key} entry ${url} is not on an allowed authoring host`);
      }
    }
  }
  return problems;
}

const visibleIds = (activity: Activity) => getVisiblePages(activity).map(p => Number(p.id));

async function expand(input: SeedInput, fetchJson: FetchJson): Promise<Expanded> {
  const keys: string[] = [];
  const visiblePageIds = new Set<number>();
  for (const url of input.sequenceUrls) {
    const key = normalizeResourceUrl(url) as string;
    const [host, , id] = key.split("/");
    keys.push(key);
    const sequence = await fetchJson(`https://${host}/api/v1/sequences/${id}.json`);
    if (!Array.isArray(sequence?.activities)) {
      throw new Error(`sequence ${url} has no activities list`);
    }
    for (const activity of sequence.activities) {
      keys.push(activityKey(host, activity.id));
      visibleIds({ pages: activity.pages ?? [] } as Activity).forEach(p => visiblePageIds.add(p));
    }
  }
  for (const url of input.activityUrls) {
    const key = normalizeResourceUrl(url) as string;
    const [host, , id] = key.split("/");
    keys.push(key);
    const activity = await getActivityResource(`https://${host}/api/v1/activities/${id}.json`);
    visibleIds(activity).forEach(p => visiblePageIds.add(p));
  }
  const { activityUrls, sequenceUrls, ...entry } = input;
  return { entry, keys, visiblePageIds };
}

// Validates the project's entries, expands sequences on their own authoring host, and returns the
// doc to write. Throws one Error listing every problem, so nothing is written from a bad file.
export async function buildAssistantConfig(entries: unknown, fetchJson: FetchJson): Promise<AssistantConfigDoc> {
  if (!Array.isArray(entries)) {
    throw new Error("the project's entries must be an array");
  }
  const problems: string[] = [];
  const seenIds = new Set<string>();
  entries.forEach((raw, i) => {
    const label = typeof raw?.id === "string" && raw.id !== "" ? raw.id : `entry ${i}`;
    problems.push(...shapeProblems(raw, label));
    if (typeof raw?.id === "string") {
      if (seenIds.has(raw.id)) {
        problems.push(`${label}: id is used by more than one entry`);
      }
      seenIds.add(raw.id);
    }
  });
  if (problems.length) {
    throw new Error(problems.join("\n"));
  }

  const expanded: Expanded[] = [];
  for (const input of entries as SeedInput[]) {
    try {
      expanded.push(await expand(input, fetchJson));
    } catch (e) {
      problems.push(`${input.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const owner = new Map<string, string>();
  for (const { entry, keys, visiblePageIds } of expanded) {
    for (const pageId of entry.pageIds ?? []) {
      if (!visiblePageIds.has(pageId)) {
        problems.push(`${entry.id}: page ${pageId} is not a visible page of the entry's activities`);
      }
    }
    if (!entry.enabled) {
      continue;
    }
    for (const key of keys) {
      const other = owner.get(key);
      if (other && other !== entry.id) {
        problems.push(`${entry.id}: ${key} already belongs to ${other}`);
      }
      owner.set(key, entry.id);
    }
  }
  if (problems.length) {
    throw new Error(problems.join("\n"));
  }

  return {
    assistants: expanded.map(e => e.entry),
    resources: [...owner].map(([key, assistantId]) => ({ key, assistantId })),
  };
}
