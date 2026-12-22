// Fetch-hardening unit tests: pure, no emulator or network. The test environment
// (test-env/node22-environment.js) supplies Node 22's fetch, which each test replaces with a stub.
import {
  AUTHORING_HOSTS,
  FETCH_TIMEOUT_MS,
  resolveActivityUrl,
  defaultActivityUrl,
  unitActivityUrl,
  parseActivityResource,
  fetchWithGuards,
  getActivityResource,
  clearActivityCache,
} from "./fetch-activity";
import { ChatTurnError } from "./codes";
import { PermanentUnitError } from "./permanent-error";

describe("FETCH_TIMEOUT_MS", () => {
  it("is exported as a timeout in milliseconds, for scripts/seed-chat-assistants.js", () => {
    expect(FETCH_TIMEOUT_MS).toBeGreaterThanOrEqual(1000);
  });
});

describe("unitActivityUrl", () => {
  const doc = (data: Record<string, unknown>) => ({ get: (k: string) => data[k] });
  const STAGING = "authoring.lara.staging.concord.org";

  it("fetches from the doc's own allowlisted host, whatever the default", () => {
    expect(unitActivityUrl(doc({ activityUrl: "https://authoring.concord.org/activities/9", activityId: 9 }), "9", STAGING))
      .toBe("https://authoring.concord.org/api/v1/activities/9.json");
  });

  it.each<[string, Record<string, unknown>]>([["no activityUrl", {}], ["an empty activityUrl", { activityUrl: "" }]])(
    "falls back to the default host for a doc with %s", (_label, data) => {
      expect(unitActivityUrl(doc(data), "9", STAGING)).toBe(`https://${STAGING}/api/v1/activities/9.json`);
    });

  it("checks a doc with no activityId against the given activity", () => {
    expect(unitActivityUrl(doc({ activityUrl: `https://${STAGING}/activities/9` }), "9"))
      .toBe(`https://${STAGING}/api/v1/activities/9.json`);
  });

  it("refuses a doc whose activityId is another activity's", () => {
    expect(() => unitActivityUrl(doc({ activityUrl: "https://authoring.concord.org/activities/9", activityId: 8 }), "9"))
      .toThrow(PermanentUnitError);
  });
});

describe("resolveActivityUrl", () => {
  const base = { messageActivityId: "9", paramActivityId: "9" };

  it("accepts an allowlisted https authoring URL and returns the canonical single-activity URL", () => {
    const url = resolveActivityUrl({ ...base, activityUrl: "https://authoring.concord.org/activities/9" });
    expect(url).toBe("https://authoring.concord.org/api/v1/activities/9.json");
  });

  it("builds the fetch URL from the trusted host + the caller's activityId, ignoring the raw client path", () => {
    // even a weird client path resolves to the canonical api URL for the path-param id
    const url = resolveActivityUrl({ ...base, activityUrl: "https://authoring.concord.org/anything/here?x=1" });
    expect(url).toBe("https://authoring.concord.org/api/v1/activities/9.json");
  });

  it("rejects a non-https URL", () => {
    expect(() => resolveActivityUrl({ ...base, activityUrl: "http://authoring.concord.org/activities/9" }))
      .toThrow(/https/);
  });

  it("rejects a host not on the allowlist (SSRF guard)", () => {
    expect(() => resolveActivityUrl({ ...base, activityUrl: "https://169.254.169.254/latest/meta-data" }))
      .toThrow(/disallowed activity host/);
    expect(() => resolveActivityUrl({ ...base, activityUrl: "https://evil.example.com/activities/9.json" }))
      .toThrow(/disallowed activity host/);
  });

  it("codes every rejection ACTIVITY_FETCH_FAILED as a permanent error", () => {
    const rejections = [
      { ...base, activityUrl: "not a url" },
      { ...base, activityUrl: "http://authoring.concord.org/api/v1/activities/9.json" },
      { ...base, activityUrl: "https://evil.example.com/api/v1/activities/9.json" },
      { ...base, activityUrl: "https://authoring.concord.org/api/v1/activities/10.json", messageActivityId: "10" },
    ];
    for (const r of rejections) {
      let err: any;
      try {
        resolveActivityUrl(r);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(PermanentUnitError);
      expect(err.code).toBe("ACTIVITY_FETCH_FAILED");
    }
  });

  it("rejects a non-URL string", () => {
    expect(() => resolveActivityUrl({ ...base, activityUrl: "not a url" })).toThrow(/invalid activityUrl/);
  });

  it("rejects a message activityId that disagrees with the caller's", () => {
    expect(() => resolveActivityUrl({
      activityUrl: "https://authoring.concord.org/activities/9",
      messageActivityId: "42",
      paramActivityId: "9",
    })).toThrow(/activityId mismatch/);
  });

  it("defaultActivityUrl uses the first allowlisted host (log-first path, no client input)", () => {
    expect(defaultActivityUrl("9")).toBe(`https://${AUTHORING_HOSTS[0]}/api/v1/activities/9.json`);
  });

  it("defaultActivityUrl honours a configured allowlisted host so staging fetches staging authoring", () => {
    const staging = "authoring.lara.staging.concord.org";
    expect(defaultActivityUrl("9", staging)).toBe(`https://${staging}/api/v1/activities/9.json`);
  });

  it("defaultActivityUrl ignores a non-allowlisted configured host (a bad .env can't widen the target)", () => {
    expect(defaultActivityUrl("9", "evil.example.com"))
      .toBe(`https://${AUTHORING_HOSTS[0]}/api/v1/activities/9.json`);
  });

  it("defaultActivityUrl falls back to the default host when the config value is empty", () => {
    expect(defaultActivityUrl("9", "")).toBe(`https://${AUTHORING_HOSTS[0]}/api/v1/activities/9.json`);
  });

  it("defaultActivityUrl still encodes the path activityId", () => {
    expect(defaultActivityUrl("9/../evil", "authoring.lara.staging.concord.org"))
      .toBe("https://authoring.lara.staging.concord.org/api/v1/activities/9%2F..%2Fevil.json");
  });
});

describe("parseActivityResource shape checks", () => {
  it("rejects a non-JSON content-type", () => {
    expect(() => parseActivityResource({ contentType: "text/html", body: "{}" })).toThrow(/non-JSON/);
  });

  it("codes every shape failure ACTIVITY_FETCH_FAILED", () => {
    const bad = [
      { contentType: "text/html", body: "{}" },
      { contentType: "application/json", body: "{" },
      { contentType: "application/json", body: "3" },
      { contentType: "application/json", body: "{}" },
    ];
    for (const fetched of bad) {
      let err: any;
      try {
        parseActivityResource(fetched);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ChatTurnError);
      expect(err.code).toBe("ACTIVITY_FETCH_FAILED");
    }
  });

  it("rejects invalid JSON", () => {
    expect(() => parseActivityResource({ contentType: "application/json", body: "{not json" }))
      .toThrow(/not valid JSON/);
  });

  it("rejects a lookalike content-type (application/jsonp)", () => {
    expect(() => parseActivityResource({ contentType: "application/jsonp", body: "{}" })).toThrow(/non-JSON/);
  });

  it("rejects JSON that is not a LARA resource (no pages, not v1)", () => {
    expect(() => parseActivityResource({ contentType: "application/json", body: JSON.stringify({ foo: 1 }) }))
      .toThrow(/not a LARA resource/);
  });

  it("rejects a v2 resource whose `pages` is not an array", () => {
    expect(() => parseActivityResource({ contentType: "application/json", body: JSON.stringify({ version: 2, pages: "nope" }) }))
      .toThrow(/not a LARA resource/);
  });

  it("passes a v2 resource through unchanged", () => {
    const v2 = { version: 2, name: "A", pages: [] };
    const out: any = parseActivityResource({ contentType: "application/json; charset=utf-8", body: JSON.stringify(v2) });
    expect(out.version).toBe(2);
    expect(out.name).toBe("A");
  });

  it("runs a v1 resource through convertLegacyResource", () => {
    const v1 = { version: 1, name: "Legacy", pages: [], plugins: [] };
    const out: any = parseActivityResource({ contentType: "application/json", body: JSON.stringify(v1) });
    expect(out.version).toBe(2); // convert bumps version to 2
  });
});

// Minimal fake Response helpers for fetchWithGuards.
function textResponse(body: string, opts: { ok?: boolean; status?: number; contentType?: string } = {}) {
  return {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    headers: { get: (h: string) => (h.toLowerCase() === "content-type" ? (opts.contentType ?? "application/json") : null) },
    text: async () => body,
    // no `body` stream → readBodyWithCap falls back to text()
  };
}

function streamResponse(chunks: Uint8Array[], opts: { contentType?: string } = {}) {
  let i = 0;
  return {
    ok: true,
    status: 200,
    headers: { get: (h: string) => (h.toLowerCase() === "content-type" ? (opts.contentType ?? "application/json") : null) },
    body: {
      getReader: () => ({
        read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true, value: undefined }),
        cancel: async () => undefined,
      }),
    },
  };
}

describe("fetchWithGuards", () => {
  const realFetch = (global as any).fetch;
  afterEach(() => { (global as any).fetch = realFetch; });

  it("returns content-type + capped body (text fallback path)", async () => {
    (global as any).fetch = jest.fn(async () => textResponse('{"ok":true}', { contentType: "application/json" }));
    const out = await fetchWithGuards("https://authoring.concord.org/x.json", { timeoutMs: 1000, maxBytes: 1000 });
    expect(out.contentType).toContain("application/json");
    expect(out.body).toBe('{"ok":true}');
  });

  it("throws on a non-2xx status", async () => {
    (global as any).fetch = jest.fn(async () => textResponse("nope", { ok: false, status: 404 }));
    await expect(fetchWithGuards("https://authoring.concord.org/x.json", { timeoutMs: 1000, maxBytes: 1000 }))
      .rejects.toThrow(/404/);
  });

  it("codes a size-cap failure ACTIVITY_FETCH_FAILED", async () => {
    (global as any).fetch = jest.fn(async () => textResponse("x".repeat(50), { contentType: "application/json" }));
    const err = await fetchWithGuards("https://authoring.concord.org/x.json", { timeoutMs: 1000, maxBytes: 10 })
      .catch(e => e);
    expect(err).toBeInstanceOf(ChatTurnError);
    expect(err.code).toBe("ACTIVITY_FETCH_FAILED");
    expect(err.message).toBe("resource exceeds size cap");
  });

  it("codes a non-2xx status ACTIVITY_FETCH_FAILED, keeping the message", async () => {
    (global as any).fetch = jest.fn(async () => textResponse("nope", { ok: false, status: 503 }));
    const err = await fetchWithGuards("https://authoring.concord.org/x.json", { timeoutMs: 1000, maxBytes: 1000 })
      .catch(e => e);
    expect(err).toBeInstanceOf(ChatTurnError);
    expect(err.code).toBe("ACTIVITY_FETCH_FAILED");
    expect(err.message).toBe("activity fetch failed: 503");
  });

  it("codes a rejected fetch (a timeout's abort) ACTIVITY_FETCH_FAILED, keeping the message", async () => {
    (global as any).fetch = jest.fn(async () => {
      const abort = new Error("The operation was aborted");
      abort.name = "AbortError";
      throw abort;
    });
    const err = await fetchWithGuards("https://authoring.concord.org/x.json", { timeoutMs: 1000, maxBytes: 1000 })
      .catch(e => e);
    expect(err).toBeInstanceOf(ChatTurnError);
    expect(err.code).toBe("ACTIVITY_FETCH_FAILED");
    expect(err.message).toBe("The operation was aborted");
  });

  it("enforces the size cap on the text fallback path", async () => {
    (global as any).fetch = jest.fn(async () => textResponse("x".repeat(50), { contentType: "application/json" }));
    await expect(fetchWithGuards("https://authoring.concord.org/x.json", { timeoutMs: 1000, maxBytes: 10 }))
      .rejects.toThrow(/size cap/);
  });

  it("caps the text fallback path by BYTES, not UTF-16 code units", async () => {
    // 5 "€" = 5 code units but 15 bytes; a code-unit check (5 <= 10) would wrongly pass.
    (global as any).fetch = jest.fn(async () => textResponse("€".repeat(5), { contentType: "application/json" }));
    await expect(fetchWithGuards("https://authoring.concord.org/x.json", { timeoutMs: 1000, maxBytes: 10 }))
      .rejects.toThrow(/size cap/);
  });

  it("enforces the size cap while STREAMING (aborts mid-stream)", async () => {
    const chunk = new Uint8Array(8);
    (global as any).fetch = jest.fn(async () => streamResponse([chunk, chunk, chunk])); // 24 bytes
    await expect(fetchWithGuards("https://authoring.concord.org/x.json", { timeoutMs: 1000, maxBytes: 10 }))
      .rejects.toThrow(/size cap/);
  });

  it("streams a small body under the cap", async () => {
    const enc = new TextEncoder();
    (global as any).fetch = jest.fn(async () => streamResponse([enc.encode('{"a":'), enc.encode("1}")]));
    const out = await fetchWithGuards("https://authoring.concord.org/x.json", { timeoutMs: 1000, maxBytes: 1000 });
    expect(out.body).toBe('{"a":1}');
  });
});

describe("getActivityResource cache", () => {
  const realFetch = (global as any).fetch;
  afterEach(() => { (global as any).fetch = realFetch; clearActivityCache(); });

  it("fetches once and serves the cache within the TTL", async () => {
    const v2 = { version: 2, name: "Cached", pages: [] };
    const spy = jest.fn(async () => textResponse(JSON.stringify(v2), { contentType: "application/json" }));
    (global as any).fetch = spy;
    const url = "https://authoring.concord.org/api/v1/activities/9.json";
    const a = await getActivityResource(url, { ttlMs: 60000 });
    const b = await getActivityResource(url, { ttlMs: 60000 });
    expect((a as any).name).toBe("Cached");
    expect(b).toBe(a); // same cached object
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("ends a fetch by a timeoutMs shorter than its own", async () => {
    (global as any).fetch = jest.fn((_url: string, init: RequestInit) => new Promise((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    const started = Date.now();
    await expect(getActivityResource("https://authoring.concord.org/api/v1/activities/9.json", { timeoutMs: 50 }))
      .rejects.toMatchObject({ code: "ACTIVITY_FETCH_FAILED" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("fails without fetching when no time is left, and still serves the cache", async () => {
    const spy = jest.fn(async () => textResponse(JSON.stringify({ version: 2, name: "X", pages: [] }), { contentType: "application/json" }));
    (global as any).fetch = spy;
    const url = "https://authoring.concord.org/api/v1/activities/9.json";
    await expect(getActivityResource(url, { timeoutMs: 0 })).rejects.toMatchObject({ code: "ACTIVITY_FETCH_FAILED" });
    expect(spy).not.toHaveBeenCalled();
    await getActivityResource(url);
    expect((await getActivityResource(url, { timeoutMs: 0 }) as any).name).toBe("X");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("re-fetches after the TTL expires", async () => {
    const spy = jest.fn(async () => textResponse(JSON.stringify({ version: 2, name: "X", pages: [] }), { contentType: "application/json" }));
    (global as any).fetch = spy;
    const url = "https://authoring.concord.org/api/v1/activities/9.json";
    await getActivityResource(url, { ttlMs: 0 }); // ttl 0 → always stale
    await getActivityResource(url, { ttlMs: 0 });
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
