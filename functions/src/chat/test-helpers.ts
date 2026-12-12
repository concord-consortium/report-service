// Shared by the chat tests; not imported by function code.

// Serves activities from a stub instead of the network and records each fetched URL. `pageIds` maps an
// activity id to its page ids; a URL whose activity is not listed gets the first entry's pages. A
// `status` other than 200 answers every fetch with that error status and an empty HTML body. The jest
// env has no AbortController, which fetchWithGuards needs, so a no-op one is provided.
export const stubActivityFetch = (
  pageIds: string | Record<string, Array<string | number>>, opts: { status?: number } = {}
) => {
  const status = opts.status ?? 200;
  const byActivity = typeof pageIds === "string" ? { "*": [pageIds] } : pageIds;
  const fallback = Object.values(byActivity)[0] ?? [];
  const urls: string[] = [];
  const g = global as any;
  const restore = { fetch: g.fetch, AbortController: g.AbortController };
  if (!g.AbortController) {
    g.AbortController = class { public signal = undefined; public abort() { /* no-op */ } };
  }
  g.fetch = async (url: string) => {
    urls.push(url);
    if (status !== 200) {
      return { ok: false, status, headers: { get: () => "text/html" }, text: async () => "" };
    }
    const id = /\/activities\/([^/.]+)\.json$/.exec(url)?.[1] ?? "";
    const pages = (byActivity[id] ?? fallback).map(p => ({ id: p, is_hidden: false, sections: [] }));
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ version: 2, name: "stub", pages }),
    };
  };
  const restoreFetch = () => {
    g.fetch = restore.fetch;
    g.AbortController = restore.AbortController;
  };
  return Object.assign(restoreFetch, { urls });
};
