import {APIError} from "@terreno/api";
import mongoose from "mongoose";

const REF_KEY = "$jobModelRef";

export interface JobModelRef {
  $jobModelRef: {id: string; model: string};
}

/** Raised at run time when a document stored as a ref no longer exists. */
export class JobModelNotFoundError extends Error {
  constructor(model: string, id: string) {
    super(`${model} ${id} not found`);
    this.name = "JobModelNotFound";
  }
}

const isDocument = (value: unknown): value is mongoose.Document =>
  value instanceof mongoose.Document;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !isDocument(value);

const isRef = (value: unknown): value is JobModelRef => {
  if (!isPlainObject(value)) {
    return false;
  }
  const ref = value[REF_KEY];
  return (
    Object.keys(value).length === 1 &&
    isPlainObject(ref) &&
    typeof ref.model === "string" &&
    typeof ref.id === "string"
  );
};

const toRef = (doc: mongoose.Document): JobModelRef => ({
  $jobModelRef: {
    id: String(doc._id),
    model: (doc.constructor as unknown as mongoose.Model<unknown>).modelName,
  },
});

const containsDocument = (value: unknown, seen: WeakSet<object>): boolean => {
  if (isDocument(value)) {
    return true;
  }
  if (typeof value !== "object" || value === null || seen.has(value)) {
    return false;
  }
  seen.add(value);
  const children = Array.isArray(value) ? value : Object.values(value);
  return children.some((child) => containsDocument(child, seen));
};

/**
 * Replaces each top-level Mongoose document (or array of documents) in a payload with a ref, so
 * the stored row never holds document fields. Documents nested deeper are rejected.
 */
export const encodeModelRefs = (payload: unknown): unknown => {
  if (!isPlainObject(payload)) {
    return payload;
  }

  const encoded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (isDocument(value)) {
      encoded[key] = toRef(value);
      continue;
    }
    if (Array.isArray(value) && value.length > 0 && value.every(isDocument)) {
      encoded[key] = value.map((item) => toRef(item as mongoose.Document));
      continue;
    }
    if (containsDocument(value, new WeakSet())) {
      throw new APIError({
        status: 400,
        title: "Mongoose documents must be top-level payload fields",
      });
    }
    encoded[key] = value;
  }
  return encoded;
};

const hydrateRef = async (ref: JobModelRef): Promise<unknown> => {
  const {id, model} = ref.$jobModelRef;
  const doc = await mongoose.connection.model(model).findById(id);
  if (!doc) {
    throw new JobModelNotFoundError(model, id);
  }
  return doc;
};

/** Replaces each top-level ref in a stored payload with a fresh document. */
export const hydrateModelRefs = async (payload: unknown): Promise<unknown> => {
  if (!isPlainObject(payload)) {
    return payload;
  }

  const hydrated: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (isRef(value)) {
      hydrated[key] = await hydrateRef(value);
    } else if (Array.isArray(value) && value.length > 0 && value.every(isRef)) {
      hydrated[key] = await Promise.all(value.map(hydrateRef));
    } else {
      hydrated[key] = value;
    }
  }
  return hydrated;
};
