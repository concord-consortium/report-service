import * as fs from "fs";
import * as path from "path";

import { parseActivityResource } from "../fetch-activity";
import { PermanentUnitError } from "../permanent-error";
import { Activity, Page } from "../types";
import { ApCatalog } from "./catalog";
import { StagingIdMap } from "./staging-map";

export const loadActivity = (id: number): Activity => parseActivityResource({
  contentType: "application/json",
  body: fs.readFileSync(path.join(__dirname, "__fixtures__", `activity-${id}.json`), "utf8"),
});

export const pageOf = (activity: Activity, id: number): Page => {
  const page = activity.pages.find(p => p.id === id);
  if (!page) {
    throw new Error(`no page ${id}`);
  }
  return page;
};

// The context packet ForeverLearning's sample corrected chat request carries.
export const contextFixture = (): any => JSON.parse(
  fs.readFileSync(path.join(__dirname, "__fixtures__", "requests", "corrected-chat.json"), "utf8")).context;

export const catalogFixture = (): ApCatalog => JSON.parse(
  fs.readFileSync(path.join(__dirname, "__fixtures__", "probes", "catalog.json"), "utf8"));

// ForeverLearning's staging ID map, as committed.
export const stagingMapFixture = (): StagingIdMap => JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "..", "..", "fl-staging-id-map.json"), "utf8"));

// A staging copy of a committed production activity, as the staging authoring host serves it: the
// map's staging IDs for the activity and its mapped pages, and 90000 plus the production ID for a page
// the map does not list.
export const stagingActivityJson = (map: StagingIdMap, productionId: number): string => {
  const mapped = map.activities.find(a => a.activity_id === String(productionId));
  if (!mapped) {
    throw new Error(`activity ${productionId} is not in the staging map`);
  }
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, "__fixtures__", `activity-${productionId}.json`), "utf8"));
  raw.id = Number(mapped.staging_activity_id);
  for (const page of raw.pages) {
    const staging = mapped.pages.find(p => p.page_id === String(page.id));
    page.id = staging ? Number(staging.staging_page_id) : 90000 + page.id;
  }
  return JSON.stringify(raw);
};

// The code a call fails with as a PermanentUnitError, "no error" when it returns, or what else it threw.
export const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof PermanentUnitError ? e.code : `not a PermanentUnitError: ${e}`;
  }
  return "no error";
};

// A setting-changes contract example (`place-spark` or `set-wind-speed`), as ForeverLearning publishes it.
export const settingChangesExample = (name: string): any => JSON.parse(
  fs.readFileSync(path.join(__dirname, "__fixtures__", "setting-changes", `${name}.synthetic.json`), "utf8"));

// A contract capabilities entry written back as the interactive API declaration it came from.
export const declarationOf = (e: any, kind: "setting" | "command") => {
  const value = e.kind === "number" ? { type: "integer", minimum: e.min, maximum: e.max }
    : e.kind === "choice" ? { type: "string", enum: e.values }
    : e.kind === "toggle" ? { type: "boolean" } : undefined;
  return {
    name: e.target_id, label: e.label, description: e.description, kind,
    parameters: { type: "object", properties: value ? { value } : {} },
  };
};

// An example context's settings and actions written back as the declarations they came from, in order.
export const exampleDeclarations = (interactiveContext: any) => [
  ...interactiveContext.capabilities.settings.map((e: any) => declarationOf(e, "setting")),
  ...interactiveContext.capabilities.actions.map((e: any) => declarationOf(e, "command")),
];
