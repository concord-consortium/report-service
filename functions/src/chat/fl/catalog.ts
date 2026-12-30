import * as admin from "firebase-admin";

import { PermanentUnitError } from "../permanent-error";
import { FL_CATALOG_TTL_MS } from "./constants";

// The session's pinned catalog (GET /v1/activity-player/sessions/{id}/catalog), as far as turns read it.
export interface ApCatalogPage {
  page_id: string;
  task_ids: string[];
  model_urls?: string[];    // the setups of the page's models, the only model_url values admitted
  target_ids?: string[];    // the page's advertised guidance targets
  operations?: string[];    // the directive ops the page allows
}

export interface ApCatalogActivity {
  activity_id: string;
  sequence_ids: string[];
  content_sha256: string;
  pages: ApCatalogPage[];
}

export interface ApCatalog {
  session_id?: string;
  // what the session takes from ap-learn-setting-changes-v1 on; absent from a catalog answer saved before that release
  accepts?: unknown;
  registry: {
    registry_version: string;
    policy_ref: string;
    activities: ApCatalogActivity[];
  };
}

// Which optional context parts a session takes, read from its catalog answer's accepts.
export interface Accepts {
  // whether the catalog answer carries an accepts list at all (one saved before ap-learn-setting-changes-v1 does not)
  listed: boolean;
  unsavedAnswers: boolean;
  settings: boolean;
  actions: boolean;
  targetIds: boolean;
}

export const ACCEPTS_NONE: Accepts = { listed: false, unsavedAnswers: false, settings: false, actions: false, targetIds: false };

export function acceptsOf(catalog: ApCatalog): Accepts {
  // a present accepts that is not a list says no to everything rather than falling back to the release list
  const listed = catalog.accepts !== undefined;
  const list: unknown[] = Array.isArray(catalog.accepts) ? catalog.accepts : [];
  return {
    listed, unsavedAnswers: list.includes("unsaved_answers"),
    settings: list.includes("settings"), actions: list.includes("actions"), targetIds: list.includes("target_ids"),
  };
}

export interface CatalogPlace {
  activity: ApCatalogActivity;
  page: ApCatalogPage;
  taskId: string;
}

// The pinned catalog's activity, page and task for a turn; a PermanentUnitError CATALOG_MISMATCH
// when any is missing, or the activity lists no sequence, since ForeverLearning refuses a context it
// does not list and the packet requires a sequence.
export function catalogPlace(catalog: ApCatalog, activityId: string, pageId: string,
                             taskId = `page:${pageId}`): CatalogPlace {
  const activity = catalog.registry.activities.find(a => a?.activity_id === activityId);
  const page = Array.isArray(activity?.pages) ? activity!.pages.find(p => p?.page_id === pageId) : undefined;
  if (!activity || !page || !Array.isArray(page.task_ids) || !page.task_ids.includes(taskId)
      || !Array.isArray(activity.sequence_ids) || activity.sequence_ids.length === 0) {
    throw new PermanentUnitError(`activity ${activityId} page ${pageId} is not in catalog ${catalog.registry.registry_version}`,
      "CATALOG_MISMATCH");
  }
  return { activity, page, taskId };
}

const CACHE_LIMIT = 50;
const cache = new Map<string, ApCatalog>();

// A pinned catalog never changes for its session, so each is read once per instance.
export async function cachedCatalog(sessionId: string, read: () => Promise<ApCatalog>): Promise<ApCatalog> {
  const hit = cache.get(sessionId);
  if (hit) {
    return hit;
  }
  const catalog = await read();
  if (cache.size >= CACHE_LIMIT) {
    cache.delete(cache.keys().next().value);
  }
  cache.set(sessionId, catalog);
  return catalog;
}

export const clearCatalogCache = () => cache.clear();

export const SESSION_CATALOGS = "sessionCatalogs";

const parseKept = (json: unknown): ApCatalog | undefined => {
  if (typeof json !== "string") {
    return undefined;
  }
  try {
    const catalog = JSON.parse(json);
    return Array.isArray(catalog?.registry?.activities) ? catalog : undefined;
  } catch (e) {
    return undefined;
  }
};

// The session's catalog, kept once read in a doc of its own under the learner class doc (as JSON, which
// may nest arrays), so an instance with nothing cached reads it there before asking ForeverLearning.
export function keptCatalog(classRef: admin.firestore.DocumentReference, sessionId: string,
                            read: () => Promise<ApCatalog>): Promise<ApCatalog> {
  return cachedCatalog(sessionId, async () => {
    const ref = classRef.collection(SESSION_CATALOGS).doc(sessionId);
    const kept = parseKept(await ref.get().then(snap => snap.get("catalog"), () => undefined));
    if (kept) {
      return kept;
    }
    const catalog = await read();
    await ref.set({ catalog: JSON.stringify(catalog), expireAt: admin.firestore.Timestamp.fromMillis(Date.now() + FL_CATALOG_TTL_MS) })
      .catch(e => console.warn(`[fl] catalog of session ${sessionId} not kept: ${e?.message ?? e}`));
    return catalog;
  });
}
