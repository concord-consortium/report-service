import Ajv from "ajv";
import contextSchema from "./schemas/ap.context.v1.schema.json";
import receiptSchema from "./schemas/ap.opportunity-receipt.v1.schema.json";
import responseSchema from "./schemas/ap.response.v1.schema.json";

export const MAX_CONTEXT_BYTES = 24_576;
export const MAX_UNSAVED_BYTES = 16_384;
const unsavedSchema = contextSchema.properties.unsaved_answers;
export const MAX_UNSAVED_ANSWERS: number = unsavedSchema.maxItems;
export const MAX_SAVED_BEFORE_MS: number = unsavedSchema.items.anyOf[0].properties.saved_before_ms.maximum;

const ajv = new Ajv({ allErrors: true });
const contextValidator = ajv.compile(contextSchema);
const responseValidator = ajv.compile(responseSchema);
const receiptValidator = ajv.compile(receiptSchema);

export interface Validation {
  ok: boolean;
  errors: string[];
}

function result(valid: boolean, errors: Ajv.ErrorObject[] | null | undefined): Validation {
  return { ok: valid, errors: (errors ?? []).map(e => `${e.dataPath || "/"} ${e.message}`) };
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

// A context's size, without its unsaved_answers, which have a limit of their own.
export const contextBytes = (packet: unknown) => {
  const { unsaved_answers: _, ...rest } = packet as { unsaved_answers?: unknown };
  return jsonBytes(rest);
};

export const unsavedBytes = (answers: unknown[]) => jsonBytes(answers);

export function validateContext(packet: unknown): Validation {
  const bytes = contextBytes(packet);
  if (bytes > MAX_CONTEXT_BYTES) {
    return { ok: false, errors: [`context is ${bytes} bytes, over ${MAX_CONTEXT_BYTES}`] };
  }
  const answers = (packet as { unsaved_answers?: unknown }).unsaved_answers;
  if (Array.isArray(answers) && unsavedBytes(answers) > MAX_UNSAVED_BYTES) {
    return { ok: false, errors: [`unsaved_answers is ${unsavedBytes(answers)} bytes, over ${MAX_UNSAVED_BYTES}`] };
  }
  return result(contextValidator(packet) as boolean, contextValidator.errors);
}

export function validateResponse(packet: unknown): Validation {
  return result(responseValidator(packet) as boolean, responseValidator.errors);
}

export function validateOpportunityReceipt(receipt: unknown): Validation {
  return result(receiptValidator(receipt) as boolean, receiptValidator.errors);
}
