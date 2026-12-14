import { PermanentUnitError } from "../permanent-error";
import { ApCatalog } from "./catalog";
import { betweenTurnActivity, newInterval } from "./interval";
import { ContextInput, buildContext } from "./packet";
import { catalogFixture, loadActivity, pageOf } from "./test-activity";
import { validateContext } from "./validate";

const activity = loadActivity(14384);
const page = pageOf(activity, 164319);
const SEQUENCE_URL = "https://authoring.concord.org/api/v1/sequences/855.json";
const LESSON_ID = "https://authoring.concord.org/api/v1/activities/14384.json";

const input = (overrides: Partial<ContextInput> = {}, doc: object = {}): ContextInput => ({
  catalog: catalogFixture(),
  activity,
  page,
  doc: { activityId: "14384", pageId: "164319", pageVisitId: "pv-1", activityUrl: SEQUENCE_URL, ...doc },
  lessonId: LESSON_ID,
  trace: { clientRequestId: "req-1", investigationId: "inv-1", turn: 2 },
  between: betweenTurnActivity(newInterval("epoch-1")),
  ...overrides,
});

// A catalog whose activity 14384 sits in a second sequence too, so the doc's URL decides.
const twoSequences = (): ApCatalog => {
  const catalog = catalogFixture();
  catalog.registry.activities.find(a => a.activity_id === "14384")!.sequence_ids = ["900", "855"];
  return catalog;
};

describe("buildContext", () => {
  it("builds a valid packet for a page in the pinned catalog", () => {
    const packet = buildContext(input());
    expect(validateContext(packet)).toEqual({ ok: true, errors: [] });
    expect(packet).toEqual({
      schema_version: "ap.context_packet.v1",
      envelope: {
        catalog_version: "wildfire-20261201-v2",
        policy_ref: "wildfire-protection-v2",
        trace: { client_request_id: "req-1", investigation_id: "inv-1", turn: 2 },
      },
      trigger: { kind: "learner_text", origin: "chat" },
      activity_context: {
        source: { system: "concord.activity-player", lesson_id: LESSON_ID },
        sequence_id: "855",
        activity_id: "14384",
        page_id: "164319",
        page_visit_id: "pv-1",
        content_sha256: "86887a4137f9a80146abed51834ce8b90f7bceea38aa490364e65134da51a63f",
        task_id: "page:164319",
        task_prompt: expect.stringMatching(/^Wildfire behaviors depend on several environmental factors\..*Hint: Consider how much moisture is in the plants\.$/),
      },
      interactive_context: null,
      between_turn_activity: betweenTurnActivity(newInterval("epoch-1")),
      feedback_context: [],
    });
  });

  it("takes the sequence the doc's URL names when the catalog lists it", () => {
    expect(buildContext(input({ catalog: twoSequences() })).activity_context.sequence_id).toBe("855");
  });

  it("takes the catalog's first sequence for a standalone activity URL", () => {
    const packet = buildContext(input({ catalog: twoSequences() }, { activityUrl: LESSON_ID }));
    expect(packet.activity_context.sequence_id).toBe("900");
  });

  it("takes the catalog's first sequence when the doc's sequence is not listed", () => {
    const packet = buildContext(input({ catalog: twoSequences() },
      { activityUrl: "https://authoring.concord.org/api/v1/sequences/856.json" }));
    expect(packet.activity_context.sequence_id).toBe("900");
  });

  it.each([
    ["an activity", { activityId: "99999" }],
    ["a page", { pageId: "164325" }],
  ] as Array<[string, object]>)("refuses %s the catalog does not list", (_, doc) => {
    let error: unknown;
    try {
      buildContext(input({}, doc));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(PermanentUnitError);
    expect((error as PermanentUnitError).code).toBe("CATALOG_MISMATCH");
  });
});
