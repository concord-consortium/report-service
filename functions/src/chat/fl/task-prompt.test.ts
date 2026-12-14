import { Activity, Page } from "../types";
import { MAX_TASK_PROMPT, cutOnWord, plainText, taskPrompt } from "./task-prompt";
import { loadActivity, pageOf } from "./test-activity";

const activity = loadActivity(14384);

const question = (prompt: string) => ({
  type: "ManagedInteractive",
  ref_id: `q-${prompt.length}`,
  name: "",
  is_hidden: false,
  library_interactive: { data: { enable_learner_state: true } },
  authored_state: JSON.stringify({ questionType: "open_response", prompt }),
});
const text = (content: string) => ({ type: "Embeddable::Xhtml", ref_id: `t-${content.length}`, is_hidden: false, content });
const page = (embeddables: object[], name = "Synthetic"): Page => ({
  id: 1, name, is_hidden: false, sections: [{ is_hidden: false, embeddables }],
} as unknown as Page);
const withPage = (p: Page): Activity => ({ ...activity, pages: [p] } as Activity);

const endsOnWord = (prompt: string, source: string) => {
  const next = source.charAt(source.indexOf(prompt) + prompt.length);
  return next === "" || next === " ";
};

describe("taskPrompt", () => {
  it("keeps every question prompt on a page longer than the cap and ends on a word", () => {
    const p = pageOf(activity, 164319);
    const prompt = taskPrompt(activity, p);
    expect(prompt.length).toBeLessThanOrEqual(MAX_TASK_PROMPT);
    const questions = p.sections.flatMap(s => s.embeddables)
      .filter((e: any) => e.type === "ManagedInteractive" && typeof e.authored_state === "string")
      .map((e: any) => JSON.parse(e.authored_state).prompt)
      .filter((q: unknown): q is string => typeof q === "string" && q !== "")
      .map(plainText);
    expect(questions).toHaveLength(4);
    for (const q of questions) {
      expect(prompt).toContain(q);
    }
    expect(prompt.startsWith("Wildfire behaviors depend on several environmental factors.")).toBe(true);
    expect(prompt).toContain("Read the instructions below and then set After the fires are done spreading");
  });

  it("fills the room the questions leave with text in authored order, cut on a word", () => {
    const q = "Q".repeat(1400);
    const first = "First block of text here.";
    const long = Array.from({ length: 40 }, (_, i) => `later${i}`).join(" ");
    const p = page([text(`<p>${first}</p>`), question(q), text(`<p>${long}</p>`), text("<p>Never reached.</p>")]);
    const prompt = taskPrompt(withPage(p), p);
    expect(prompt.length).toBeLessThanOrEqual(MAX_TASK_PROMPT);
    expect(prompt.startsWith(`${first} ${q} later0 `)).toBe(true);
    const tail = prompt.slice(`${first} ${q} `.length);
    expect(long.startsWith(tail)).toBe(true);
    expect(endsOnWord(tail, long)).toBe(true);
    expect(tail.length).toBeLessThan(long.length);
  });

  it("leaves out a text block whose first word does not fit the room", () => {
    const q = "Q".repeat(1490);
    const p = page([question(q), text("<p>Temperature rises</p>")]);
    expect(taskPrompt(withPage(p), p)).toBe(q);
  });

  it("cuts question prompts that alone exceed the cap on a word, adding no text", () => {
    const words = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const p = page([question(words), text("<p>Some text.</p>")]);
    const cut = taskPrompt(withPage(p), p);
    expect(words.length).toBeGreaterThan(1600);
    expect(cut.length).toBeLessThanOrEqual(MAX_TASK_PROMPT);
    expect(words.startsWith(cut)).toBe(true);
    expect(endsOnWord(cut, words)).toBe(true);
    expect(cut).not.toContain("Some text");
  });

  it("gives the whole text of a page under the cap in authored order", () => {
    const p = pageOf(activity, 164321);
    const prompt = taskPrompt(activity, p);
    expect(prompt.length).toBe(775);
    expect(prompt).toContain("In Zone 1, place a spark at the bottom of a mountain.");
    expect(prompt.startsWith("Wind and drought are just some of the factors")).toBe(true);
    expect(prompt).toContain("Take a snapshot of the model with the graph open. As you watched the simulation");
    expect(prompt.endsWith("which of the 3 elements of the fire triangle does topography change?")).toBe(true);
  });

  it("gives the page name for a page with nothing to say", () => {
    expect(taskPrompt(activity, pageOf(activity, 164325))).toBe("Summary Page");
  });

  it("gives Page <n> for an empty page with no name", () => {
    const p = page([], "");
    expect(taskPrompt(withPage(p), p)).toBe("Page 1");
  });

  it("strips tags and decodes entities", () => {
    const p = page([question("<p><b>Wind</b> &amp; slope&nbsp;&lt;both&gt;</p><p>people&rsquo;s homes &#8212; H<sub>2</sub>O &#x2019;</p>")]);
    expect(taskPrompt(withPage(p), p)).toBe("Wind & slope <both> people\u2019s homes \u2014 H2O \u2019");
  });

  it("leaves an entity it does not know as written", () => {
    expect(plainText("a &bogus; b &#0; c")).toBe("a &bogus; b &#0; c");
  });
});

describe("cutOnWord", () => {
  it("leaves a short text alone and cuts a long one at a space", () => {
    expect(cutOnWord("one two", 10)).toBe("one two");
    expect(cutOnWord("one two three", 9)).toBe("one two");
  });

  it("cuts a text with no space at the limit", () => {
    expect(cutOnWord("abcdefghij", 4)).toBe("abcd");
  });
});
