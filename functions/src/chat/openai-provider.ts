import * as admin from "firebase-admin";

import { assemblePageContext, renderPageContext, OrientationHints } from "./chat-context";
import { isLearnerConversation } from "./conversation";
import { defaultActivityUrl, getActivityResource, resolveActivityUrl } from "./fetch-activity";
import { findPage } from "./find-page";
import {
  createOpenAIClient, createConversation, installDeveloperPrompt, createTutorResponse, TutorInputMessage,
} from "./openai";
import { ChatTurn, TurnResult, TutorProvider, noDeliveryRecovery } from "./provider";
import { getSimPromptFragments } from "./sim-prompts";

// Bound the serialized log envelope so arbitrary client `data` (up to the 1 MB Firestore doc cap) can't
// produce an oversized request.
const MAX_LOG_ENVELOPE_CHARS = 20_000;

interface OpenAIPageState {
  conversationId: string;
  promptInstalled: boolean;
}

// Compose the full page system prompt = generic tutor prompt + orientation + page body + sim fragment(s).
export function composePagePrompt(genericText: string, pageContextText: string, simFragments: string[]): string {
  const parts = [genericText.trim(), pageContextText.trim()];
  const sims = simFragments.map(s => s.trim()).filter(Boolean);
  if (sims.length > 0) {
    parts.push(["Guidance for the interactive(s) on this page:", ...sims].join("\n\n"));
  }
  return parts.join("\n\n");
}

// wrap forwarded logs as delimited developer-role telemetry so student-authored fields inside
// are DATA, not instructions. A coalesced run goes in as one batch envelope.
export function buildLogBatchEnvelope(docs: admin.firestore.QueryDocumentSnapshot[]): string {
  const events = docs.map(d => {
    const x = d.data();
    return {
      type: "activity_log",
      interactive_id: x.interactive_id,
      interactive_url: x.interactive_url,
      action: x.action,
      value: x.value,
      data: x.data,
    };
  });
  const json = JSON.stringify(events.length === 1 ? events[0] : { type: "activity_log_batch", events });
  if (json.length <= MAX_LOG_ENVELOPE_CHARS) return json;
  // Wrap the capped slice as a JSON string value so the envelope stays valid JSON (a raw slice could cut
  // mid-token).
  return JSON.stringify({
    type: "activity_log_truncated",
    note: "log payload exceeded the size cap; content truncated",
    preview: json.slice(0, MAX_LOG_ENVELOPE_CHARS),
  });
}

// The rules leave client-sent titles unbounded and the activity position untyped, so titles are cut to
// this length and a position that is not an integer is dropped before either enters the prompt.
export const MAX_PROMPT_TITLE_CHARS = 200;
const promptTitle = (title: unknown) =>
  typeof title === "string" ? title.slice(0, MAX_PROMPT_TITLE_CHARS) : undefined;
const promptPosition = (n: unknown) => (Number.isInteger(n) ? (n as number) : undefined);

// display-only orientation hints off the user message (undefined for a log-only turn).
function orientationHints(data: any): OrientationHints {
  return {
    sequenceTitle: promptTitle(data?.sequenceTitle),
    activityTitle: promptTitle(data?.activityTitle),
    activityIndex: promptPosition(data?.activityIndex),
    activityCount: promptPosition(data?.activityCount),
  };
}

// Fetch and assemble the turn's page, then compose the developer-item page prompt. Only called on a
// page's first turn (when the developer item is not yet installed), so later turns skip the fetch.
async function composePageSystemPrompt(
  turn: ChatTurn, userData: any, genericText: string, defaultAuthoringHost?: string
): Promise<string> {
  // A doc's activityUrl is validated before it is fetched; a doc with none fetches from the default authoring host.
  const docData = turn.unit.docs[0].data();
  const safeUrl = docData?.activityUrl
    ? resolveActivityUrl({
        activityUrl: String(docData.activityUrl),
        messageActivityId: String(docData.activityId ?? turn.activityId),
        paramActivityId: turn.activityId,
      })
    : defaultActivityUrl(turn.activityId, defaultAuthoringHost);
  const activity = await getActivityResource(safeUrl);
  const page = findPage(activity, turn.pageKey);
  const pageCtx = assemblePageContext(activity, page, orientationHints(userData ?? {}));
  const pageText = renderPageContext(pageCtx);
  const simFragments = getSimPromptFragments(page);
  return composePagePrompt(genericText, pageText, simFragments);
}

export function createOpenAIProvider(args: {
  openai: ReturnType<typeof createOpenAIClient>;
  model: string;
  genericText: string;
  defaultAuthoringHost?: string;
}): TutorProvider {
  const { openai, model, genericText, defaultAuthoringHost } = args;

  // An anonymous or old-path parent may hold its page's conversationId and promptInstalled. Used when
  // the session doc has none for the page; the next successful turn's commit moves them there, deleting
  // them from the parent.
  const legacyState = (turn: ChatTurn): Partial<OpenAIPageState> => {
    if (isLearnerConversation(turn.conversation)) {
      return {};
    }
    return { conversationId: turn.parent.conversationId, promptInstalled: turn.parent.promptInstalled === true };
  };

  return {
    recover: noDeliveryRecovery,
    async processTurn(turn: ChatTurn): Promise<TurnResult> {
      // Keyed by activity and page: page ids can repeat across a sequence's activities.
      const key = `${turn.activityId}/${turn.pageKey}`;
      const pages = (turn.state.pages ?? {}) as Record<string, OpenAIPageState>;
      const saved: Partial<OpenAIPageState> = pages[key] ?? legacyState(turn);
      const userData = turn.unit.kind === "user" ? turn.unit.docs[0].data() : undefined;

      let conversationId = saved.conversationId;
      if (!conversationId) {
        conversationId = await createConversation(openai);
      }
      if (!saved.promptInstalled) {
        const prompt = await composePageSystemPrompt(turn, userData, genericText, defaultAuthoringHost);
        await installDeveloperPrompt(openai, conversationId, prompt);
      }
      const input: TutorInputMessage[] = turn.unit.kind === "user"
        ? [{ role: "user", content: String(userData?.text ?? "") }]
        : [{ role: "developer", content: buildLogBatchEnvelope(turn.unit.docs) }];
      const { userText } = await createTutorResponse(openai, { model, conversationId, input });

      return {
        reply: turn.unit.kind === "user" ? { userText } : null,
        state: { ...turn.state, pages: { ...pages, [key]: { conversationId, promptInstalled: true } } },
      };
    },
  };
}
