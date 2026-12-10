import type {LanguageModel} from "ai";

import {redactSecret} from "../harness/modelCall";

/** How deep `redactCredential` walks an error's fields and causes. */
const MAX_REDACT_DEPTH = 6;

const redactValue = ({
  depth,
  secret,
  seen,
  value,
}: {
  depth: number;
  secret: string;
  seen: Set<object>;
  value: unknown;
}): unknown => {
  if (typeof value === "string") {
    return redactSecret(value, secret);
  }
  if (value === null || typeof value !== "object" || depth > MAX_REDACT_DEPTH || seen.has(value)) {
    return value;
  }
  seen.add(value);
  const isError = value instanceof Error;
  const record = value as Record<PropertyKey, unknown>;
  // Symbol keys too: AI SDK errors are recognized by symbol markers a copy must keep.
  const keys = new Set<PropertyKey>(
    Array.isArray(value) ? value.map((_item, index) => String(index)) : Reflect.ownKeys(value)
  );
  if (isError) {
    // `stack` captured the message when the error was built, so both need redacting.
    keys.add("message");
    keys.add("stack");
    keys.add("cause");
  }
  const changes = new Map<PropertyKey, unknown>();
  for (const key of keys) {
    const current = record[key];
    const next = redactValue({depth: depth + 1, secret, seen, value: current});
    if (next !== current) {
      changes.set(key, next);
    }
  }
  let isImmutable = false;
  for (const [key, next] of changes) {
    try {
      record[key] = next;
    } catch {
      // A frozen object in strict mode, or a getter with no setter.
    }
    // A frozen object or a getter ignores the write, or throws, and keeps the secret.
    isImmutable ||= record[key] !== next;
  }
  if (!isImmutable) {
    return value;
  }
  // The original cannot be cleaned, so a new value with the redacted fields stands in for it,
  // with the original's prototype (an error stays an instance of its class).
  const copy = (Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value))) as Record<
    PropertyKey,
    unknown
  >;
  for (const key of keys) {
    if (!changes.has(key) && !Object.hasOwn(value, key)) {
      continue;
    }
    Object.defineProperty(copy, key, {
      configurable: true,
      enumerable: Object.getOwnPropertyDescriptor(value, key)?.enumerable ?? false,
      value: changes.has(key) ? changes.get(key) : record[key],
      writable: true,
    });
  }
  return copy;
};

/**
 * Removes every per-request credential in `secrets` from `value`: an error's message, stack,
 * cause and every string field it carries (a provider error's url, request body, response body
 * and headers), or a plain string. A value that can be written is cleaned in place; one that
 * cannot (a frozen error, a getter) is replaced by a new, redacted value with its prototype, so
 * callers must use the value this returns. Use it on every error path of a request that holds a
 * caller's key, before the error is logged, stored, traced or returned.
 */
export const redactCredential = <T>(
  value: T,
  secrets: ReadonlyArray<string | undefined> | string | undefined
): T => {
  const list = (Array.isArray(secrets) ? secrets : [secrets]).filter(
    (secret): secret is string => typeof secret === "string" && secret.length > 0
  );
  let result: unknown = value;
  for (const secret of list) {
    result = redactValue({depth: 0, secret, seen: new Set(), value: result});
  }
  return result as T;
};

/** A stream part that reports an error, with its error redacted. */
const redactStreamPart = <P>(part: P, apiKey: string): P => {
  const typed = part as {error?: unknown; type?: string};
  return typed?.type === "error"
    ? ({...typed, error: redactCredential(typed.error, apiKey)} as P)
    : part;
};

type ModelObject = Exclude<LanguageModel, string>;

/**
 * The model `createModelFn` makes for a caller's key, with every error it raises redacted: a
 * failing factory, a failing request, and an error part in a stream. AIService (which logs and
 * stores an error's text) and the route's error handler then never see the key.
 */
export const createKeyedModel = ({
  apiKey,
  createModelFn,
  modelId,
}: {
  apiKey: string;
  createModelFn: (apiKey: string, modelId?: string) => LanguageModel;
  modelId?: string;
}): LanguageModel => {
  let model: LanguageModel;
  try {
    model = createModelFn(apiKey, modelId);
  } catch (error: unknown) {
    throw redactCredential(error, apiKey);
  }
  if (typeof model === "string") {
    return model;
  }
  const target = model as ModelObject;
  const doGenerate = (async (options: unknown) => {
    try {
      return await (target.doGenerate as (o: unknown) => Promise<unknown>)(options);
    } catch (error: unknown) {
      throw redactCredential(error, apiKey);
    }
  }) as ModelObject["doGenerate"];
  const doStream = (async (options: Parameters<ModelObject["doStream"]>[0]) => {
    try {
      const result = await (
        target.doStream as (o: typeof options) => Promise<{stream: ReadableStream<unknown>}>
      )(options);
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream<unknown, unknown>({
            transform: (part, controller): void => {
              controller.enqueue(redactStreamPart(part, apiKey));
            },
          })
        ),
      };
    } catch (error: unknown) {
      throw redactCredential(error, apiKey);
    }
  }) as ModelObject["doStream"];
  return new Proxy(target, {
    get: (object, property): unknown => {
      if (property === "doGenerate") {
        return doGenerate;
      }
      if (property === "doStream") {
        return doStream;
      }
      const value = Reflect.get(object, property, object);
      return typeof value === "function" ? value.bind(object) : value;
    },
  }) as LanguageModel;
};
