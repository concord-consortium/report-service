// Every turn reports an empty, unobserved interval: no activity is collected into turns.

export const ADAPTER_VERSION = "report-service-fl-1";

export interface Interval {
  captureEpoch: string;
  // the last revision ForeverLearning accepted for this epoch
  acceptedRevision: number;
}

export interface AcceptedActivity {
  capture_epoch: string;
  to_revision: string;
}

export const newInterval = (epoch: string): Interval => ({ captureEpoch: epoch, acceptedRevision: 0 });

export function betweenTurnActivity(interval: Interval) {
  const revision = String(interval.acceptedRevision);
  return {
    capture_epoch: interval.captureEpoch,
    from_revision: revision,
    to_revision: revision,
    events: [],
    provenance: { producer: "concord.activity-player", capture: "observed", adapter_version: ADAPTER_VERSION },
    completeness: { collection_active: true, coalesced: 0, dropped: 0, unknown_periods: true },
  };
}

// Advances only from the reply's accepted interval, and only for this epoch.
export function acceptInterval(interval: Interval, accepted: AcceptedActivity | null | undefined): Interval {
  if (!accepted || accepted.capture_epoch !== interval.captureEpoch || !/^\d+$/.test(accepted.to_revision)) {
    return interval;
  }
  return { ...interval, acceptedRevision: Number(accepted.to_revision) };
}
