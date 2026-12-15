// Checks ForeverLearning's staging ID map before scripts/seed-fl-staging-map.js writes it to
// config/flStagingIdMap. The doc is the file as ForeverLearning sent it: a malformed file is refused
// whole, never seeded in part.
import { STAGING_MAP_PROJECT, StagingIdMap } from "./staging-map";

const isId = (v: unknown) => typeof v === "string" && /^\d+$/.test(v);
const isHttpsUrl = (v: unknown) => {
  try {
    return typeof v === "string" && new URL(v).protocol === "https:";
  } catch (e) {
    return false;
  }
};

function problemsOf(file: any): string[] {
  if (typeof file !== "object" || file === null || !Array.isArray(file.sequences) || !Array.isArray(file.activities)
      || file.activities.length === 0) {
    return ["the map needs a sequences list and a non-empty activities list"];
  }
  const problems: string[] = [];
  const sequences = new Map<string, string>();
  file.sequences.forEach((s: any, i: number) => {
    if (!isId(s?.staging_sequence_id) || !isId(s?.sequence_id)) {
      problems.push(`sequences[${i}]: staging_sequence_id and sequence_id must be numeric strings`);
    } else if (sequences.has(s.staging_sequence_id)) {
      problems.push(`sequences[${i}]: staging_sequence_id ${s.staging_sequence_id} is listed twice`);
    } else {
      sequences.set(s.staging_sequence_id, s.sequence_id);
    }
  });
  const activities = new Set<string>();
  file.activities.forEach((a: any, i: number) => {
    const label = `activities[${i}]`;
    for (const key of ["staging_activity_id", "staging_sequence_id", "activity_id", "sequence_id"]) {
      if (!isId(a?.[key])) {
        problems.push(`${label}: ${key} must be a numeric string`);
      }
    }
    const activity = `${a?.staging_lesson_id} ${a?.staging_activity_id}`;
    if (activities.has(activity)) {
      problems.push(`${label}: staging activity ${a?.staging_activity_id} of ${a?.staging_lesson_id} is listed twice`);
    }
    activities.add(activity);
    if (sequences.get(a?.staging_sequence_id) !== a?.sequence_id) {
      problems.push(`${label}: its sequence pair is not in sequences`);
    }
    if (!isHttpsUrl(a?.staging_lesson_id) || !isHttpsUrl(a?.lesson_id)) {
      problems.push(`${label}: staging_lesson_id and lesson_id must be https URLs`);
    } else if (new URL(a.staging_lesson_id).host === new URL(a.lesson_id).host) {
      problems.push(`${label}: staging_lesson_id must be on another host than lesson_id`);
    }
    if (typeof a?.content_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(a.content_sha256)) {
      problems.push(`${label}: content_sha256 must be 64 hex characters`);
    }
    if (!Array.isArray(a?.pages) || a.pages.length === 0) {
      problems.push(`${label}: pages must be a non-empty list`);
      return;
    }
    const pageIds = new Set<string>();
    a.pages.forEach((p: any, j: number) => {
      const pageLabel = `${label}.pages[${j}]`;
      if (!isId(p?.staging_page_id) || !isId(p?.page_id)) {
        problems.push(`${pageLabel}: staging_page_id and page_id must be numeric strings`);
        return;
      }
      if (pageIds.has(p.staging_page_id)) {
        problems.push(`${pageLabel}: staging_page_id ${p.staging_page_id} is listed twice`);
      }
      pageIds.add(p.staging_page_id);
      const tasks = p.task_ids;
      if (typeof tasks !== "object" || tasks === null || Array.isArray(tasks)
          || !Object.values(tasks).every(t => typeof t === "string")) {
        problems.push(`${pageLabel}: task_ids must map task IDs to task IDs`);
      } else if (tasks[`page:${p.staging_page_id}`] !== `page:${p.page_id}`) {
        problems.push(`${pageLabel}: task_ids must map page:${p.staging_page_id} to page:${p.page_id}`);
      }
    });
  });
  return problems;
}

export function buildStagingMapDoc(file: unknown): StagingIdMap {
  const problems = problemsOf(file);
  if (problems.length > 0) {
    throw new Error(`the staging ID map is malformed:\n  ${problems.join("\n  ")}`);
  }
  return file as StagingIdMap;
}

export function checkStagingMapProject(project: string | undefined): void {
  if (project !== STAGING_MAP_PROJECT) {
    throw new Error(`the staging ID map is seeded only into ${STAGING_MAP_PROJECT}, never into ${project ?? "(none)"}`);
  }
}
