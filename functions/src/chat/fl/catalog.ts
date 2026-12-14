// The session's pinned catalog (GET /v1/activity-player/sessions/{id}/catalog), as far as turns read it.
export interface ApCatalogPage {
  page_id: string;
  task_ids: string[];
}

export interface ApCatalogActivity {
  activity_id: string;
  sequence_ids: string[];
  content_sha256: string;
  pages: ApCatalogPage[];
}

export interface ApCatalog {
  session_id?: string;
  registry: {
    registry_version: string;
    policy_ref: string;
    activities: ApCatalogActivity[];
  };
}
