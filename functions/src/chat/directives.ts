// ForeverLearning's directives (ap.response.v1), checked against what the turn advertised and written in
// the shapes the Activity Player reads for highlights and for its tour runner.
export interface StateBasis {
  stateEpoch: string;
  stateCursor: string;
}

export interface Highlight {
  label: string;
  op?: string;
  interactiveId?: string;
  targetId?: string;
  directiveId?: string;
  basis?: StateBasis;
  order?: number;                 // the directive's index in ForeverLearning's directives list
}

export interface TourStep {
  interactiveId: string;
  targetId: string;
  text: string;
  advance: "button";
  receiptStepId: string;          // ForeverLearning's step_id, reported back as the receipt's stepId
}

export interface Tour {
  tourId: string;                 // the directive_id, which is also the receipt's component
  basis: StateBasis;
  order: number;                  // the directive's index in ForeverLearning's directives list
  steps: TourStep[];
}

// What the turn's interactive_context offered ForeverLearning.
export interface Advertised {
  interactiveId: string;
  targetIds: string[];
  operations: string[];
  settings: string[];   // the target_ids of the body's capabilities.settings
  actions: string[];    // the target_ids of the body's capabilities.actions
}

export type DropReason = "no_context" | "op_not_advertised" | "target_not_advertised";

export interface MappedDirectives {
  highlights: Highlight[];
  tours: Tour[];
  dropped: Array<{ directiveId: string; reason: DropReason }>;
}

interface FlTarget {
  interactive_id: string;
  target_id: string;
}

const basisOf = (b: any): StateBasis => ({ stateEpoch: b.state_epoch, stateCursor: b.state_cursor });

function targetAdvertised(target: FlTarget | undefined, advertised: Advertised): boolean {
  return !!target && target.interactive_id === advertised.interactiveId
    && advertised.targetIds.includes(target.target_id);
}

function dropReason(d: any, advertised: Advertised | null): DropReason | null {
  if (advertised === null) {
    return "no_context";
  }
  if (!advertised.operations.includes(d.op)) {
    return "op_not_advertised";
  }
  const targets: FlTarget[] = d.op === "tour" ? d.steps.map((s: any) => s.target) : [d.target];
  return targets.every(t => targetAdvertised(t, advertised)) ? null : "target_not_advertised";
}

// The reply has already passed the ap.response.v1 schema check, so each directive's fields are present.
export function mapDirectives(directives: any[], advertised: Advertised | null): MappedDirectives {
  const out: MappedDirectives = { highlights: [], tours: [], dropped: [] };
  directives.forEach((d, order) => {
    const reason = dropReason(d, advertised);
    if (reason) {
      out.dropped.push({ directiveId: d.directive_id, reason });
    } else if (d.op === "tour") {
      out.tours.push({
        tourId: d.directive_id,
        basis: basisOf(d.basis),
        order,
        steps: d.steps.map((s: any) => ({
          interactiveId: s.target.interactive_id,
          targetId: s.target.target_id,
          text: s.caption,
          advance: "button",
          receiptStepId: s.step_id,
        })),
      });
    } else {
      out.highlights.push({
        label: d.label,
        op: d.op,
        interactiveId: d.target.interactive_id,
        targetId: d.target.target_id,
        directiveId: d.directive_id,
        basis: basisOf(d.basis),
        order,
      });
    }
  });
  return out;
}
