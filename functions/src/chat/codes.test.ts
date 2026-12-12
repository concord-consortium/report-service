import { ChatTurnError, asProviderError, errorCodeOf } from "./codes";
import { PermanentUnitError } from "./permanent-error";

describe("errorCodeOf", () => {
  it("reads a ChatTurnError's code", () => {
    expect(errorCodeOf(new ChatTurnError("PAGE_NOT_ENABLED", "x"))).toBe("PAGE_NOT_ENABLED");
  });

  it("reads a coded PermanentUnitError's code", () => {
    expect(errorCodeOf(new PermanentUnitError("x", "PAGE_NOT_FOUND"))).toBe("PAGE_NOT_FOUND");
  });

  it("gives INTERNAL_ERROR for an uncoded PermanentUnitError and a plain Error", () => {
    expect(errorCodeOf(new PermanentUnitError("x"))).toBe("INTERNAL_ERROR");
    expect(errorCodeOf(new Error("x"))).toBe("INTERNAL_ERROR");
  });
});

describe("asProviderError", () => {
  it("returns the call's value", async () => {
    await expect(asProviderError(async () => 7)).resolves.toBe(7);
  });

  it("passes a ChatTurnError and a PermanentUnitError through unchanged", async () => {
    const turn = new ChatTurnError("ACTIVITY_FETCH_FAILED", "fetch");
    const permanent = new PermanentUnitError("page", "PAGE_NOT_FOUND");
    await expect(asProviderError(async () => { throw turn; })).rejects.toBe(turn);
    await expect(asProviderError(async () => { throw permanent; })).rejects.toBe(permanent);
  });

  it("turns any other error into PROVIDER_ERROR with its message", async () => {
    const err = await asProviderError(async () => { throw new Error("openai 500"); }).catch(e => e);
    expect(err).toBeInstanceOf(ChatTurnError);
    expect(err.code).toBe("PROVIDER_ERROR");
    expect(err.message).toBe("openai 500");
  });
});
