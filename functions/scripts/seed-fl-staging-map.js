#!/usr/bin/env node
// Writes config/flStagingIdMap to report-service-dev from ../fl-staging-id-map.json. Run through
// `npm run seed:fl-staging-map -- --project report-service-dev [--dry-run] [--emulator]`, which builds
// first. Any other project is refused: production never has a map.
const { execSync } = require("child_process");
const path = require("path");
const admin = require("firebase-admin");
const { buildStagingMapDoc, checkStagingMapProject } = require("../lib/chat/fl/seed-staging-map");
const { STAGING_MAP_PATH } = require("../lib/chat/fl/staging-map");

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const project = args.includes("--project") ? args[args.indexOf("--project") + 1] : undefined;
const dryRun = flag("--dry-run");
const emulator = flag("--emulator");

async function main() {
  checkStagingMapProject(project);
  if (!emulator && process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error("FIRESTORE_EMULATOR_HOST is set; pass --emulator or unset it");
  }
  if (emulator && !process.env.FIRESTORE_EMULATOR_HOST) {
    process.env.FIRESTORE_EMULATOR_HOST = "localhost:9090";
  }
  const doc = buildStagingMapDoc(require(path.join(__dirname, "..", "fl-staging-id-map.json")));
  const dirty = execSync("git status --porcelain -- fl-staging-id-map.json", { cwd: path.join(__dirname, "..") })
    .toString().trim() !== "";
  doc.seededFrom = execSync("git rev-parse HEAD").toString().trim() + (dirty ? "-dirty" : "");
  const pages = doc.activities.reduce((n, a) => n + a.pages.length, 0);
  console.log(`${project}${emulator ? " (emulator)" : ""}: ${doc.activities.length} activities, ${pages} pages`);
  if (dryRun) {
    return;
  }
  admin.initializeApp({ projectId: project });
  doc.seededAt = admin.firestore.FieldValue.serverTimestamp();
  await admin.firestore().doc(STAGING_MAP_PATH).set(doc);
  console.log(`wrote ${STAGING_MAP_PATH}`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
