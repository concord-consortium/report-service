import { PermanentUnitError } from "../permanent-error";

// The session's pinned catalog (GET /v1/activity-player/sessions/{id}/catalog), as far as turns read it.
export interface ApCatalogPage {
  page_id: string;
  task_ids: string[];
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
  registry: {
    registry_version: string;
    policy_ref: string;
    activities: ApCatalogActivity[];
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
