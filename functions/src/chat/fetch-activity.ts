// Server-side activity fetch + cache + legacy convert, with SSRF/content-swap hardening.
//
// The activityUrl + activityId ride on a client-writable message doc, so the function is a confused
// deputy unless it validates them before fetching. Hardening:
//   - require https + an AUTHORING_HOSTS allowlist (reject arbitrary/internal/metadata hosts);
//   - take the activityId from the caller (the path segment on the per-page path, the rules-checked
//     integer field on the learner path) and, on the per-page path, assert the message's copy matches;
//   - build the fetch URL from the trusted host + that activityId (never the raw client string);
//   - guard the fetch with a timeout, a streamed size cap, a content-type check, and a minimal
//     version/pages shape check before convert/assembly.
// version===1 resources are run through the lifted convertLegacyResource; v2 pass through. Results are
// cached by URL (module-level, per-instance) with a TTL so a mid-pilot author edit self-heals.
import { convertLegacyResource } from "./convert";
import { ChatTurnError } from "./codes";
import { PermanentUnitError } from "./permanent-error";
import { Activity } from "./types";

// Only these hosts may be fetched (the authoring hosts). https is also required.
export const AUTHORING_HOSTS = ["authoring.concord.org", "authoring.lara.staging.concord.org"];

// Fetch guardrails (defaults).
export const FETCH_TIMEOUT_MS = 8000;
const FETCH_MAX_BYTES = 5_000_000; // ~5 MB — real single-activity payloads are ~125–140 KB
// cache TTL so a warm instance re-fetches after an author edit instead of serving stale forever.
const CACHE_TTL_MS = 5 * 60 * 1000;

export interface FetchGuardOptions {
  timeoutMs: number;
  maxBytes: number;
}

export interface FetchedBody {
  contentType: string;
  body: string;
}

// Validate the client-supplied fetch target and return the SAFE canonical activity URL to fetch.
// Throws on a non-URL, non-https, disallowed host, or an activityId that disagrees with the caller's.
export function resolveActivityUrl(params: {
  activityUrl: string;
  messageActivityId: string;
  paramActivityId: string;
}): string {
  const { activityUrl, messageActivityId, paramActivityId } = params;
  // All four rejections below are PermanentUnitError: they are decided entirely by fields ON the
  // message doc, so re-running against the same doc always fails the same way. See permanent-error.ts.
  let u: URL;
  try {
    u = new URL(activityUrl);
  } catch (e) {
    throw new PermanentUnitError("invalid activityUrl", "ACTIVITY_FETCH_FAILED");
  }
  if (u.protocol !== "https:") {
    throw new PermanentUnitError("activityUrl must use https", "ACTIVITY_FETCH_FAILED");
  }
  if (!AUTHORING_HOSTS.includes(u.hostname)) {
    throw new PermanentUnitError(`disallowed activity host: ${u.hostname}`, "ACTIVITY_FETCH_FAILED");
  }
  if (String(messageActivityId) !== String(paramActivityId)) {
    throw new PermanentUnitError("activityId mismatch", "ACTIVITY_FETCH_FAILED");
  }
  // Build the URL from the trusted host + the caller's id, not the raw client string.
  return `https://${u.hostname}/api/v1/activities/${encodeURIComponent(paramActivityId)}.json`;
}

// The activity URL a unit fetches: its first doc's own activityUrl, whatever its kind. Logs from older
// Activity Player builds carry none; only those fall back to the project's authoring host.
export function unitActivityUrl(doc: { get(field: string): any }, activityId: string, defaultHost?: string): string {
  const activityUrl = doc.get("activityUrl");
  if (typeof activityUrl === "string" && activityUrl !== "") {
    return resolveActivityUrl({ activityUrl, messageActivityId: String(doc.get("activityId") ?? activityId), paramActivityId: activityId });
  }
  return defaultActivityUrl(activityId, defaultHost);
}

// The canonical fetch URL for the default authoring host, for the log-first path where no user
// message (and so no client activityUrl) exists yet. There is no client-controlled input here and no
// SSRF surface: `host` comes from server-side config (the AUTHORING_HOST param, per-project), and is
// still checked against the allowlist so a misconfigured .env can't widen the fetch target.
//
// The host MUST track the deployment environment. Hardcoding AUTHORING_HOSTS[0] made report-service-dev
// fetch PRODUCTION authoring for every log-first turn, where the same activity id is an unrelated
// activity — so findPage threw "no visible page matches pageId N" and the turn died with status:"error".
export function defaultActivityUrl(paramActivityId: string, host?: string): string {
  const trustedHost = host && AUTHORING_HOSTS.includes(host) ? host : AUTHORING_HOSTS[0];
  return `https://${trustedHost}/api/v1/activities/${encodeURIComponent(paramActivityId)}.json`;
}

// Read a Response body enforcing a hard byte cap, streaming when a reader is available (real fetch) and
// falling back to text() otherwise (test stubs). Throws if the cap is exceeded.
async function readBodyWithCap(resp: Response, maxBytes: number): Promise<string> {
  const body: any = (resp as any).body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    let text = "";
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new ChatTurnError("ACTIVITY_FETCH_FAILED", "resource exceeds size cap");
        }
        text += decoder.decode(value, { stream: true });
      }
    }
    text += decoder.decode();
    return text;
  }
  const fallback = await resp.text();
  // byte length (not .length, which counts UTF-16 code units) for parity with the streaming branch.
  if (Buffer.byteLength(fallback) > maxBytes) {
    throw new ChatTurnError("ACTIVITY_FETCH_FAILED", "resource exceeds size cap");
  }
  return fallback;
}

// Thin fetch wrapper: AbortController timeout + streamed size cap. Returns the content-type and
// the (capped) body text. Rejects on a non-2xx status. Every failure, a timeout's abort and a network
// error included, is an ACTIVITY_FETCH_FAILED ChatTurnError, so a retry may fix it.
export async function fetchWithGuards(url: string, opts: FetchGuardOptions): Promise<FetchedBody> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    const resp = await fetch(url, { signal: controller.signal, redirect: "error" });
    if (!resp.ok) {
      throw new ChatTurnError("ACTIVITY_FETCH_FAILED", `activity fetch failed: ${resp.status}`);
    }
    const contentType = resp.headers.get("content-type") || "";
    const body = await readBodyWithCap(resp, opts.maxBytes);
    return { contentType, body };
  } catch (e: any) {
    if (e instanceof ChatTurnError) {
      throw e;
    }
    throw new ChatTurnError("ACTIVITY_FETCH_FAILED", String(e?.message || e));
  } finally {
    clearTimeout(timer);
  }
}

// Parse + validate a fetched body into an Activity (converting a v1 legacy resource). Separated from the
// network so it is unit-testable. Throws on non-JSON, invalid JSON, or a non-LARA shape.
export function parseActivityResource(fetched: FetchedBody): Activity {
  // Compare the bare MIME type (drop any ";charset=…" params) so "application/json; charset=utf-8" passes
  // but a lookalike like "application/jsonp" does not.
  const mimeType = fetched.contentType.split(";")[0].trim().toLowerCase();
  if (mimeType !== "application/json") {
    throw new ChatTurnError("ACTIVITY_FETCH_FAILED", "non-JSON resource");
  }
  let raw: any;
  try {
    raw = JSON.parse(fetched.body);
  } catch (e) {
    throw new ChatTurnError("ACTIVITY_FETCH_FAILED", "resource is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null) {
    throw new ChatTurnError("ACTIVITY_FETCH_FAILED", "not a LARA resource");
  }
  // A v1 legacy resource is validated + normalized by convertLegacyResource; a v2 resource must already
  // carry a `pages` ARRAY (getVisiblePages assumes it) — a missing/mis-typed `pages` is not a LARA resource.
  const isLegacy = raw.version === 1;
  if (!isLegacy && !Array.isArray(raw.pages)) {
    throw new ChatTurnError("ACTIVITY_FETCH_FAILED", "not a LARA resource");
  }
  return (isLegacy ? convertLegacyResource(raw) : raw) as Activity;
}

interface CacheEntry {
  resource: Activity;
  fetchedAt: number;
}
const activityCache = new Map<string, CacheEntry>();

// Fetch (or serve cached) the converted Activity for an already-resolved, allowlisted URL. A `timeoutMs`
// can shorten the fetch's timeout, never lengthen it; with none left, a fetch the cache cannot answer fails
// without being made.
export async function getActivityResource(
  safeUrl: string,
  opts: { ttlMs?: number; guards?: FetchGuardOptions; timeoutMs?: number } = {}
): Promise<Activity> {
  const ttlMs = opts.ttlMs ?? CACHE_TTL_MS;
  const cached = activityCache.get(safeUrl);
  if (cached && Date.now() - cached.fetchedAt < ttlMs) {
    return cached.resource;
  }
  if (opts.timeoutMs !== undefined && opts.timeoutMs <= 0) {
    throw new ChatTurnError("ACTIVITY_FETCH_FAILED", "no time left for the activity fetch");
  }
  const guards = opts.guards
    ?? { timeoutMs: Math.min(FETCH_TIMEOUT_MS, opts.timeoutMs ?? FETCH_TIMEOUT_MS), maxBytes: FETCH_MAX_BYTES };
  const fetched = await fetchWithGuards(safeUrl, guards);
  const resource = parseActivityResource(fetched);
  activityCache.set(safeUrl, { resource, fetchedAt: Date.now() });
  return resource;
}

// Test/maintenance seam — clear the per-instance cache.
export function clearActivityCache(): void {
  activityCache.clear();
}
