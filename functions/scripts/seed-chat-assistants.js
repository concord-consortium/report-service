#!/usr/bin/env node
// Writes config/chatAssistants for one project from ../chat-assistants.json. Run through
// `npm run seed:chat-assistants -- --project <id> [--dry-run] [--emulator]`, which builds first.
const { execSync } = require("child_process");
const path = require("path");
const admin = require("firebase-admin");

const { buildAssistantConfig } = require("../lib/chat/seed-assistants");
const { ASSISTANT_CONFIG_PATH } = require("../lib/chat/assistants");
const { FETCH_TIMEOUT_MS } = require("../lib/chat/fetch-activity");

const PROJECTS = ["report-service-dev", "report-service-pro"];

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const project = args[args.indexOf("--project") + 1];
const dryRun = flag("--dry-run");
const emulator = flag("--emulator");

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) {
      throw new Error(`${url} answered ${resp.status}`);
    }
    if (!(resp.headers.get("content-type") || "").includes("application/json")) {
      throw new Error(`${url} did not answer with JSON`);
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  if (!args.includes("--project") || !PROJECTS.includes(project)) {
    throw new Error(`--project must be one of ${PROJECTS.join(", ")}`);
  }
  if (emulator && project !== "report-service-dev") {
    throw new Error("--emulator seeds the emulator's project, report-service-dev");
  }
  if (!emulator && process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error("FIRESTORE_EMULATOR_HOST is set; pass --emulator or unset it");
  }
  if (emulator && !process.env.FIRESTORE_EMULATOR_HOST) {
    process.env.FIRESTORE_EMULATOR_HOST = "localhost:9090";
  }
  const file = require(path.join(__dirname, "..", "chat-assistants.json"));
  const entries = file[project];
  const doc = await buildAssistantConfig(entries, fetchJson);
  const dirty = execSync("git status --porcelain -- chat-assistants.json", { cwd: path.join(__dirname, "..") })
    .toString().trim() !== "";
  doc.seededFrom = execSync("git rev-parse HEAD").toString().trim() + (dirty ? "-dirty" : "");

  const pages = doc.assistants.reduce((n, a) => n + (a.pageIds ? a.pageIds.length : 0), 0);
  console.log(`${project}${emulator ? " (emulator)" : ""}: ${doc.assistants.length} entries, ` +
    `${doc.resources.length} keys, ${pages} listed pages`);
  if (dryRun) {
    console.log(JSON.stringify(doc, null, 2));
    return;
  }
  admin.initializeApp({ projectId: project });
  doc.seededAt = admin.firestore.FieldValue.serverTimestamp();
  await admin.firestore().doc(ASSISTANT_CONFIG_PATH).set(doc);
  console.log(`wrote ${ASSISTANT_CONFIG_PATH}`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
