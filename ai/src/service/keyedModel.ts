import type {LanguageModel} from "ai";

import {redactSecret} from "../harness/modelCall";

/** How deep `redactCredential` walks an error's fields and causes. */
const MAX_REDACT_DEPTH = 6;

/** Whether `key` of `value` can be written: an own or inherited setter, or a writable data field. */
const canWrite = (value: object, key: PropertyKey): boolean => {
  for (let holder: object | null = value; holder; holder = Object.getPrototypeOf(holder)) {
    const descriptor = Object.getOwnPropertyDescriptor(holder, key);
    if (!descriptor) {
      continue;
    }
    if ("get" in descriptor || "set" in descriptor) {
      return descriptor.set !== undefined;
    }
    return holder === value
      ? descriptor.writable === true && !Object.isFrozen(value)
      : Object.isExtensible(value) && descriptor.writable === true;
  }
  return Object.isExtensible(value);
};

/** The keys `redactValue` reads: own keys (symbols too), and an error's message, stack and cause. */
const keysOf = (value: object): Set<PropertyKey> => {
  // Symbol keys too: AI SDK errors are recognized by symbol markers a copy must keep.
  const keys = new Set<PropertyKey>(
    Array.isArray(value) ? value.map((_item, index) => String(index)) : Reflect.ownKeys(value)
  );
  if (value instanceof Error) {
    // `stack` captured the message when the error was built, so both need redacting.
    keys.add("message");
    keys.add("stack");
    keys.add("cause");
  }
  return keys;
};

/**
 * One redaction pass. `seen` maps every object reached to what stands in for it: the object
 * itself when it is cleaned in place, or its redacted copy when it cannot be. The entry is made
 * before the object's fields are walked, so a repeat visit (an AI SDK RetryError's `lastError` is
 * also in its `errors`) and a cycle back to it get the same redacted value.
 */
const redactValue = ({
  depth,
  secret,
  seen,
  value,
}: {
  depth: number;
  secret: string;
  seen: WeakMap<object, unknown>;
  value: unknown;
}): unknown => {
  if (typeof value === "string") {
    return redactSecret(value, secret);
  }
  if (value === null || typeof value !== "object" || depth > MAX_REDACT_DEPTH) {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value);
  }
  const record = value as Record<PropertyKey, unknown>;
  const keys = keysOf(value);
  const isImmutable = [...keys].some((key) => !canWrite(value, key));
  if (!isImmutable) {
    seen.set(value, value);
    for (const key of keys) {
      const current = record[key];
      const next = redactValue({depth: depth + 1, secret, seen, value: current});
      if (next === current) {
        continue;
      }
      try {
        record[key] = next;
      } catch {
        // A setter that throws: the check below keeps the field's secret out.
      }
      if (record[key] !== next && typeof current === "string") {
        // A write the object ignored after all: the field is hidden rather than kept.
        try {
          Object.defineProperty(value, key, {configurable: true, value: next, writable: true});
        } catch {
          // Nothing more can be done to this field.
        }
      }
    }
    return value;
  }
  // The original cannot be cleaned, so a new value with the redacted fields stands in for it,
  // with the original's prototype (an error stays an instance of its class). It is registered
  // before its fields are walked, so a field that reaches back to the original gets the copy.
  const copy = (Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value))) as Record<
    PropertyKey,
    unknown
  >;
  seen.set(value, copy);
  for (const key of keys) {
    const isOwn = Object.hasOwn(value, key);
    const current = record[key];
    const next = redactValue({depth: depth + 1, secret, seen, value: current});
    if (!isOwn && next === current) {
      continue;
    }
    Object.defineProperty(copy, key, {
      configurable: true,
      enumerable: Object.getOwnPropertyDescriptor(value, key)?.enumerable ?? false,
      value: next,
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
    result = redactValue({depth: 0, secret, seen: new WeakMap(), value: result});
  }
  return result as T;
};

/**
 * `value` with every per-request credential in `secrets` removed from each string and key at any
 * depth, walking arrays and plain objects only and returning new ones (anything else, a Date or a
 * Buffer, is kept as is). For data a host's code produced with the key in reach, such as a tool's
 * result, its model output or its staged documents, which can nest past `redactCredential`'s
 * error-shaped depth limit.
 */
export const redactCredentialInData = <T>(
  value: T,
  secrets: ReadonlyArray<string | undefined> | string | undefined
): T => {
  const list = (Array.isArray(secrets) ? secrets : [secrets]).filter(
    (secret): secret is string => typeof secret === "string" && secret.length > 0
  );
  if (list.length === 0) {
    return value;
  }
  const redactText = (text: string): string =>
    list.reduce((current, secret) => redactSecret(current, secret), text);
  const walk = (item: unknown): unknown => {
    if (typeof item === "string") {
      return redactText(item);
    }
    if (Array.isArray(item)) {
      return item.map(walk);
    }
    if (item === null || typeof item !== "object") {
      return item;
    }
    const prototype = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null) {
      return item;
    }
    return Object.fromEntries(
      Object.entries(item).map(([key, field]) => [redactText(key), walk(field)])
    );
  };
  return walk(value) as T;
};

/** A stream part that reports an error, with its error redacted. */
const redactStreamPart = <P>(part: P, apiKey: string): P => {
  const typed = part as {error?: unknown; type?: string};
  return typed?.type === "error"
    ? ({...typed, error: redactCredential(typed.error, apiKey)} as P)
    : part;
};

/**
 * The stream with each error part redacted, and a stream that fails after it was made failing
 * with a redacted error: a read that rejects never reaches a transform, so the reader is wrapped.
 */
const redactedStream = (
  source: ReadableStream<unknown>,
  apiKey: string
): ReadableStream<unknown> => {
  const reader = source.getReader();
  return new ReadableStream<unknown>({
    cancel: (reason): Promise<void> => reader.cancel(reason),
    pull: async (controller): Promise<void> => {
      try {
        const {done, value} = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        controller.enqueue(redactStreamPart(value, apiKey));
      } catch (error: unknown) {
        controller.error(redactCredential(error, apiKey));
      }
    },
  });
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
        stream: redactedStream(result.stream, apiKey),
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
