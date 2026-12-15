import {describe, expect, it} from "bun:test";
import {APICallError, type LanguageModel} from "ai";

import {createKeyedModel, redactCredential, redactCredentialInData} from "./keyedModel";

const KEY = "sk-test-secret";

const providerError = (): APICallError =>
  new APICallError({
    cause: new Error(`inner ${KEY}`),
    message: `Provider rejected ${KEY}`,
    requestBodyValues: {headers: {authorization: `Bearer ${KEY}`}},
    responseBody: `{"error": "bad key ${KEY}"}`,
    url: `https://provider.invalid/v1?key=${KEY}`,
  });

const describeError = (error: unknown): string => {
  const typed = error as Error & Record<string, unknown>;
  return JSON.stringify({
    ...typed,
    cause: (typed.cause as Error | undefined)?.message,
    message: typed.message,
    stack: typed.stack,
  });
};

describe("redactCredential", () => {
  it("removes the key from an error's message, stack, fields and cause", () => {
    const error = redactCredential(providerError(), KEY);

    expect(describeError(error)).not.toContain(KEY);
    expect(error.message).toContain("Provider rejected");
    expect(error.url).toContain("provider.invalid");
  });

  it("removes every key it is given and ignores missing ones", () => {
    const text = redactCredential(`a ${KEY} b other-key`, [KEY, undefined, "other-key", ""]);

    expect(text).not.toContain(KEY);
    expect(text).not.toContain("other-key");
  });

  it("leaves values without the key, and non-objects, alone", () => {
    expect(redactCredential(42, KEY)).toBe(42);
    expect(redactCredential(undefined, KEY)).toBeUndefined();
    expect(redactCredential("plain", undefined)).toBe("plain");
  });

  it("walks arrays and survives cycles and frozen objects", () => {
    const cyclic: Record<string, unknown> = {text: KEY};
    cyclic.self = cyclic;
    const value = {cyclic, frozen: Object.freeze({text: KEY}), list: [KEY, {nested: KEY}]};

    const cleaned = redactCredential(value, KEY);

    expect(value.list[0]).not.toContain(KEY);
    expect(JSON.stringify((value.list[1] as {nested: string}).nested)).not.toContain(KEY);
    expect(cyclic.text).not.toContain(KEY);
    // A frozen object cannot be cleaned, so a clean copy replaces it.
    expect(cleaned.frozen.text).not.toContain(KEY);
  });

  it("redacts a frozen error every time it is reached, as a RetryError repeats its last error", () => {
    const inner = Object.freeze(new Error(`bad key ${KEY}`));
    const outer = {errors: [inner], lastError: inner};

    const cleaned = redactCredential(outer, KEY);

    expect(cleaned.errors[0]?.message).not.toContain(KEY);
    expect(cleaned.lastError.message).not.toContain(KEY);
    expect(cleaned.lastError).toBe(cleaned.errors[0] as Error);
  });

  it("redacts a frozen error whose cause reaches back to it", () => {
    const holder: {error?: Error} = {};
    const error = new Error(`bad key ${KEY}`, {cause: holder});
    holder.error = error;
    Object.freeze(error);

    const cleaned = redactCredential(error, KEY);

    expect(cleaned.message).not.toContain(KEY);
    const back = (cleaned.cause as {error: Error}).error;
    expect(back).toBe(cleaned);
    expect(back.message).not.toContain(KEY);
  });

  it("redacts a frozen object reached through two fields of a writable one", () => {
    const shared = Object.freeze({text: KEY});
    const value = {first: shared, second: {nested: shared}};

    const cleaned = redactCredential(value, KEY);

    expect(cleaned.first.text).not.toContain(KEY);
    expect(cleaned.second.nested.text).not.toContain(KEY);
  });

  it("returns a clean copy of an immutable error", () => {
    const frozen = Object.freeze(new Error(`bad key ${KEY}`, {cause: `inner ${KEY}`}));
    const cleaned = redactCredential(frozen, KEY);

    expect(cleaned).not.toBe(frozen);
    expect(cleaned).toBeInstanceOf(Error);
    expect(cleaned.message).not.toContain(KEY);
    expect(String(cleaned.stack)).not.toContain(KEY);
    expect(String((cleaned as {cause?: unknown}).cause)).not.toContain(KEY);
  });

  it("keeps a frozen provider error's type in the clean copy", () => {
    const frozen = Object.freeze(providerError());
    const cleaned = redactCredential(frozen, KEY);

    expect(cleaned).not.toBe(frozen);
    expect(APICallError.isInstance(cleaned)).toBe(true);
    expect(JSON.stringify({...cleaned, message: cleaned.message})).not.toContain(KEY);
  });
});

describe("redactCredentialInData", () => {
  it("removes the key from strings and keys at any depth and leaves the input untouched", () => {
    let nested: unknown = {token: `Bearer ${KEY}`};
    for (let depth = 0; depth < 12; depth++) {
      nested = {inner: [nested]};
    }
    const input = {[KEY]: "named by the key", deep: nested, list: [`a ${KEY} b`, 3, null]};

    const redacted = redactCredentialInData(input, KEY);

    expect(JSON.stringify(redacted)).not.toContain(KEY);
    expect(JSON.stringify(redacted)).toContain("Bearer [redacted api key]");
    expect(JSON.stringify(input)).toContain(KEY);
  });

  it("keeps values that are not plain data as they are, and everything when no key is given", () => {
    const when = new Date(0);
    const bytes = Buffer.from(KEY);
    const input = {bytes, text: KEY, when};

    const redacted = redactCredentialInData(input, KEY);

    expect(redacted.when).toBe(when);
    expect(redacted.bytes).toBe(bytes);
    expect(redacted.text).toBe("[redacted api key]");
    expect(redactCredentialInData(input, undefined)).toBe(input);
  });
});

describe("createKeyedModel", () => {
  const baseModel = (overrides: Record<string, unknown>): LanguageModel =>
    ({
      doGenerate: async () => {
        throw providerError();
      },
      doStream: async () => {
        throw providerError();
      },
      modelId: "keyed-model",
      provider: "mock",
      specificationVersion: "v2",
      supportedUrls: {},
      ...overrides,
    }) as unknown as LanguageModel;

  const asObject = (model: LanguageModel) => model as Exclude<LanguageModel, string>;

  it("redacts a factory that throws", () => {
    expect(() =>
      createKeyedModel({
        apiKey: KEY,
        createModelFn: (apiKey) => {
          throw new Error(`no model for ${apiKey}`);
        },
      })
    ).toThrow("no model for [redacted api key]");
  });

  it("returns a gateway model id as it is", () => {
    expect(createKeyedModel({apiKey: KEY, createModelFn: () => "openai/gpt-5"})).toBe(
      "openai/gpt-5"
    );
  });

  it("passes the key and model id to the factory and keeps the model's fields", () => {
    const calls: Array<[string, string | undefined]> = [];
    const model = asObject(
      createKeyedModel({
        apiKey: KEY,
        createModelFn: (apiKey, modelId) => {
          calls.push([apiKey, modelId]);
          return baseModel({});
        },
        modelId: "chosen",
      })
    );

    expect(calls).toEqual([[KEY, "chosen"]]);
    expect(model.modelId).toBe("keyed-model");
    expect(model.provider).toBe("mock");
  });

  it("redacts errors thrown by doGenerate and doStream", async () => {
    const model = asObject(createKeyedModel({apiKey: KEY, createModelFn: () => baseModel({})}));

    const generateError = await (model.doGenerate({prompt: []} as never) as Promise<unknown>).catch(
      (error: unknown) => error
    );
    const streamError = await (model.doStream({prompt: []} as never) as Promise<unknown>).catch(
      (error: unknown) => error
    );

    expect(describeError(generateError)).not.toContain(KEY);
    expect(describeError(streamError)).not.toContain(KEY);
  });

  it("redacts an error part inside a stream and passes other parts through", async () => {
    const model = asObject(
      createKeyedModel({
        apiKey: KEY,
        createModelFn: () =>
          baseModel({
            doGenerate: async () => ({text: "ok"}),
            doStream: async () => ({
              stream: new ReadableStream({
                start: (controller): void => {
                  controller.enqueue({delta: "hi", id: "1", type: "text-delta"});
                  controller.enqueue({error: providerError(), type: "error"});
                  controller.close();
                },
              }),
            }),
          }),
      })
    );

    expect(await (model.doGenerate({prompt: []} as never) as Promise<unknown>)).toEqual({
      text: "ok",
    });
    const {stream} = (await model.doStream({prompt: []} as never)) as {
      stream: ReadableStream<{error?: unknown; type: string}>;
    };
    const parts: Array<{error?: unknown; type: string}> = [];
    for await (const part of stream as unknown as AsyncIterable<{error?: unknown; type: string}>) {
      parts.push(part);
    }

    expect(parts.map((part) => part.type)).toEqual(["text-delta", "error"]);
    expect(describeError(parts[1]?.error)).not.toContain(KEY);
  });

  it("redacts a stream that rejects a read after it was made", async () => {
    const model = asObject(
      createKeyedModel({
        apiKey: KEY,
        createModelFn: () =>
          baseModel({
            doStream: async () => ({
              stream: new ReadableStream({
                pull: (controller): void => {
                  controller.error(providerError());
                },
              }),
            }),
          }),
      })
    );
    const {stream} = (await model.doStream({prompt: []} as never)) as {
      stream: ReadableStream<unknown>;
    };
    const readError = await stream
      .getReader()
      .read()
      .catch((error: unknown) => error);
    expect(describeError(readError)).not.toContain(KEY);
    expect((readError as Error).message).toContain("Provider rejected");
  });

  it("passes a cancel on to the provider stream", async () => {
    let isCancelled = false;
    const model = asObject(
      createKeyedModel({
        apiKey: KEY,
        createModelFn: () =>
          baseModel({
            doStream: async () => ({
              stream: new ReadableStream({
                cancel: (): void => {
                  isCancelled = true;
                },
              }),
            }),
          }),
      })
    );
    const {stream} = (await model.doStream({prompt: []} as never)) as {
      stream: ReadableStream<unknown>;
    };
    await stream.cancel("stop");
    expect(isCancelled).toBe(true);
  });
});
