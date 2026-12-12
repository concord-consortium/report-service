import { PermanentUnitError } from "./permanent-error";
import { getVisiblePages } from "./page-walk";
import { Activity, Page } from "./types";

// Locate a turn's page within the fetched activity by its stable id. A miss means the page was hidden
// or removed since the client loaded it: a PermanentUnitError, since every retry fails the same way,
// rather than silently grounding the tutor on the wrong page.
export function findPage(activity: Activity, pageKey: string): Page {
  const found = getVisiblePages(activity).find(p => String(p.id) === String(pageKey));
  if (!found) {
    throw new PermanentUnitError(`no visible page matches pageId ${pageKey}`, "PAGE_NOT_FOUND");
  }
  return found;
}
