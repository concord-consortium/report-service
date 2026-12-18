// The config doc is absent, so the wrapper's loader answers with an empty index.
jest.mock("firebase-admin", () => ({
  firestore: () => ({ doc: () => ({ get: async () => ({ data: () => undefined }) }) }),
}));
jest.mock("firebase-functions", () => {
  class HttpsError extends Error {
    constructor(public code: string, message: string) {
      super(message);
    }
  }
  return { https: { HttpsError, onCall: (handler: unknown) => handler } };
});

import { matchAssistant, matchAssistantHandler } from "./match-assistant";
import { AssistantIndex, indexAssistants } from "./chat/assistants";

const index: AssistantIndex = indexAssistants({
  assistants: [{
    id: "wildfire-855", enabled: true, provider: "foreverlearning", intro: "Hi", view: "page",
    studentCanChooseView: true, forwardLogsWhileClosed: false, pageIds: [164319],
  }],
  resources: [{ key: "authoring.concord.org/sequences/855", assistantId: "wildfire-855" }],
});
const loadIndex = async () => index;
const AUTH = { uid: "learner-1" };

describe("matchAssistantHandler", () => {
  it("rejects a caller with no auth as unauthenticated, without reading the config", async () => {
    const spy = jest.fn(loadIndex);
    const err = await matchAssistantHandler({ resourceUrl: "https://authoring.concord.org/sequences/855" }, undefined,
      spy).catch(e => e);
    expect(err.code).toBe("unauthenticated");
    expect(spy).not.toHaveBeenCalled();
  });

  it("passes the callable context's auth to the handler", async () => {
    const data = { resourceUrl: "https://authoring.concord.org/sequences/855" };
    const err = await (matchAssistant as any)(data, {}).catch((e: any) => e);
    expect(err.code).toBe("unauthenticated");
    await expect((matchAssistant as any)(data, { auth: AUTH })).resolves.toBeNull();
  });

  it("returns the matched entry's settings", async () => {
    await expect(matchAssistantHandler({ resourceUrl: "https://authoring.concord.org/sequences/855" }, AUTH, loadIndex))
      .resolves.toEqual({
        provider: "foreverlearning", intro: "Hi", view: "page", studentCanChooseView: true,
        forwardLogsWhileClosed: false, uploadInteractiveState: false, pageIds: [164319],
      });
  });

  it("returns null for no match and for a non-string resourceUrl", async () => {
    await expect(matchAssistantHandler({ resourceUrl: "https://authoring.concord.org/sequences/1" }, AUTH, loadIndex))
      .resolves.toBeNull();
    await expect(matchAssistantHandler({ resourceUrl: 855 }, AUTH, loadIndex)).resolves.toBeNull();
    await expect(matchAssistantHandler(undefined, AUTH, loadIndex)).resolves.toBeNull();
  });
});
