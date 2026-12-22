import { createHash } from "crypto";
import * as admin from "firebase-admin";
import { getVisibleEmbeddables, getVisiblePages, getVisibleSections } from "../page-walk";
import { Activity } from "../types";
import { eventId } from "./activity-buffer";
import { QueuedSignal } from "./attention-queue";
import { MAX_ID, Signal, SignalValue } from "./attention-signals";

// A saved answer as the student sees it, never with whether it is right: the text an Activity Player
// `answer` doc carries, and what a restore read makes of a stored answer.
export type AnswerFields = { answerText: string; cleared: false } | { cleared: true };

export const ANSWER_TEXT_MAX = 16_384;
export const SIGNAL_ANSWER_MAX = 4_000;
export const DRAWING_NO_TEXT = "(drawing, no text)";
const ANSWER_TYPES = ["open_response_answer", "multiple_choice_answer", "image_question_answer"];

// The Activity Player's mapping of a stored answer's question_id to its embed's ref_id.
export const answersQuestionIdToRefId = (questionId: string) => {
  const parsed = /(\D*)_(\d*)/g.exec(questionId);
  if (parsed?.length) {
    const [, embeddableType, embeddableId] = parsed;
    const camelCased = embeddableType.split("_").map(str => str.charAt(0).toUpperCase() + str.slice(1)).join("");
    return `${embeddableId}-${camelCased}`;
  }
  return questionId;
};

const choiceText = (answer: any, authoredState: unknown) => {
  const authoredChoices = (authoredState as { choices?: unknown } | null | undefined)?.choices;
  const choices: Array<{ id?: unknown; content?: unknown }> = Array.isArray(authoredChoices) ? authoredChoices : [];
  const ids: unknown = answer?.answer?.choice_ids;
  return (Array.isArray(ids) ? ids : [])
    .map(id => choices.find(c => c !== null && c !== undefined && String(c.id) === String(id))?.content)
    .filter((content): content is string => typeof content === "string" && content !== "")
    .join(", ");
};

const imageText = (answer: { text?: unknown; image_url?: unknown } | undefined) =>
  (typeof answer?.text === "string" && answer.text) || (answer?.image_url ? DRAWING_NO_TEXT : "");

// The same text the Activity Player's answer forwarding writes for a stored answer, or undefined for an
// answer of another type. Multiple choice never uses answer_text, which marks the correct choices.
export function answerFields(answer: any, authoredState: unknown): AnswerFields | undefined {
  const text =
    answer?.type === "open_response_answer" ? (typeof answer.answer === "string" ? answer.answer : "")
    : answer?.type === "image_question_answer" ? imageText(answer.answer)
    : answer?.type === "multiple_choice_answer" ? choiceText(answer, authoredState)
    : undefined;
  if (text === undefined) {
    return undefined;
  }
  return text === "" ? { cleared: true } : { answerText: text.slice(0, ANSWER_TEXT_MAX), cleared: false };
}

// The whole answer's hash, which decides whether a save changed it.
export const answerHash = (fields: AnswerFields) =>
  createHash("sha256").update(fields.cleared ? "cleared" : `text:${fields.answerText}`).digest("hex").slice(0, 32);

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
const TAG = /\[--[\s\S]*?--\]/;

// A signal's answer: the text up to 4,000 code units, cut before a split surrogate pair, a [--name--] tag
// or a disallowed control character, which ForeverLearning refuses.
export function cutAnswer(text: string): { answer?: string; over_length?: true } {
  const firstAt = (re: RegExp) => {
    const m = re.exec(text);
    return m ? m.index : Infinity;
  };
  const stop = Math.min(firstAt(TAG), firstAt(CONTROL));
  if (text.length <= SIGNAL_ANSWER_MAX && stop === Infinity) {
    return { answer: text };
  }
  let end = Math.min(SIGNAL_ANSWER_MAX, stop, text.length);
  const last = text.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) {
    end--;
  }
  return end > 0 ? { answer: text.slice(0, end), over_length: true } : { over_length: true };
}

// An answer_saved signal names its question by id, so an answer whose question id is too long for a
// signal is not sent at all.
export function questionIdFits(questionId: string, answerId: string): boolean {
  if (questionId.length <= MAX_ID) {
    return true;
  }
  console.warn(`[fl] answer ${answerId} left out: its question id is over ${MAX_ID} characters`);
  return false;
}

function answerSaved(id: string, occurredAt: Date, actor: "user" | "system", questionId: string, origin: string,
                     fields: AnswerFields, savedBeforeMs: number): Signal {
  const out: Record<string, SignalValue> = { question_id: questionId, origin, saved_before_ms: savedBeforeMs };
  if (!fields.cleared) {
    Object.assign(out, cutAnswer(fields.answerText));
  }
  return { eventId: eventId(id), type: "answer_saved", occurredAt: occurredAt.toISOString(), actor, fields: out };
}

// A forwarded `answer` doc's signal, under its question's catalog task id.
export function answerSignal(docId: string, createdAt: Date, questionId: string, fields: AnswerFields): QueuedSignal {
  return {
    signal: answerSaved(docId, createdAt, "user", questionId, fields.cleared ? "cleared" : "saved", fields, 0),
    sources: [],
    hash: answerHash(fields),
  };
}

export interface RestoredAnswer {
  questionId: string;
  fields: AnswerFields;
  // the server time of the stored answer's last write
  updatedAt: number;
}

export interface Restore {
  answers: RestoredAnswer[];
  restoredAt: admin.firestore.Timestamp;
}

export interface RestoreInput {
  db: admin.firestore.Firestore;
  source: string;
  owner: Record<string, any>;
  activity: Activity;
  pageIds?: number[];
  // the catalog task id of an embed on a page of the activity, or undefined for one the catalog lacks
  taskOf: (pageId: string, refId: string) => string | undefined;
}

// The student's saved answers in the offering for the questions of the activity's pages that the entry
// covers, read once with the read's server time. The query bypasses the rules, so each doc's other owner
// fields are checked here.
export async function restoreRead({ db, source, owner, activity, pageIds, taskOf }: RestoreInput): Promise<Restore> {
  const embeds = questionEmbeds(activity, pageIds);
  const snap = await db.collection(`sources/${source}/answers`)
    .where("resource_link_id", "==", owner.resource_link_id)
    .where("platform_user_id", "==", owner.platform_user_id)
    .get();
  const newest = new Map<string, RestoredAnswer>();
  for (const doc of snap.docs) {
    const data = doc.data();
    if (String(data.platform_id) !== String(owner.platform_id) || String(data.context_id) !== String(owner.context_id)
        || !ANSWER_TYPES.includes(data.type) || typeof data.question_id !== "string") {
      continue;
    }
    const refId = answersQuestionIdToRefId(data.question_id);
    const embed = embeds.get(refId);
    const questionId = embed && taskOf(embed.pageId, refId);
    const fields = embed && answerFields(data, embed.authoredState);
    if (!questionId || !fields || !questionIdFits(questionId, doc.id)) {
      continue;
    }
    const updatedAt = doc.updateTime.toMillis();
    const held = newest.get(questionId);
    if (!held || held.updatedAt < updatedAt) {
      newest.set(questionId, { questionId, fields, updatedAt });
    }
  }
  // A question whose newest answer is emptied has no current work to restore.
  return { answers: [...newest.values()].filter(a => !a.fields.cleared), restoredAt: snap.readTime };
}

const QUESTION_TYPES = ["open_response", "multiple_choice", "image_question"];

// Whether an entry that names `pageIds` covers the page: an entry naming none covers every page.
export const entryTakesPage = (pageIds: number[] | undefined, pageId: unknown) =>
  !pageIds || pageIds.length === 0 || pageIds.includes(Number(pageId));

// The activity's questions of the three supported types on the pages the entry covers, by ref_id.
export function questionEmbeds(activity: Activity, pageIds?: number[]) {
  const embeds = new Map<string, { pageId: string; authoredState: unknown }>();
  for (const page of getVisiblePages(activity)) {
    if (!entryTakesPage(pageIds, page.id)) {
      continue;
    }
    for (const section of getVisibleSections(page)) {
      for (const e of getVisibleEmbeddables(section) as any[]) {
        const authoredState = parseAuthoredState(e.authored_state) as { questionType?: unknown } | undefined;
        if (typeof e.ref_id === "string" && QUESTION_TYPES.includes(authoredState?.questionType as string)) {
          embeds.set(e.ref_id, { pageId: String(page.id), authoredState });
        }
      }
    }
  }
  return embeds;
}

function parseAuthoredState(authoredState: unknown): unknown {
  if (typeof authoredState !== "string") {
    return authoredState;
  }
  try {
    return JSON.parse(authoredState);
  } catch (e) {
    return undefined;
  }
}

// The restored answers as `restored` signals of the session, dated at the read.
export function restoredSignals(sessionId: string, { answers, restoredAt }: Restore): QueuedSignal[] {
  const at = restoredAt.toMillis();
  return answers.map(a => ({
    signal: answerSaved(`${sessionId}:restored:${at}:${a.questionId}`, new Date(at), "system", a.questionId, "restored",
      a.fields, Math.max(0, at - a.updatedAt)),
    sources: [],
    hash: answerHash(a.fields),
  }));
}

// Compared to the nanosecond, never as milliseconds.
export const atOrBefore = (a: admin.firestore.Timestamp, b: admin.firestore.Timestamp) =>
  a.seconds < b.seconds || (a.seconds === b.seconds && a.nanoseconds <= b.nanoseconds);
