// The parts of a ForeverLearning context packet a turn's unit adds: an interactive's interactive_context and
// feedback_context and the targets it advertised, the trigger a typed, interactive or event turn sends, and
// an event turn's closing APOpportunityObserved event and the completeness flags its log carries.
import { Page } from "./types";
import { getVisibleEmbeddables, getVisibleSections } from "./page-walk";
import { flattenContext, feedbackItems, parseContext, textLength, FeedbackItem } from "./interactive-context";
import { Advertised } from "./directives";
import { Accepts, ApCatalogPage } from "./fl/catalog";
import { Entry, capabilitiesOf } from "./fl/declarations";
import { Flags, NO_OBSERVATION } from "./fl/activity-buffer";
import { EventTrigger } from "./provider";
import contextSchema from "./fl/schemas/ap.context.v1.schema.json";

interface InteractiveContextSchema {
  properties: { capabilities: { properties: { target_ids: { maxItems: number; items: { maxLength: number } } } } };
}
const { properties: interactiveContextProps } =
  contextSchema.properties.interactive_context.anyOf[0] as InteractiveContextSchema;
export const MAX_ADVERTISED_TARGETS = interactiveContextProps.capabilities.properties.target_ids.maxItems;
const MAX_TARGET_ID: number = interactiveContextProps.capabilities.properties.target_ids.items.maxLength;

// Model URL query parameters that change only how the model is shown, never its setup, so an authored URL
// carrying them still names the catalog's model.
export const DISPLAY_ONLY_PARAMS: readonly string[] = ["hazbotMode"];

export interface InteractiveParts {
  interactiveContext: Record<string, unknown> | null;
  feedbackContext: FeedbackItem[];
  dropped: number;                 // leaves the snapshot left out, for the operational log
  contextUnreadable: boolean;      // contextJson present but not a JSON object, for the operational log
  left: string[];                  // guidance ids and declarations left out, for the operational log
}

// The embed's URL as authored: an MwInteractive's url, a ManagedInteractive's library base_url.
export function embedUrl(page: Page, refId: string): string | null {
  for (const section of getVisibleSections(page)) {
    for (const e of getVisibleEmbeddables(section) as any[]) {
      if (e.ref_id === refId) {
        const url = e.type === "ManagedInteractive" ? e.library_interactive?.data?.base_url : e.url;
        return typeof url === "string" && url !== "" ? url : null;
      }
    }
  }
  return null;
}

// The ids of the interactive's declared targets, in its order, repeats included. targets is client-written and
// the rules check only that it is a list, so each entry's shape is checked here.
function declaredTargetIds(targets: unknown): string[] {
  return (Array.isArray(targets) ? targets : [])
    .filter(t => t && typeof t === "object" && typeof t.id === "string")
    .map(t => t.id as string);
}

// The declared ids a session that accepts target_ids is sent, an empty, over-long or repeated one named in `left`.
function sendableTargetIds(declared: string[], left: string[]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const id of declared) {
    const shown = JSON.stringify(id.slice(0, 80));
    if (id === "" || textLength(id) > MAX_TARGET_ID) {
      left.push(`guidance id ${shown}`);
    } else if (seen.has(id)) {
      left.push(`guidance id ${shown} repeated`);
    } else {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

// A model URL's setup: its query parameters other than the display-only ones, in any order, whatever its host
// and path. Null for a string that is not a URL.
function setupOf(url: string): string | null {
  let params: URLSearchParams;
  try {
    params = new URL(url).searchParams;
  } catch {
    return null;
  }
  return [...params].filter(([name]) => !DISPLAY_ONLY_PARAMS.includes(name))
    .map(([name, value]) => `${name}=${value}`).sort().join("&");
}

// The catalog's model URL for an authored embed, exactly as the catalog lists it: ForeverLearning admits only
// the pinned catalog's URLs. A page listing one sends it; a page listing several sends the one whose setup the
// authored URL has. Null when none does, or with no catalog page.
function catalogModelUrl(authored: string, catalogPage: ApCatalogPage | null): { url: string | null; sameSetup: boolean } {
  const listed = stringList(catalogPage?.model_urls);
  const setup = setupOf(authored);
  const matches = listed.filter(url => setup !== null && setupOf(url) === setup);
  if (listed.length === 1) {
    return { url: listed[0], sameSetup: matches.length === 1 };
  }
  return matches.length === 1 ? { url: matches[0], sameSetup: true } : { url: null, sameSetup: false };
}

// What an interactive_context offered ForeverLearning, read back from a sent body so a reply is checked
// against what its own body advertised, a resent one included.
export function advertisedBy(interactiveContext: any): Advertised | null {
  if (!interactiveContext) {
    return null;
  }
  const ids = (entries: unknown) => (Array.isArray(entries) ? entries : []).map(e => e?.target_id)
    .filter((id): id is string => typeof id === "string");
  return {
    interactiveId: interactiveContext.interactive_id,
    targetIds: stringList(interactiveContext.capabilities?.target_ids),
    operations: stringList(interactiveContext.capabilities?.operations),
    settings: ids(interactiveContext.capabilities?.settings),
    actions: ids(interactiveContext.capabilities?.actions),
  };
}

// The interactive_context and feedback_context from a doc's interactive map (rules-checked) and the
// catalog's entry for the page, from catalog `catalogVersion`, sending what the session `accepts`.
export function interactiveParts(map: any, page: Page, catalogPage: ApCatalogPage | null,
                                 catalogVersion: string, accepts: Accepts): InteractiveParts {
  const none: InteractiveParts = { interactiveContext: null, feedbackContext: [], dropped: 0, contextUnreadable: false, left: [] };
  if (!map) {
    return none;
  }
  const authoredUrl = embedUrl(page, map.interactiveId);
  if (!authoredUrl) {
    return none;
  }
  const { url: modelUrl, sameSetup } = catalogModelUrl(authoredUrl, catalogPage);
  if (!sameSetup) {
    console.warn(`[chat] page ${page.id}: authored model ${authoredUrl} has no setup in catalog ${catalogVersion}; `
      + (modelUrl ? `sent its one model ${modelUrl}` : "sent no interactive_context"));
  }
  if (!modelUrl) {
    return none;
  }
  const declared = declaredTargetIds(map.targets);
  const left: string[] = [];
  const targetIds = (accepts.targetIds
    ? sendableTargetIds(declared, left)
    : stringList(catalogPage?.target_ids).filter(t => declared.includes(t))).slice(0, MAX_ADVERTISED_TARGETS);
  const context = parseContext(map.contextJson);
  const { snapshot, dropped } = flattenContext(context);
  const { settings, actions, left: undeclarable } = capabilitiesOf(map.actionsJson, snapshot, accepts);
  const operations = [
    ...(targetIds.length > 0 ? stringList(catalogPage?.operations) : []),
    ...(settings.length > 0 ? ["set"] : []),
    ...(actions.length > 0 ? ["do"] : []),
  ];
  return {
    interactiveContext: {
      interactive_id: map.interactiveId,
      model_url: modelUrl,
      basis: { state_epoch: map.basis.stateEpoch, state_cursor: map.basis.stateCursor },
      snapshot,
      capabilities: {
        target_ids: targetIds, operations,
        ...(settings.length > 0 ? { settings } : {}),
        ...(actions.length > 0 ? { actions } : {}),
      },
    },
    feedbackContext: feedbackItems(context),
    dropped,
    contextUnreadable: "contextJson" in map && context === undefined,
    left: [...left, ...undeclarable],
  };
}

// An interactive_context less its last declaration, an action before a setting, dropping set or do with the
// last of its list, and the dropped declaration's id; undefined for one that declares none.
export function withoutLastDeclaration(interactiveContext: Record<string, unknown> | null):
    { interactiveContext: Record<string, unknown>; targetId: string } | undefined {
  const capabilities = interactiveContext?.capabilities as Record<string, any> | undefined;
  if (!interactiveContext || !capabilities) {
    return undefined;
  }
  const key = (capabilities.actions ?? []).length > 0 ? "actions" : (capabilities.settings ?? []).length > 0 ? "settings" : null;
  if (key === null) {
    return undefined;
  }
  const list: Entry[] = capabilities[key];
  const { [key]: _list, ...rest } = capabilities;
  const operation = key === "actions" ? "do" : "set";
  const next = list.length > 1
    ? { ...rest, [key]: list.slice(0, -1) }
    : { ...rest, operations: (rest.operations as string[]).filter(o => o !== operation) };
  return { interactiveContext: { ...interactiveContext, capabilities: next }, targetId: list[list.length - 1].target_id };
}

// The trigger and prompt for a user or interactive unit. An interactive-origin trigger always names its
// target, which ForeverLearning requires but does not need to find in the catalog.
export function turnTrigger(kind: "user" | "interactive", doc: any) {
  const text = String(doc.text ?? "").trim();
  if (kind === "user") {
    return { prompt: text, trigger: { kind: "learner_text", origin: "chat" } };
  }
  return {
    prompt: text,
    trigger: {
      kind: text ? "learner_text" : "learner_help",
      origin: "interactive",
      target: { interactive_id: doc.interactive.interactiveId, target_id: doc.targetId },
    },
  };
}

// A log's completeness as ForeverLearning names it, or the default when the log carries none.
export function completenessFlags(doc: any): Flags {
  const c = doc.completeness;
  return c ? { collection_active: c.collectionActive, unknown_periods: c.unknownPeriods, dropped: c.dropped } : NO_OBSERVATION;
}

export function eventTrigger(event: EventTrigger) {
  return { kind: "system_event", origin: "activity_player", opportunity_id: event.opportunityId, reason: "run_completed" };
}

// The observation that ends an event turn's between_turn_activity.
export function opportunityObservedEvent(event: EventTrigger, cursor: string) {
  const o = event.observation;
  return {
    event_id: event.opportunityId,
    observation_cursor: cursor,
    name: "APOpportunityObserved",
    actor: "system" as const,
    occurred_at: event.occurredAt.toISOString(),
    run_id: event.runId,
    details: {
      current: o.current,
      completed_run: o.completedRun,
      run_active: o.runActive,
      learner_request_active: o.learnerRequestActive,
      typing: o.typing,
      guidance_active: o.guidanceActive,
    },
  };
}
