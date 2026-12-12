import {afterEach, describe, it, mock, spyOn} from "bun:test";
import {
  AIService,
  createLocalObservabilityPlugin,
  LocalPromptStore,
  ObservabilityApp,
  resetObservabilityApp,
} from "@terreno/ai";
import type {LanguageModel, Tool} from "ai";
import {assert} from "chai";
import mongoose from "mongoose";
import {createConversationJokeTool, createJokeGeneratorTool, setAiService} from "./ai";

const JOKE_V1_SYSTEM = "Registry comedian system prompt";

const createMockModel = () => ({
  doGenerate: mock(async (_options: unknown) => ({
    content: [{text: " A registry joke. ", type: "text" as const}],
    finishReason: "stop" as const,
    usage: {inputTokens: 5, outputTokens: 5},
  })),
  doStream: mock(async () => {
    throw new Error("not streamed");
  }),
  modelId: "mock-joke-model",
  provider: "mock-provider",
  specificationVersion: "v2" as const,
  supportedUrls: {},
});

const runJoke = async (model: ReturnType<typeof createMockModel>): Promise<unknown> => {
  const jokeTool = createJokeGeneratorTool({
    aiService: new AIService({model: model as unknown as LanguageModel}),
    sessionId: "joke-session",
  }) as Tool<{style?: string; topic: string}, {joke: string}>;
  return jokeTool.execute?.({style: "pun", topic: "git"}, {messages: [], toolCallId: "call-1"});
};

const systemSent = (model: ReturnType<typeof createMockModel>): string => {
  const call = model.doGenerate.mock.calls[0]?.[0] as unknown as {
    prompt: Array<{content: unknown; role: string}>;
  };
  return String(call.prompt.find((message) => message.role === "system")?.content);
};

describe("generate_joke tool", () => {
  afterEach(() => {
    resetObservabilityApp();
  });

  it("uses the production joke-generator prompt and traces it", async () => {
    new ObservabilityApp({plugins: [createLocalObservabilityPlugin()]});
    const promptStore = new LocalPromptStore();
    await promptStore.create({
      folder: "examples",
      name: "joke-generator",
      system: JOKE_V1_SYSTEM,
      template: "Tell me a {{style}} joke about: {{topic}}",
      type: "chat",
    });
    await promptStore.moveLabel("joke-generator", {label: "production", version: 1});
    const model = createMockModel();

    const result = await runJoke(model);

    assert.deepEqual(result, {joke: "A registry joke."});
    assert.equal(systemSent(model), JOKE_V1_SYSTEM);
    const [trace] = await mongoose.model("ObsTrace").find({sessionId: "joke-session"});
    assert.deepEqual(
      trace?.toObject().prompts.map((ref: {name: string}) => ref.name),
      ["joke-generator"]
    );
  });

  it("falls back to the built-in prompt when the registry has no joke-generator", async () => {
    new ObservabilityApp({plugins: [createLocalObservabilityPlugin()]});
    const model = createMockModel();

    const result = await runJoke(model);

    assert.deepEqual(result, {joke: "A registry joke."});
    assert.match(systemSent(model), /witty comedian/);
  });
});

describe("generate_joke on the durable engine", () => {
  afterEach(() => {
    setAiService(undefined);
  });

  /** The parts of a `HarnessToolApi` the joke tool reads. */
  const toolApi = (overrides: {apiKey?: string; sensitive: boolean}) =>
    ({
      ...overrides,
      loadMessages: async () => [],
      signal: new AbortController().signal,
      toolCallId: "call-7",
    }) as never;

  it("runs each call with the key, sensitivity and session of the turn that made it", async () => {
    const built: Array<{apiKey?: string; sensitive?: boolean; sessionId?: string}> = [];
    const jokeTool = createConversationJokeTool({
      buildJokeTool: (options) => {
        built.push({
          apiKey: options.apiKey,
          sensitive: options.sensitive,
          sessionId: options.sessionId,
        });
        return createJokeGeneratorTool({
          aiService: new AIService({model: createMockModel() as unknown as LanguageModel}),
        });
      },
      sessionIdOf: async (toolCallId) => `session-of-${toolCallId}`,
      userId: new mongoose.Types.ObjectId().toHexString(),
    });

    const result = await jokeTool.execute?.(
      {topic: "git"} as never,
      toolApi({apiKey: "pasted-key", sensitive: true})
    );

    assert.deepEqual(built.at(-1), {
      apiKey: "pasted-key",
      sensitive: true,
      sessionId: "session-of-call-7",
    });
    assert.deepEqual(result, {joke: "A registry joke."});
  });

  it("never runs a caller-key turn's joke on the server's credentials", async () => {
    const server = createMockModel();
    setAiService(new AIService({model: server as unknown as LanguageModel}));
    // The keyed provider's request fails at once: only which service ran matters here.
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => {
      throw new Error("no network in tests");
    }) as never);
    try {
      const jokeTool = createConversationJokeTool({
        userId: new mongoose.Types.ObjectId().toHexString(),
      });
      await jokeTool
        .execute?.({topic: "git"} as never, toolApi({apiKey: "pasted-key", sensitive: false}))
        .catch(() => undefined);
      assert.equal(server.doGenerate.mock.calls.length, 0);
      assert.isAbove(fetched.mock.calls.length, 0);
    } finally {
      fetched.mockRestore();
    }
  });

  it("uses the server's credentials for a turn without a caller key, and keeps a sensitive chat's call sensitive", async () => {
    const server = createMockModel();
    setAiService(new AIService({model: server as unknown as LanguageModel}));
    const generated = spyOn(AIService.prototype, "generateText");
    try {
      const jokeTool = createConversationJokeTool({
        userId: new mongoose.Types.ObjectId().toHexString(),
      });
      const result = await jokeTool.execute?.({topic: "git"} as never, toolApi({sensitive: true}));
      assert.deepEqual(result, {joke: "A registry joke."});
      assert.equal(server.doGenerate.mock.calls.length, 1);
      assert.equal(generated.mock.calls[0]?.[0].sensitive, true);
    } finally {
      generated.mockRestore();
    }
  });
});
