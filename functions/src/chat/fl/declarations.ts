// An interactive's declared settings and actions (the interactive API's IAiActionDeclaration, which the
// Activity Player sends as the interactive map's actionsJson) in the shapes ap.context.v1 gives them.
import contextSchema from "./schemas/ap.context.v1.schema.json";
import { SnapshotValue, textLength } from "../interactive-context";

const capabilityProps = (contextSchema.properties.interactive_context.anyOf[0] as any).properties.capabilities.properties;
export const MAX_SETTINGS: number = capabilityProps.settings.maxItems;
export const MAX_ACTIONS: number = capabilityProps.actions.maxItems;
const entryProps = (list: any, kind: string) => list.items.oneOf.find((o: any) => o.properties.kind.const === kind).properties;
const numberProps = entryProps(capabilityProps.settings, "number");
const choiceProps = entryProps(capabilityProps.settings, "choice");
const MAX_ID: number = numberProps.target_id.maxLength;
const MAX_LABEL: number = numberProps.label.maxLength;
const MAX_DESCRIPTION: number = numberProps.description.maxLength;
const MAX_VALUES: number = choiceProps.values.maxItems;
const MAX_VALUE: number = choiceProps.values.items.maxLength;
// ForeverLearning's own check, which the schema does not carry: a number at most 1,000,000 in size with at most
// 6 decimal places as written.
const MAX_NUMBER = 1_000_000;
const MAX_DECIMALS = 6;
// the rules' cap on the map's actionsJson, as on its contextJson
export const MAX_ACTIONS_JSON = 16_384;

export type Range =
  | { kind: "none" }
  | { kind: "number"; min: number; max: number; step?: number }
  | { kind: "choice"; values: string[] }
  | { kind: "toggle" };
export type Entry = { target_id: string; label: string; description?: string } & Range;

export interface Capabilities {
  settings: Entry[];
  actions: Entry[];
  // each declaration left out, by name, with why
  left: string[];
}

const text = (v: unknown, max: number): v is string => typeof v === "string" && v !== "" && textLength(v) <= max;
const contractNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
  && Math.abs(v) <= MAX_NUMBER && (/e/i.test(String(v)) ? v === 0 : (String(v).split(".")[1] ?? "").length <= MAX_DECIMALS);

// A declaration's parameters as a range: none for an object schema with no properties or none listed, else its
// one parameter's integer or number range, list of strings, or boolean. Undefined for any other shape.
function rangeOf(parameters: any): Range | undefined {
  if (parameters === null || typeof parameters !== "object" || Array.isArray(parameters)) {
    return undefined;
  }
  const props = parameters.properties;
  if (props === undefined) {
    return { kind: "none" };
  }
  if (props === null || typeof props !== "object" || Array.isArray(props)) {
    return undefined;
  }
  const names = Object.keys(props);
  if (names.length === 0) {
    return { kind: "none" };
  }
  if (names.length > 1) {
    return undefined;
  }
  const p = props[names[0]];
  if ((p?.type === "integer" || p?.type === "number") && contractNumber(p.minimum) && contractNumber(p.maximum)
      && p.minimum <= p.maximum) {
    return { kind: "number", min: p.minimum, max: p.maximum, ...(p.type === "integer" ? { step: 1 } : {}) };
  }
  if (p?.type === "string" && Array.isArray(p.enum) && p.enum.length >= 1 && p.enum.length <= MAX_VALUES
      && p.enum.every((v: unknown) => text(v, MAX_VALUE))) {
    return { kind: "choice", values: [...p.enum] };
  }
  if (p?.type === "boolean") {
    return { kind: "toggle" };
  }
  return undefined;
}

const parse = (json: unknown): unknown[] => {
  if (typeof json !== "string") {
    return [];
  }
  try {
    const list = JSON.parse(json);
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
};

// The settings and actions to send from a map's actionsJson: each declaration of a list the session takes that
// ForeverLearning would take, in the interactive's order, a setting only with its value in the snapshot, up to
// the schema's limits. A declaration of a list the session does not take is passed over without a word.
export function capabilitiesOf(actionsJson: unknown, snapshot: Record<string, SnapshotValue>,
                               take: { settings: boolean; actions: boolean }): Capabilities {
  const out: Capabilities = { settings: [], actions: [], left: [] };
  if (!take.settings && !take.actions) {
    return out;
  }
  const seen = new Set<string>();
  for (const d of parse(actionsJson) as any[]) {
    const shown = typeof d?.name === "string" ? JSON.stringify(d.name.slice(0, 80)) : "a declaration with no string name";
    const leave = (reason: string) => out.left.push(`${shown}: ${reason}`);
    const isSetting = d?.kind === "setting";
    if (!isSetting && d?.kind !== "command") {
      leave("no kind");
      continue;
    }
    if (!(isSetting ? take.settings : take.actions)) {
      continue;
    }
    if (!text(d.name, MAX_ID) || seen.has(d.name)) {
      leave("id");
      continue;
    }
    if (!text(d.label, MAX_LABEL) || (d.description !== undefined && !text(d.description, MAX_DESCRIPTION))) {
      leave("label or description");
      continue;
    }
    const range = rangeOf(d.parameters);
    if (!range || (isSetting ? range.kind === "none" : range.kind === "toggle")) {
      leave("parameters");
      continue;
    }
    if (isSetting && !Object.prototype.hasOwnProperty.call(snapshot, d.name)) {
      leave("no value in the snapshot");
      continue;
    }
    const list = isSetting ? out.settings : out.actions;
    if (list.length >= (isSetting ? MAX_SETTINGS : MAX_ACTIONS)) {
      leave("over the limit");
      continue;
    }
    seen.add(d.name);
    list.push({
      target_id: d.name, label: d.label, ...(d.description !== undefined ? { description: d.description } : {}), ...range,
    });
  }
  return out;
}
