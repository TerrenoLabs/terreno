import {afterEach, beforeEach, describe, expect, it, mock} from "bun:test";
import type {LanguageModel} from "ai";

import {createLocalObservabilityPlugin} from "../observability/local/localPlugin";
import {registerObsTrace} from "../observability/local/models/obsTrace";
import {ObservabilityApp, resetObservabilityApp} from "../observability/observabilityApp";
import {AIService} from "./aiService";

const createMockModel = () => ({
  doGenerate: mock(async (_options: unknown) => ({
    content: [{text: "ok", type: "text" as const}],
    finishReason: "stop" as const,
    usage: {inputTokens: 5, outputTokens: 10},
  })),
  modelId: "mock-model",
  provider: "mock-provider",
  specificationVersion: "v2" as const,
  supportedUrls: {},
});

describe("AIService sessionId validation", () => {
  const ObsTrace = (): ReturnType<typeof registerObsTrace> => registerObsTrace();

  beforeEach(async () => {
    new ObservabilityApp({plugins: [createLocalObservabilityPlugin()]});
    await ObsTrace().deleteMany({});
  });

  afterEach(() => {
    resetObservabilityApp();
  });

  it("generateText with an oversize sessionId succeeds and the trace has no sessionId", async () => {
    const service = new AIService({model: createMockModel() as unknown as LanguageModel});

    const text = await service.generateText({prompt: "hi", sessionId: "x".repeat(250)});

    expect(text).toBe("ok");
    const traces = await ObsTrace().find({});
    expect(traces.length).toBe(1);
    expect(traces[0]?.sessionId).toBeUndefined();
  });

  it("generateText keeps a valid sessionId, trimmed", async () => {
    const service = new AIService({model: createMockModel() as unknown as LanguageModel});

    await service.generateText({prompt: "hi", sessionId: " conv-1 "});

    const traces = await ObsTrace().find({});
    expect(traces[0]?.sessionId).toBe("conv-1");
  });

  it("generateText drops a non-ASCII sessionId", async () => {
    const service = new AIService({model: createMockModel() as unknown as LanguageModel});

    await service.generateText({prompt: "hi", sessionId: "café"});

    const traces = await ObsTrace().find({});
    expect(traces[0]?.sessionId).toBeUndefined();
  });

  it("resolveGenerateObservability returns the normalized sessionId", async () => {
    const service = new AIService({model: createMockModel() as unknown as LanguageModel});

    const kept = await service.resolveGenerateObservability({sessionId: " abc "});
    const dropped = await service.resolveGenerateObservability({sessionId: "a\nb"});

    expect(kept.sessionId).toBe("abc");
    expect(dropped.sessionId).toBeUndefined();
  });
});
