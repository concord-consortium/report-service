import { DocumentData } from "firebase-admin/firestore";

import { normalizeResourceUrl } from "../normalize";
import { Activity, Page } from "../types";
import { ApCatalog, catalogPlace } from "./catalog";
import { betweenTurnActivity } from "./interval";
import { taskPrompt } from "./task-prompt";

export interface ContextInput {
  catalog: ApCatalog;
  activity: Activity;
  page: Page;
  // the unit's user doc
  doc: DocumentData;
  // the URL resolveActivityUrl returned: the doc's host and activityId, never its activityUrl whole.
  // ForeverLearning refuses a context whose lesson_id is not the activity's authoring API URL, and
  // on a sequence the doc's activityUrl is the sequence's URL.
  lessonId: string;
  trace: { clientRequestId: string; investigationId: string; turn: number };
  between: ReturnType<typeof betweenTurnActivity>;
}

// The sequence the doc's activityUrl names, when the catalog lists the activity in it; else the
// activity's first sequence (the schema requires one, and a standalone activity URL names none).
function sequenceId(activityUrl: unknown, sequenceIds: string[]): string | undefined {
  const named = /\/sequences\/(\d+)$/.exec(normalizeResourceUrl(activityUrl) ?? "")?.[1];
  return named && sequenceIds.includes(named) ? named : sequenceIds[0];
}

// Throws catalogPlace's PermanentUnitError CATALOG_MISMATCH when the turn's place is not in the
// session's pinned catalog.
export function buildContext(input: ContextInput) {
  const { catalog, activity, page, doc, trace } = input;
  const activityId = String(doc.activityId);
  const pageId = String(doc.pageId);
  const place = catalogPlace(catalog, activityId, pageId);
  return {
    schema_version: "ap.context_packet.v1",
    envelope: {
      catalog_version: catalog.registry.registry_version,
      policy_ref: catalog.registry.policy_ref,
      trace: { client_request_id: trace.clientRequestId, investigation_id: trace.investigationId, turn: trace.turn },
    },
    trigger: { kind: "learner_text", origin: "chat" },
    activity_context: {
      source: { system: "concord.activity-player", lesson_id: input.lessonId },
      sequence_id: sequenceId(doc.activityUrl, place.activity.sequence_ids),
      activity_id: activityId,
      page_id: pageId,
      page_visit_id: doc.pageVisitId,
      content_sha256: place.activity.content_sha256,
      task_id: place.taskId,
      task_prompt: taskPrompt(activity, page),
    },
    interactive_context: null,
    between_turn_activity: input.between,
    feedback_context: [],
  };
}
