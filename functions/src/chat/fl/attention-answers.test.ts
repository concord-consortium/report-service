import * as fs from "fs";
import * as admin from "firebase-admin";
import * as path from "path";
import {
  DRAWING_NO_TEXT, SIGNAL_ANSWER_MAX, answerFields, answerHash, answerSignal, answersQuestionIdToRefId, atOrBefore,
  cutAnswer, restoredSignals,
} from "./attention-answers";
import { catalogTaskId } from "./staging-map";
import { stagingMapFixture } from "./test-activity";

const base = { question_id: "managed_interactive_1", id: "answer-1", submitted: null, report_state: "{}" };
const openResponse = (answer: string) => ({ ...base, type: "open_response_answer", answer });
const imageQuestion = (text: unknown, imageUrl: unknown) =>
  ({ ...base, type: "image_question_answer", answer: { text, image_url: imageUrl } });
const multipleChoice = (choiceIds: unknown, answerText = "") =>
  ({ ...base, type: "multiple_choice_answer", answer: { choice_ids: choiceIds }, answer_text: answerText });
const authoredChoices = {
  choices: [{ id: 1, content: "A", correct: true }, { id: "2", content: "B" }, { id: 3, content: "C" }],
};

describe("answersQuestionIdToRefId", () => {
  it("maps a stored answer's question id as the Activity Player does", () => {
    expect(answersQuestionIdToRefId("managed_interactive_123")).toBe("123-ManagedInteractive");
    expect(answersQuestionIdToRefId("mw_interactive_123")).toBe("123-MwInteractive");
    expect(answersQuestionIdToRefId("123-NotSnakeCase")).toBe("123-NotSnakeCase");
  });
});

describe("answerFields", () => {
  it("reads an open response's text", () => {
    expect(answerFields(openResponse("Plants need light"), {})).toEqual({ answerText: "Plants need light", cleared: false });
  });

  it("reads the chosen choices' authored text in choice_ids order, never answer_text's marks", () => {
    const fields = answerFields(multipleChoice(["3", "1"], "(correct) A, C"), authoredChoices);
    expect(fields).toEqual({ answerText: "C, A", cleared: false });
    expect(answerFields(multipleChoice(["1", "2"], "(correct) A, B"), authoredChoices))
      .toEqual({ answerText: "A, B", cleared: false });
  });

  it("skips a choice id the authored choices do not have", () => {
    expect(answerFields(multipleChoice(["9", "2"]), authoredChoices)).toEqual({ answerText: "B", cleared: false });
  });

  it("reads an emptied answer as cleared", () => {
    const emptied = [openResponse(""), imageQuestion("", ""), multipleChoice([]), multipleChoice("1")];
    expect(emptied.map(a => answerFields(a, authoredChoices))).toEqual(Array(4).fill({ cleared: true }));
  });

  it("reads an image question's text, or the drawing line when it has only an image", () => {
    expect(answerFields(imageQuestion("A tall tree", "https://img/1.png"), {}))
      .toEqual({ answerText: "A tall tree", cleared: false });
    expect(answerFields(imageQuestion("", "https://img/1.png"), {})).toEqual({ answerText: DRAWING_NO_TEXT, cleared: false });
    expect(DRAWING_NO_TEXT).toBe("(drawing, no text)");
  });

  it("cuts a text over 16,384 characters to 16,384", () => {
    expect(answerFields(openResponse("x".repeat(16_385)), {})).toEqual({ answerText: "x".repeat(16_384), cleared: false });
  });

  it("reads nothing from an interactive's state", () => {
    expect(answerFields({ ...base, type: "interactive_state", answer: "{}" }, {})).toBeUndefined();
  });
});

describe("cutAnswer", () => {
  it("cuts to the length both the signal's answer field and unsaved_answers' text allow", () => {
    const fixture = (...parts: string[]) => JSON.parse(fs.readFileSync(path.join(__dirname, ...parts), "utf8"));
    const signal = fixture("__fixtures__", "attention", "ap-attention-signals-text.json");
    const context = fixture("schemas", "ap.context.v1.schema.json");
    expect(signal.events.answer_saved.fields.answer.text).toBe(SIGNAL_ANSWER_MAX);
    expect(context.properties.unsaved_answers.items.anyOf[0].properties.text.maxLength).toBe(SIGNAL_ANSWER_MAX);
  });

  it("keeps an answer of 4,000 characters or fewer whole, tabs and line breaks included", () => {
    const text = "a\tb\r\nc".padEnd(4_000, "x");
    expect(cutAnswer(text)).toEqual({ answer: text });
  });

  it("sends the first 4,000 characters of a longer answer with over_length", () => {
    const text = "y".repeat(4_400);
    expect(cutAnswer(text)).toEqual({ answer: "y".repeat(4_000), over_length: true });
  });

  it("leaves out a character the cut would split", () => {
    const text = "z".repeat(3_999) + "\u{1F525}" + "z".repeat(10);
    expect(cutAnswer(text)).toEqual({ answer: "z".repeat(3_999), over_length: true });
  });

  it("stops before a [--name--] tag that the cut lands in or that comes earlier", () => {
    expect(cutAnswer("w".repeat(3_996) + "[--tag--]" + "w".repeat(100)))
      .toEqual({ answer: "w".repeat(3_996), over_length: true });
    expect(cutAnswer("before [--x--] " + "w".repeat(4_100))).toEqual({ answer: "before ", over_length: true });
  });

  it("stops before a control character other than a tab or line break", () => {
    expect(cutAnswer("ab\u0007" + "c".repeat(4_100))).toEqual({ answer: "ab", over_length: true });
  });

  it("sends no answer when nothing is left before the stop", () => {
    expect(cutAnswer("[--x--]" + "c".repeat(4_100))).toEqual({ over_length: true });
  });

  it("cuts a short answer at a tag or control character, which ForeverLearning refuses whole", () => {
    expect(cutAnswer("ok [--x--] more")).toEqual({ answer: "ok ", over_length: true });
    expect(cutAnswer("ok\u0007more")).toEqual({ answer: "ok", over_length: true });
  });
});

describe("answerHash", () => {
  it("tells an edit past character 4,000 from the text it replaces", () => {
    const long = "q".repeat(4_400);
    const edited = long.slice(0, 4_200) + "Q" + long.slice(4_201);
    expect(answerHash({ answerText: edited, cleared: false })).not.toBe(answerHash({ answerText: long, cleared: false }));
    expect(cutAnswer(edited)).toEqual(cutAnswer(long));
  });

  it("hashes a cleared answer apart from any text", () => {
    expect(answerHash({ cleared: true })).not.toBe(answerHash({ answerText: "cleared", cleared: false }));
    expect(answerHash({ cleared: true })).not.toBe(answerHash({ answerText: "", cleared: false }));
  });
});

describe("answer signals", () => {
  const at = new Date("2026-12-16T15:00:00.000Z");

  it("gives a forwarded save as saved by the user, with its text and no time before", () => {
    const { signal, sources, hash } = answerSignal("a1", at, "374894-ManagedInteractive",
      { answerText: "Synthetic answer B.", cleared: false });
    expect(signal).toEqual({
      eventId: "a1", type: "answer_saved", occurredAt: at.toISOString(), actor: "user",
      fields: { question_id: "374894-ManagedInteractive", origin: "saved", answer: "Synthetic answer B.", saved_before_ms: 0 },
    });
    expect(sources).toEqual([]);
    expect(hash).toBe(answerHash({ answerText: "Synthetic answer B.", cleared: false }));
  });

  it("gives a cleared save as cleared with no answer", () => {
    expect(answerSignal("a2", at, "q", { cleared: true }).signal.fields).toEqual({
      question_id: "q", origin: "cleared", saved_before_ms: 0,
    });
  });

  it("gives example 07's 4,400-character save the fields its upload carries", () => {
    const example = JSON.parse(fs.readFileSync(path.join(__dirname,
      "__fixtures__/attention/ap-example-attention-07-answer-over-4000-characters.json"), "utf8"));
    const sent = example.request.body.events.find((e: any) => e.type === "answer_saved");
    expect(example.answer_saved_call.text_characters).toBe(4_400);
    const text = sent.fields.answer + "x".repeat(4_400 - sent.fields.answer.length);
    const { signal } = answerSignal("a3", new Date(sent.occurred_at), sent.fields.question_id,
      { answerText: text, cleared: false });
    expect(signal.fields).toEqual(sent.fields);
    expect(signal.occurredAt).toBe(sent.occurred_at);
  });

  it("gives a 4,400-character save its first 4,000 characters and over_length", () => {
    expect(answerSignal("a3", at, "q", { answerText: "r".repeat(4_400), cleared: false }).signal.fields)
      .toMatchObject({ answer: "r".repeat(4_000), over_length: true });
  });

  it("dates a restored answer at the read, saved the read time less its last write before", () => {
    const restoredAt = admin.firestore.Timestamp.fromMillis(at.getTime());
    const [first, second] = restoredSignals("s1", {
      restoredAt,
      answers: [
        { questionId: "q1", fields: { answerText: "one", cleared: false }, updatedAt: at.getTime() - 90_000 },
        { questionId: "q2", fields: { answerText: "two", cleared: false }, updatedAt: at.getTime() + 5 },
      ],
    });
    expect(first.signal).toEqual({
      eventId: `s1:restored:${at.getTime()}:q1`, type: "answer_saved", occurredAt: at.toISOString(), actor: "system",
      fields: { question_id: "q1", origin: "restored", answer: "one", saved_before_ms: 90_000 },
    });
    expect(second.signal.fields.saved_before_ms).toBe(0);
    expect(first.sources).toEqual([]);
  });
});

describe("atOrBefore", () => {
  it("compares Firestore times to the nanosecond", () => {
    const t = (seconds: number, nanos: number) => new admin.firestore.Timestamp(seconds, nanos);
    expect(atOrBefore(t(10, 5), t(10, 5))).toBe(true);
    expect(atOrBefore(t(10, 4), t(10, 5))).toBe(true);
    expect(atOrBefore(t(10, 6), t(10, 5))).toBe(false);
    expect(atOrBefore(t(9, 999), t(10, 0))).toBe(true);
  });
});

describe("catalogTaskId", () => {
  const map = stagingMapFixture();
  const activity = map.activities[0];
  const page = activity.pages.find(p => Object.keys(p.task_ids).some(k => !k.startsWith("page:")))!;
  const stagingTask = Object.keys(page.task_ids).find(k => !k.startsWith("page:"))!;
  const place = { lessonId: activity.staging_lesson_id, activityId: activity.staging_activity_id, pageId: page.staging_page_id };

  it("translates a staging page's question through its task_ids", () => {
    expect(catalogTaskId(map, place, stagingTask)).toBe(page.task_ids[stagingTask]);
    expect(page.task_ids[stagingTask]).not.toBe(stagingTask);
  });

  it("gives nothing for a question or page the map lacks, and the same id off a mapped lesson", () => {
    expect(catalogTaskId(map, place, "999999-ManagedInteractive")).toBeUndefined();
    expect(catalogTaskId(map, { ...place, pageId: "1" }, stagingTask)).toBeUndefined();
    expect(catalogTaskId(map, { ...place, lessonId: "https://authoring.concord.org/api/v1/activities/14384.json" },
      "374894-ManagedInteractive")).toBe("374894-ManagedInteractive");
    expect(catalogTaskId(undefined, place, stagingTask)).toBe(stagingTask);
  });
});
