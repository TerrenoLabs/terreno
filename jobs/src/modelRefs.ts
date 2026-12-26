import {APIError} from "@terreno/api";
import mongoose from "mongoose";

const REF_KEY = "$jobModelRef";

export interface JobModelRef {
  $jobModelRef: {id: string; model: string};
}

/** Raised at run time when a document stored as a ref no longer exists. */
class JobModelNotFoundError extends Error {
  constructor(model: string, id: string) {
    super(`${model} ${id} not found`);
    this.name = "JobModelNotFound";
  }
}

const isDocument = (value: unknown): value is mongoose.Document =>
  value instanceof mongoose.Document;

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const isRef = (value: unknown): value is JobModelRef => {
  if (!isPlainRecord(value)) {
    return false;
  }
  const ref = value[REF_KEY];
  return (
    Object.keys(value).length === 1 &&
    isPlainRecord(ref) &&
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
  let children: unknown[];
  if (Array.isArray(value)) {
    children = value;
  } else if (value instanceof Map) {
    children = [...value.keys(), ...value.values()];
  } else if (value instanceof Set) {
    children = [...value.values()];
  } else {
    children = Object.values(value);
  }
  return children.some((child) => containsDocument(child, seen));
};

const rejectNestedDocument = (): never => {
  throw new APIError({
    status: 400,
    title: "Mongoose documents must be top-level payload fields",
  });
};

export interface EncodedPayload {
  /** Top-level keys whose values were converted to refs; only these are hydrated at run time. */
  modelRefKeys: string[];
  payload: unknown;
}

/**
 * Replaces each top-level Mongoose document (or array of documents) in a payload with a ref, so
 * the stored row never holds document fields. Documents anywhere else (a root document or array,
 * a nested object, a Map or Set) are rejected. The converted keys are returned so the executor
 * hydrates exactly those, never a value that merely looks like a ref.
 */
export const encodeModelRefs = (payload: unknown): EncodedPayload => {
  if (!isPlainRecord(payload)) {
    if (containsDocument(payload, new WeakSet())) {
      rejectNestedDocument();
    }
    return {modelRefKeys: [], payload};
  }

  const encoded: Record<string, unknown> = {};
  const modelRefKeys: string[] = [];
  for (const [key, value] of Object.entries(payload)) {
    if (isDocument(value)) {
      encoded[key] = toRef(value);
      modelRefKeys.push(key);
      continue;
    }
    if (Array.isArray(value) && value.length > 0 && value.every(isDocument)) {
      encoded[key] = value.map((item) => toRef(item as mongoose.Document));
      modelRefKeys.push(key);
      continue;
    }
    if (containsDocument(value, new WeakSet())) {
      rejectNestedDocument();
    }
    encoded[key] = value;
  }
  return {modelRefKeys, payload: encoded};
};

const hydrateRef = async (ref: JobModelRef): Promise<unknown> => {
  const {id, model} = ref.$jobModelRef;
  const doc = await mongoose.connection.model(model).findById(id);
  if (!doc) {
    throw new JobModelNotFoundError(model, id);
  }
  return doc;
};

/** Replaces the listed top-level keys of a stored payload with fresh documents. */
export const hydrateModelRefs = async (
  payload: unknown,
  modelRefKeys: readonly string[] | undefined
): Promise<unknown> => {
  if (!modelRefKeys?.length || !isPlainRecord(payload)) {
    return payload;
  }

  const hydrated: Record<string, unknown> = {...payload};
  for (const key of modelRefKeys) {
    const value = payload[key];
    if (isRef(value)) {
      hydrated[key] = await hydrateRef(value);
    } else if (Array.isArray(value) && value.length > 0 && value.every(isRef)) {
      hydrated[key] = await Promise.all(value.map(hydrateRef));
    }
  }
  return hydrated;
};
