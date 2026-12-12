export const LEARNER_FIELDS = ["platform_user_id", "platform_id", "context_id", "resource_link_id"];

// The owner fields copied off a client doc onto the docs the backend writes, so the client's
// owner-filtered reads (studentWorkRead) can see them.
export function pickOwnerFields(data: any): Record<string, any> {
  if (data?.run_key) {
    return { run_key: data.run_key };
  }
  const out: Record<string, any> = {};
  for (const f of LEARNER_FIELDS) {
    if (data?.[f] !== undefined) {
      out[f] = data[f];
    }
  }
  return out;
}

// True when `doc` belongs to the owner recorded on the conversation. platform_user_id is compared
// as a string, as the rules do; a field the owner record lacks is not compared.
export function sameOwner(owner: Record<string, any>, doc: any): boolean {
  const keys = Object.keys(owner);
  if (keys.length === 0) {
    return false;
  }
  return keys.every(k => String(owner[k]) === String(doc?.[k]))
    && (owner.run_key !== undefined) === (doc?.run_key !== undefined);
}
