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
  // A field that cannot be written (a frozen object, a getter) is left as it is.
  const write = (key: string | number, next: unknown): void => {
    try {
      (value as Record<string | number, unknown>)[key] = next;
    } catch {
      // Not writable.
    }
  };
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      write(index, redactValue({depth: depth + 1, secret, seen, value: item}));
    });
    return value;
  }
  const keys = new Set<string>(Object.getOwnPropertyNames(value));
  if (value instanceof Error) {
    // `stack` captured the message when the error was built, so both need redacting.
    keys.add("message");
    keys.add("stack");
    keys.add("cause");
  }
  for (const key of keys) {
    const current = (value as Record<string, unknown>)[key];
    const next = redactValue({depth: depth + 1, secret, seen, value: current});
    if (next !== current) {
      write(key, next);
    }
  }
  return value;
};

/**
 * Removes every per-request credential in `secrets` from `value` in place: an error's message,
 * stack, cause and every string field it carries (a provider error's url, request body, response
 * body and headers), or a plain string. Use it on every error path of a request that holds a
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
