// The one resource-URL normalizer: the seed script, matchAssistant and turn routing all key
// entries by its output, which is what keeps the lookup and routing in agreement.
const RESOURCE_PATH = /^\/(?:api\/v1\/)?(activities|sequences)\/(\d+)(?:\.json)?\/?$/;

export function normalizeResourceUrl(url: unknown): string | null {
  if (typeof url !== "string" || url === "") {
    return null;
  }
  let u: URL;
  try {
    u = new URL(url);
  } catch (e) {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    return null;
  }
  const m = RESOURCE_PATH.exec(u.pathname);
  if (!m) {
    return null;
  }
  // Leading zeros are dropped so a padded id keys the same entry as the integer id a turn routes by.
  return `${u.hostname.toLowerCase()}/${m[1]}/${m[2].replace(/^0+(?=\d)/, "")}`;
}

export function activityKey(host: string, activityId: string | number): string {
  return `${host.toLowerCase()}/activities/${activityId}`;
}
