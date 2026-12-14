#!/usr/bin/env node
// Writes config/flStagingIdMap to report-service-dev from ../fl-staging-id-map.json. Run through
// `npm run seed:fl-staging-map -- --project report-service-dev [--dry-run] [--emulator]`, which builds
// first. Any other project is refused: production never has a map.
const path = require("path");
const { FUNCTIONS_DIR, seededFrom, useEmulator, writeSeed } = require("./seed-common");
const { buildStagingMapDoc, checkStagingMapProject } = require("../lib/chat/fl/seed-staging-map");
const { STAGING_MAP_PATH } = require("../lib/chat/fl/staging-map");

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const project = args.includes("--project") ? args[args.indexOf("--project") + 1] : undefined;
const dryRun = flag("--dry-run");
const emulator = flag("--emulator");

async function main() {
  checkStagingMapProject(project);
  useEmulator(emulator);
  const doc = buildStagingMapDoc(require(path.join(FUNCTIONS_DIR, "fl-staging-id-map.json")));
  doc.seededFrom = seededFrom("fl-staging-id-map.json");
  const pages = doc.activities.reduce((n, a) => n + a.pages.length, 0);
  console.log(`${project}${emulator ? " (emulator)" : ""}: ${doc.activities.length} activities, ${pages} pages`);
  if (dryRun) {
    return;
  }
  await writeSeed(project, STAGING_MAP_PATH, doc);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
