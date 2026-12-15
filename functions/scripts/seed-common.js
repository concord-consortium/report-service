// What the seed scripts share: the emulator switch, the provenance stamp and the write.
const { execSync } = require("child_process");
const path = require("path");
const admin = require("firebase-admin");

const FUNCTIONS_DIR = path.join(__dirname, "..");

// Points firebase-admin at the emulator for --emulator, and refuses an emulator host set without it.
function useEmulator(emulator) {
  if (!emulator && process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error("FIRESTORE_EMULATOR_HOST is set; pass --emulator or unset it");
  }
  if (emulator && !process.env.FIRESTORE_EMULATOR_HOST) {
    process.env.FIRESTORE_EMULATOR_HOST = "localhost:9090";
  }
}

// The commit a seed file was written from, with "-dirty" when the file has uncommitted changes.
function seededFrom(file) {
  const dirty = execSync(`git status --porcelain -- ${file}`, { cwd: FUNCTIONS_DIR }).toString().trim() !== "";
  return execSync("git rev-parse HEAD").toString().trim() + (dirty ? "-dirty" : "");
}

async function writeSeed(project, docPath, doc) {
  admin.initializeApp({ projectId: project });
  doc.seededAt = admin.firestore.FieldValue.serverTimestamp();
  await admin.firestore().doc(docPath).set(doc);
  console.log(`wrote ${docPath}`);
}

module.exports = { FUNCTIONS_DIR, seededFrom, useEmulator, writeSeed };
