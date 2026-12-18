// Import this at the top of every *.emulator.test.ts. Fails CLOSED so a test can never touch a real project.
import admin from "firebase-admin";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error(
    "FIRESTORE_EMULATOR_HOST is unset — refusing to run emulator tests against a real Firestore project. " +
    "Run via `npm run test:emulator` (firebase emulators:exec)."
  );
}

const PROJECT_ID = "report-service-dev";

if (admin.apps.length === 0) {
  admin.initializeApp({ projectId: PROJECT_ID });
}

export const db = admin.firestore();

// Captured at load, since some suites replace the global fetch to serve activities.
const emulatorFetch = globalThis.fetch;

// The emulator's reset, one request however much data earlier suites in the same emulator left behind.
export async function clearFirestore() {
  const url = `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
  const res = await emulatorFetch(url, { method: "DELETE" });
  if (!res.ok) {
    throw new Error(`clearing the Firestore emulator failed: ${res.status}`);
  }
}
