import * as admin from "firebase-admin";

import { activityKey, normalizeResourceUrl } from "./normalize";

// What AP's sidebar shows by default. Display only: the backend never reads it.
export const ASSISTANT_VIEWS = ["sequence", "activity", "page"] as const;
export type AssistantView = typeof ASSISTANT_VIEWS[number];

export interface AssistantEntry {
  id: string;
  enabled: boolean;
  provider: string;
  intro: string | null;
  view: AssistantView;
  studentCanChooseView: boolean;
  forwardLogsWhileClosed: boolean;
  pageIds?: number[];
  // backend-only: turns started by events
  eventTurns?: boolean;
  // backend-only: logs uploaded as Attention signals
  uploadInteractiveLogs?: boolean;
  // the Activity Player forwards saved answers, and the backend uploads them to Attention, when true
  uploadInteractiveState?: boolean;
}

export interface AssistantConfigDoc {
  assistants: AssistantEntry[];
  resources: Array<{ key: string; assistantId: string }>;
  seededAt?: unknown;
  seededFrom?: string;
}

export interface AssistantIndex {
  byKey: Map<string, AssistantEntry>;
}

export const ASSISTANT_CONFIG_PATH = "config/chatAssistants";
export const ASSISTANT_CACHE_MS = 60 * 1000;

// Builds the lookup from the seeded doc. A disabled entry, or a resource naming an unknown entry,
// contributes nothing; a missing doc is an empty index (no assistant matches anything).
export function indexAssistants(doc: AssistantConfigDoc | undefined): AssistantIndex {
  const byId = new Map((doc?.assistants ?? []).filter(a => a?.enabled === true).map(a => [a.id, a]));
  const byKey = new Map<string, AssistantEntry>();
  for (const r of doc?.resources ?? []) {
    const entry = byId.get(r?.assistantId);
    if (entry && typeof r.key === "string") {
      byKey.set(r.key, entry);
    }
  }
  return { byKey };
}

export function matchResource(index: AssistantIndex, resourceUrl: unknown): AssistantEntry | null {
  const key = normalizeResourceUrl(resourceUrl);
  if (!key) {
    return null;
  }
  return index.byKey.get(key) ?? null;
}

export function resolveAssistant(
  index: AssistantIndex, host: string, activityId: string | number
): AssistantEntry | null {
  return index.byKey.get(activityKey(host, activityId)) ?? null;
}

export interface MatchAssistantResponse {
  provider: string;
  intro: string | null;
  view: AssistantView;
  studentCanChooseView: boolean;
  forwardLogsWhileClosed: boolean;
  uploadInteractiveState: boolean;
  pageIds?: number[];
}

// The callable's response carries no entry id, and none of the entry's backend-only settings.
export function assistantSettings(entry: AssistantEntry): MatchAssistantResponse {
  const out: MatchAssistantResponse = {
    provider: entry.provider,
    intro: entry.intro,
    view: entry.view,
    studentCanChooseView: entry.studentCanChooseView,
    forwardLogsWhileClosed: entry.forwardLogsWhileClosed,
    uploadInteractiveState: entry.uploadInteractiveState === true,
  };
  if (entry.pageIds && entry.pageIds.length > 0) {
    out.pageIds = entry.pageIds;
  }
  return out;
}

// One read of the config doc per loader per ASSISTANT_CACHE_MS, so a seed reaches every instance
// within a minute with no deploy.
export function createAssistantLoader(
  read: () => Promise<AssistantConfigDoc | undefined>,
  opts: { ttlMs?: number; now?: () => number } = {}
): () => Promise<AssistantIndex> {
  const ttlMs = opts.ttlMs ?? ASSISTANT_CACHE_MS;
  const now = opts.now ?? Date.now;
  let cached: { index: AssistantIndex; at: number } | undefined;
  return async () => {
    if (cached && now() - cached.at < ttlMs) {
      return cached.index;
    }
    const index = indexAssistants(await read());
    cached = { index, at: now() };
    return index;
  };
}

export function firestoreAssistantReader(db: admin.firestore.Firestore) {
  return async () => (await db.doc(ASSISTANT_CONFIG_PATH).get()).data() as AssistantConfigDoc | undefined;
}

// The loader over this project's config doc, built on first call so a module can create it before
// firebase-admin is initialized.
export function defaultAssistantLoader(): () => Promise<AssistantIndex> {
  let loader: (() => Promise<AssistantIndex>) | undefined;
  return () => {
    if (!loader) {
      loader = createAssistantLoader(firestoreAssistantReader(admin.firestore()));
    }
    return loader();
  };
}
