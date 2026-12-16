import Ajv from "ajv";
import contextSchema from "./schemas/ap.context.v1.schema.json";
import receiptSchema from "./schemas/ap.opportunity-receipt.v1.schema.json";
import responseSchema from "./schemas/ap.response.v1.schema.json";

export const MAX_CONTEXT_BYTES = 24_576;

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

export const contextBytes = (packet: unknown) => Buffer.byteLength(JSON.stringify(packet), "utf8");

export function validateContext(packet: unknown): Validation {
  const bytes = contextBytes(packet);
  if (bytes > MAX_CONTEXT_BYTES) {
    return { ok: false, errors: [`context is ${bytes} bytes, over ${MAX_CONTEXT_BYTES}`] };
  }
  return result(contextValidator(packet) as boolean, contextValidator.errors);
}

export function validateResponse(packet: unknown): Validation {
  return result(responseValidator(packet) as boolean, responseValidator.errors);
}

export function validateOpportunityReceipt(receipt: unknown): Validation {
  return result(receiptValidator(receipt) as boolean, receiptValidator.errors);
}
