import { DocumentData } from "firebase-admin/firestore";

import { normalizeResourceUrl } from "../normalize";
import { PermanentUnitError } from "../permanent-error";
import { Activity, Page } from "../types";
import { ApCatalog, CatalogPlace, catalogPlace } from "./catalog";
import { betweenTurnActivity } from "./activity-buffer";
import { UnsavedAnswer } from "./attention-upload";
import { StagingIdMap, catalogIds } from "./staging-map";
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
  // dev only: ForeverLearning's staging ID map (staging-map.ts)
  stagingMap?: StagingIdMap;
  // the turn's place, when the caller has already looked it up with turnPlace
  place?: TurnPlace;
  trigger?: Record<string, unknown>;
  interactiveContext?: Record<string, unknown> | null;
  feedbackContext?: unknown[];
  unsavedAnswers?: UnsavedAnswer[];
}

export interface TurnPlace {
  ids: ReturnType<typeof catalogIds>;
  place: CatalogPlace;
}

const namedSequence = (activityUrl: unknown): string | undefined =>
  /\/sequences\/(\d+)$/.exec(normalizeResourceUrl(activityUrl) ?? "")?.[1];

// The sequence the turn names, when the catalog lists the activity in it; else the activity's first
// sequence (the schema requires one, and a standalone activity URL names none).
const sequenceId = (named: string | undefined, sequenceIds: string[]): string | undefined =>
  named && sequenceIds.includes(named) ? named : sequenceIds[0];

// The catalog ids of a learner doc's place, translated through the staging map.
export const placeIds = (stagingMap: StagingIdMap | undefined, doc: Record<string, any>, lessonId: string) =>
  catalogIds(stagingMap, {
    lessonId, activityId: String(doc.activityId), pageId: String(doc.pageId), sequenceId: namedSequence(doc.activityUrl),
  });

// The turn's IDs as the catalog knows them and its place in the session's pinned catalog. Throws a
// PermanentUnitError CATALOG_MISMATCH when the place is not in the catalog, or, on a staging page, not
// in the staging ID map or with a hash the catalog disagrees with. A staging place is sent as the
// catalog's IDs; its page visit, task prompt and everything else are the turn's own.
export function turnPlace(input: Pick<ContextInput, "catalog" | "doc" | "lessonId" | "stagingMap">): TurnPlace {
  const { catalog, doc } = input;
  const ids = placeIds(input.stagingMap, doc, input.lessonId);
  const place = catalogPlace(catalog, ids.activityId, ids.pageId, ids.taskId);
  if (ids.contentSha256 !== undefined && ids.contentSha256 !== place.activity.content_sha256) {
    throw new PermanentUnitError(`the staging ID map's hash for activity ${ids.activityId} differs from catalog `
      + catalog.registry.registry_version, "CATALOG_MISMATCH");
  }
  return { ids, place };
}

// A turn's trigger defaults to a typed chat message, with no interactive context or feedback items.
export function buildContext(input: ContextInput) {
  const { catalog, activity, page, doc, trace } = input;
  const { ids, place } = input.place ?? turnPlace(input);
  return {
    schema_version: "ap.context_packet.v1",
    envelope: {
      catalog_version: catalog.registry.registry_version,
      policy_ref: catalog.registry.policy_ref,
      trace: { client_request_id: trace.clientRequestId, investigation_id: trace.investigationId, turn: trace.turn },
    },
    trigger: input.trigger ?? { kind: "learner_text", origin: "chat" },
    activity_context: {
      source: { system: "concord.activity-player", lesson_id: ids.lessonId },
      sequence_id: sequenceId(ids.sequenceId, place.activity.sequence_ids),
      activity_id: ids.activityId,
      page_id: ids.pageId,
      page_visit_id: doc.pageVisitId,
      content_sha256: place.activity.content_sha256,
      task_id: place.taskId,
      task_prompt: taskPrompt(activity, page),
    },
    interactive_context: input.interactiveContext ?? null,
    between_turn_activity: input.between,
    feedback_context: input.feedbackContext ?? [],
    ...(input.unsavedAnswers?.length ? { unsaved_answers: input.unsavedAnswers } : {}),
  };
}
