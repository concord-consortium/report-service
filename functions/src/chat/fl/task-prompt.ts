import { assemblePageContext } from "../chat-context";
import { Activity, Page } from "../types";

export const MAX_TASK_PROMPT = 1500;

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ",
  lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201C", rdquo: "\u201D", ndash: "\u2013", mdash: "\u2014",
  hellip: "\u2026", deg: "\u00B0",
};

const INLINE_TAG = /<\/?(a|abbr|b|code|em|i|mark|small|span|strong|sub|sup|u)\b[^>]*>/gi;

const entity = (match: string, name: string) => {
  const code = /^#x([0-9a-f]+)$/i.exec(name)?.[1] ?? /^#(\d+)$/.exec(name)?.[1];
  if (code !== undefined) {
    const n = parseInt(code, name[1] === "x" || name[1] === "X" ? 16 : 10);
    return n > 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : match;
  }
  return ENTITIES[name] ?? match;
};

// Inline tags join their text to its neighbors; any other tag separates text like a space.
export const plainText = (html: string) => html
  .replace(INLINE_TAG, "")
  .replace(/<[^>]*>/g, " ")
  .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, entity)
  .replace(/\s+/g, " ")
  .trim();

// Cuts at the last space at or before `max` characters; a text with no space there is cut at `max`.
export const cutOnWord = (text: string, max: number) => {
  if (text.length <= max) {
    return text;
  }
  const space = text.lastIndexOf(" ", max);
  return (space > 0 ? text.slice(0, space) : text.slice(0, max)).trimEnd();
};

// The whole words of `text` that fit in `max` characters; empty when not even the first word fits.
const wordsWithin = (text: string, max: number) => {
  if (text.length <= max) {
    return text;
  }
  const space = text.lastIndexOf(" ", max);
  return space > 0 ? text.slice(0, space).trimEnd() : "";
};

const promptOf = (authoredState: string) => {
  try {
    const state = JSON.parse(authoredState);
    return typeof state?.prompt === "string" ? plainText(state.prompt) : "";
  } catch (e) {
    return "";
  }
};

// Every visible question's authored prompt is kept; visible text blocks fill what is left, in
// authored order; the page name (else "Page <n>") stands in for an empty page. Question prompts take
// priority over text because simulation pages, such as Wildfire's (activity 14384, pages 164319 and
// 164320), run past 1,500 characters with their questions last, where a plain cut would drop them.
export function taskPrompt(activity: Activity, page: Page): string {
  const { orientation, body } = assemblePageContext(activity, page);
  const items = body
    .map(item => item.kind === "question" ? { question: true, text: promptOf(item.authoredState) }
      : item.kind === "text" ? { question: false, text: plainText(item.content) } : null)
    .filter((item): item is { question: boolean; text: string } => !!item && item.text !== "");

  const all = items.map(i => i.text).join(" ");
  if (all.length <= MAX_TASK_PROMPT) {
    return all || plainText(page.name ?? "") || `Page ${orientation.pageNumber}`;
  }
  const questions = items.filter(i => i.question).map(i => i.text).join(" ");
  if (questions.length >= MAX_TASK_PROMPT) {
    return cutOnWord(questions, MAX_TASK_PROMPT);
  }
  let room = MAX_TASK_PROMPT - questions.length;
  const kept: string[] = [];
  for (const item of items) {
    if (item.question) {
      kept.push(item.text);
    } else if (room > 1) {
      const text = wordsWithin(item.text, room - 1);
      if (text) {
        kept.push(text);
        room -= text.length + 1;
      }
    }
  }
  return kept.join(" ");
}
