import express from "express"
import cors from "cors"
import admin from "firebase-admin"
import * as functions from "firebase-functions"

import bearerTokenAuth, { bearerToken } from "./middleware/bearer-token-auth"
import responseMethods from "./middleware/response-methods"

import importRun from "./api/import-run"
import importStructure from "./api/import-structure"
import moveStudentWork from "./api/move-student-work"
import getResource from "./api/get-resource"
import getAnswer from "./api/get-answer"
import getPluginStates from "./api/get-plugin-states"
import getStudentFeedbackMetadata from "./api/get-student-feedback-metadata"
import bulkRead from "./api/bulk-read"
import fetchAttachmentMeta from "./api/attachment-meta"
import requireHeaderBearer from "./middleware/require-header-bearer"
import { makeDeriveUrls } from "./api/derive-urls"
import { rdAuthoringHosts } from "./researcher-dashboard/config"
import { parseAllowedHosts } from "./researcher-dashboard/derive-profile-route"

import {
  createSyncDocAfterAnswerWritten,
  monitorSyncDocCount,
  syncToS3AfterSyncDocWritten
} from "./auto-importer";

import { submitTask } from "./tasks/submit-task";
import { taskWorker } from "./tasks/task-worker";

import { chatTutorLearner, chatTutorOnWrite, chatTutorWake } from "./chat-tutor"; // AI chat tutor triggers
import { matchAssistant } from "./match-assistant";

import { deriveProfileWorker, researcherDashboard, researcherDashboardActivity, researcherDashboardWatchdog } from "./researcher-dashboard"

const packageJSON = require("../package.json")
const buildInfo = require("../build-info.json")

admin.initializeApp();

const api = express()
api.use(cors({ origin: true }))
api.use(responseMethods)
api.use(bearerTokenAuth)
api.get("/", (req, res) => {
  res.success({
    description: "Report service API",
    version: packageJSON.version,
    buildInfo,
    methods: {
      "POST import_run": "Imports a run, requires a bearer token!!",
      "POST import_structure": "Imports the structure, requires a bearer token",
      "POST move_student_work": "Moves a students work from one class to another, requires a bearer token.",
      "GET resource?source=<SOURCE>&url=<URL>": "Returns a resource under source with given url",
      "GET answer?source=<SOURCE>&remote_endpoint=<REMOTE_ENDPOINT>&question_id=<QUESTION_ID>": "Returns the full answer document for a question by a learner",
      "GET plugin_states?source=<SOURCE>&remote_endpoint=<REMOTE_ENDPOINT>": "Returns all the plugin states for a learner's resource",
      "GET student_feedback_metadata?source=<SOURCE>&platform_id=<PLATFORM_ID>&platform_student_id=<PLATFORM_STUDENT_ID>": "Returns a map, keyed by offering id, of the student's activity and question feedback metadata",
      "POST bulk_read": "STORY 3: bulk answers/history read for a report run's authorized endpoints (Elixir-only, header bearer required)",
      "POST fetch_attachment_meta": "STORY 3: authoritative attachment metadata (publicPath/owner/contentType) for a batch of docs (Elixir-only, header bearer required)",
      "POST derive_urls": "The interactive URLs inside assignment URLs, for report-server's package applies route; writes nothing (Elixir-only, header bearer required)",
    }
  })
})
api.post("/import_run", importRun)
api.post("/import_structure", importStructure)
api.post("/move_student_work", moveStudentWork)
api.get("/resource", getResource)
api.get("/answer", getAnswer)
api.get("/plugin_states", getPluginStates)
api.get("/student_feedback_metadata", getStudentFeedbackMetadata)
api.post("/bulk_read", requireHeaderBearer, bulkRead)
api.post("/fetch_attachment_meta", requireHeaderBearer, fetchAttachmentMeta)
api.post("/derive_urls", requireHeaderBearer, makeDeriveUrls(() => ({
  fetchImpl: (url, init) => fetch(url, init),
  allowedHosts: parseAllowedHosts(rdAuthoringHosts.value())
})))

// Takes a standard express app and transforms it into a firebase function
// handler that behaves 'correctly' with respect to trailing slashes.
const wrappedApi = functions
  .runWith({ secrets: [bearerToken], timeoutSeconds: 300 })   // STORY 3: headroom for a slow bulk page; ceiling, not a cost floor
  .https.onRequest( (req: express.Request, res: express.Response) =>  {
    if (!req.path) {
      req.url = `/${req.url}` // prepend '/' to keep query params if any
    }
    api(req, res)
  })

module.exports = {
  api: wrappedApi,
  createSyncDocAfterAnswerWritten,
  monitorSyncDocCount,
  syncToS3AfterSyncDocWritten,
  submitTask,
  taskWorker,
  chatTutorOnWrite, // AI chat tutor trigger, old per-page path
  chatTutorLearner, // AI chat tutor trigger, learner path
  chatTutorWake, // AI chat tutor, drains a conversation handed off at its turn cap
  matchAssistant,
  researcherDashboard,
  researcherDashboardWatchdog,
  researcherDashboardActivity,
  deriveProfileWorker,
}
