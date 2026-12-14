import * as fs from "fs";
import * as path from "path";

import { parseActivityResource } from "../fetch-activity";
import { Activity, Page } from "../types";
import { ApCatalog } from "./catalog";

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
