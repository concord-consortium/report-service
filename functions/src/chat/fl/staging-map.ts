// ForeverLearning's catalog lists only the production Wildfire IDs. A turn from Concord's staging copies
// of those sequences is sent with the production IDs, looked up in ForeverLearning's staging ID map
// (functions/fl-staging-id-map.json). The map is seeded into the dev project's config/flStagingIdMap
// only: production has no map doc, so its turns are never translated.
import * as admin from "firebase-admin";

import { PermanentUnitError } from "../permanent-error";

export const STAGING_MAP_PATH = "config/flStagingIdMap";
export const STAGING_MAP_CACHE_MS = 60 * 1000;
// The one project the seed script writes the map to.
export const STAGING_MAP_PROJECT = "report-service-dev";

export interface StagingMapPage {
  staging_page_id: string;
  page_id: string;
  // staging task ID to catalog task ID
  task_ids: Record<string, string>;
}

export interface StagingMapActivity {
  staging_activity_id: string;
  staging_sequence_id: string;
  staging_lesson_id: string;
  activity_id: string;
  sequence_id: string;
  lesson_id: string;
  content_sha256: string;
  pages: StagingMapPage[];
}

export interface StagingIdMap {
  sequences: Array<{ staging_sequence_id: string; sequence_id: string }>;
  activities: StagingMapActivity[];
}

// A turn's place as the Activity Player names it, and as the catalog knows it.
export interface TurnPlace {
  lessonId: string;
  activityId: string;
  pageId: string;
  // the sequence the turn's activityUrl names, if any
  sequenceId?: string;
}

export interface CatalogIds extends TurnPlace {
  taskId: string;
  // set only for a translated place: the map's hash, which the catalog's must equal
  contentSha256?: string;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch (e) {
    return undefined;
  }
};

// The map's activity and page for a place it translates, or undefined for one sent as it is.
function translated(map: StagingIdMap | undefined, place: TurnPlace) {
  const activity = map?.activities.find(a => a.staging_lesson_id === place.lessonId
    && a.staging_activity_id === place.activityId);
  if (!map || !activity || hostOf(activity.staging_lesson_id) === hostOf(activity.lesson_id)) {
    return undefined;
  }
  return { map, activity, page: activity.pages.find(p => p.staging_page_id === place.pageId) };
}

// The catalog's IDs for a turn's place. A place is translated only when the map lists its lesson on a
// host other than the catalog's, so a lesson already on the catalog's host is sent as it is, map or
// no map. A page of a listed lesson that the map does not list (a survey, hidden, completion or empty
// page) is refused as CATALOG_MISMATCH, as an unlisted production page is.
export function catalogIds(map: StagingIdMap | undefined, place: TurnPlace): CatalogIds {
  const found = translated(map, place);
  if (!found) {
    return { ...place, taskId: `page:${place.pageId}` };
  }
  const { activity, page } = found;
  const taskId = page?.task_ids[`page:${place.pageId}`];
  if (!page || taskId === undefined) {
    throw new PermanentUnitError(`staging activity ${place.activityId} page ${place.pageId} is not in the staging ID map`,
      "CATALOG_MISMATCH");
  }
  const sequence = found.map.sequences.find(s => s.staging_sequence_id === place.sequenceId);
  return {
    lessonId: activity.lesson_id,
    activityId: activity.activity_id,
    pageId: page.page_id,
    sequenceId: sequence ? sequence.sequence_id : place.sequenceId,
    taskId,
    contentSha256: activity.content_sha256,
  };
}

// The catalog's task id for a task on a turn's page: translated through the page's task_ids for a
// translated place, the same otherwise; undefined for a translated page or task the map lacks.
export function catalogTaskId(map: StagingIdMap | undefined, place: TurnPlace, stagingTaskId: string): string | undefined {
  const found = translated(map, place);
  if (!found) {
    return stagingTaskId;
  }
  const page = found.page;
  return page && Object.prototype.hasOwnProperty.call(page.task_ids, stagingTaskId) ? page.task_ids[stagingTaskId] : undefined;
}

// One read of the map doc per loader per STAGING_MAP_CACHE_MS, so a re-seed reaches every instance
// within a minute with no deploy. A doc with no activities list is no map.
export function createStagingMapLoader(
  read: () => Promise<any>,
  opts: { ttlMs?: number; now?: () => number } = {}
): () => Promise<StagingIdMap | undefined> {
  const ttlMs = opts.ttlMs ?? STAGING_MAP_CACHE_MS;
  const now = opts.now ?? Date.now;
  let cached: { map: StagingIdMap | undefined; at: number } | undefined;
  return async () => {
    if (cached && now() - cached.at < ttlMs) {
      return cached.map;
    }
    const doc = await read();
    const map = Array.isArray(doc?.activities) && Array.isArray(doc?.sequences) ? doc as StagingIdMap : undefined;
    cached = { map, at: now() };
    return map;
  };
}

export const firestoreStagingMapReader = (db: admin.firestore.Firestore) =>
  async () => (await db.doc(STAGING_MAP_PATH).get()).data();

// The loader the deployed functions share, built on first use so firebase-admin is initialized.
export function defaultStagingMapLoader(): () => Promise<StagingIdMap | undefined> {
  let loader: (() => Promise<StagingIdMap | undefined>) | undefined;
  return () => {
    if (!loader) {
      loader = createStagingMapLoader(firestoreStagingMapReader(admin.firestore()));
    }
    return loader();
  };
}
