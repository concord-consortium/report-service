export type ConversationType = "anonymous" | "legacyLearner" | "learner";

export interface Conversation {
  type: ConversationType;
  parentPath: string;
  source: string;
  uid?: string;
  offeringId?: string;
  key?: string;
  activityId?: string;
  pageId?: string;
}

export interface LegacyParams {
  source: string;
  key: string;
  activityId: string;
  pageId: string;
}

export interface LearnerParams {
  source: string;
  uid: string;
  offeringId: string;
}

// A per-page conversation under chats/{key}/activities/{activityId}/pages/{pageId}: anonymous when the
// doc carries a run_key, else an old-path learner conversation.
export function legacyConversation(params: LegacyParams, doc: any): Conversation {
  const { source, key, activityId, pageId } = params;
  return {
    type: doc?.run_key ? "anonymous" : "legacyLearner",
    parentPath: `sources/${source}/chats/${key}/activities/${activityId}/pages/${pageId}`,
    source, key, activityId, pageId,
  };
}

// A learner's conversation for one offering, across every activity and page in it.
export function learnerConversation(params: LearnerParams): Conversation {
  const { source, uid, offeringId } = params;
  return {
    type: "learner",
    parentPath: `sources/${source}/chats/${uid}/offerings/${offeringId}`,
    source, uid, offeringId,
  };
}

export function isLearnerConversation(c: Conversation): boolean {
  return c.type === "learner";
}

export interface Place {
  activityId: string;
  pageKey: string;
}

// The activity and page a doc belongs to, as the strings fetches and state key on: the path's on
// an anonymous or old conversation, else the doc's own integer fields (required by the rules).
export function placeOf(c: Conversation, doc: any): Place | null {
  if (c.activityId !== undefined && c.pageId !== undefined) {
    return { activityId: c.activityId, pageKey: c.pageId };
  }
  if (!Number.isInteger(doc?.activityId) || !Number.isInteger(doc?.pageId)) {
    return null;
  }
  return { activityId: String(doc.activityId), pageKey: String(doc.pageId) };
}

// The pageId written on backend docs: a number for a numeric page key (every real page), else the
// key itself (old-path conversations under a non-numeric page segment).
export function pageIdValue(pageKey: string): number | string {
  return /^\d+$/.test(pageKey) ? Number(pageKey) : pageKey;
}
