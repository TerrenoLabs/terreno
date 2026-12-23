import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {APIError} from "@terreno/api";
import {DateTime} from "luxon";

import {ObservabilityApp, resetObservabilityApp} from "../observabilityApp";
import type {TraceRecord} from "../types";
import {createLocalObservabilityPlugin} from "./localPlugin";
import {registerObsSpan} from "./models/obsSpan";
import {registerObsTrace} from "./models/obsTrace";
import {LocalTraceStore} from "./traceStore";

const START = DateTime.fromISO("2026-03-01T12:00:00.000Z", {zone: "utc"});

interface SeedTrace {
  costUsd?: number;
  endedAfterMs?: number;
  inputTokens?: number;
  name: string;
  outputTokens?: number;
}

/** A trace whose usage and duration are set directly, so each range test has known values. */
const seedTrace = ({
  costUsd,
  endedAfterMs,
  inputTokens,
  name,
  outputTokens,
}: SeedTrace): TraceRecord => {
  const startedAt = START.toISO() ?? "";
  const hasUsage = costUsd !== undefined || inputTokens !== undefined || outputTokens !== undefined;
  return {
    endedAt:
      endedAfterMs === undefined
        ? undefined
        : (START.plus({milliseconds: endedAfterMs}).toISO() ?? undefined),
    id: "",
    name,
    prompts: [],
    sensitive: false,
    spans: [],
    startedAt,
    status: "ok",
    usage: hasUsage ? {costUsd, inputTokens, outputTokens} : undefined,
  };
};

describe("LocalTraceStore trace metadata", () => {
  let store: LocalTraceStore;

  beforeEach(async () => {
    new ObservabilityApp({plugins: [createLocalObservabilityPlugin()]});
    store = new LocalTraceStore();
    await registerObsTrace().deleteMany({});
    await registerObsSpan().deleteMany({});
  });

  afterEach(() => {
    resetObservabilityApp();
  });

  it("stores trace and span metadata, model parameters, and environment, and returns them from getDetail", async () => {
    const {id} = await store.exportTrace({
      ...seedTrace({name: "generate"}),
      environment: "production",
      metadata: {promptName: "gpt/riskAssessmentPatient", requestType: "message-risk-assessment"},
      spans: [
        {
          endedAt: START.plus({milliseconds: 2000}).toISO() ?? undefined,
          environment: "production",
          id: "span-llm",
          kind: "LLM",
          metadata: {"ai.model.id": "gemini-4-hydrogen"},
          modelParameters: {maxRetries: 2, seed: 0, temperature: 0, topP: 0.95},
          name: "ai.streamText.doStream",
          startedAt: START.toISO() ?? "",
          status: "ok",
        },
      ],
    });

    const detail = await store.getDetail(id);
    expect(detail.environment).toBe("production");
    expect(detail.metadata).toEqual({
      promptName: "gpt/riskAssessmentPatient",
      requestType: "message-risk-assessment",
    });
    expect(detail.spans).toHaveLength(1);
    const [span] = detail.spans;
    expect(span?.environment).toBe("production");
    expect(span?.metadata).toEqual({"ai.model.id": "gemini-4-hydrogen"});
    expect(span?.modelParameters).toEqual({maxRetries: 2, seed: 0, temperature: 0, topP: 0.95});
  });

  it("leaves metadata undefined when the trace did not send any", async () => {
    const {id} = await store.exportTrace(seedTrace({name: "bare"}));
    const detail = await store.getDetail(id);
    expect(detail.metadata).toBeUndefined();
    expect(detail.environment).toBeUndefined();
  });
});

describe("LocalTraceStore range filters", () => {
  let store: LocalTraceStore;

  const names = async (
    ranges: Parameters<LocalTraceStore["list"]>[0]["ranges"],
    extra: Partial<Parameters<LocalTraceStore["list"]>[0]> = {}
  ): Promise<string[]> => {
    const listed = await store.list({ranges, sort: "name", ...extra});
    return listed.data.map((row) => row.name);
  };

  beforeEach(async () => {
    new ObservabilityApp({plugins: [createLocalObservabilityPlugin()]});
    store = new LocalTraceStore();
    await registerObsTrace().deleteMany({});
    await registerObsSpan().deleteMany({});
    const traces: SeedTrace[] = [
      {costUsd: 0.01, endedAfterMs: 1000, inputTokens: 100, name: "a-small", outputTokens: 50},
      {costUsd: 0.1, endedAfterMs: 5000, inputTokens: 1000, name: "b-medium", outputTokens: 500},
      {costUsd: 1, endedAfterMs: 60000, inputTokens: 10000, name: "c-large", outputTokens: 5000},
      {name: "d-unfinished"},
    ];
    for (const trace of traces) {
      await store.exportTrace(seedTrace(trace));
    }
  });

  afterEach(() => {
    resetObservabilityApp();
  });

  it("filters by a minimum cost on its own", async () => {
    expect(await names({cost: {min: 0.05}})).toEqual(["b-medium", "c-large"]);
  });

  it("filters by a maximum cost on its own", async () => {
    expect(await names({cost: {max: 0.05}})).toEqual(["a-small"]);
  });

  it("filters by a cost range and leaves out traces with no usage", async () => {
    expect(await names({cost: {max: 0.5, min: 0.05}})).toEqual(["b-medium"]);
  });

  it("filters by latency in milliseconds and never matches unfinished traces", async () => {
    expect(await names({latencyMs: {min: 2000}})).toEqual(["b-medium", "c-large"]);
    expect(await names({latencyMs: {max: 2000}})).toEqual(["a-small"]);
  });

  it("filters input and output tokens independently", async () => {
    expect(await names({inputTokens: {max: 5000, min: 500}})).toEqual(["b-medium"]);
    expect(await names({outputTokens: {min: 1000}})).toEqual(["c-large"]);
  });

  it("combines several ranges with each other and with the standard filters", async () => {
    expect(await names({cost: {min: 0.05}, inputTokens: {max: 1000}})).toEqual(["b-medium"]);
    expect(await names({cost: {min: 0.05}}, {prompt: "nope"})).toEqual([]);
  });

  it("counts the filtered total so pagination follows the filter", async () => {
    const listed = await store.list({limit: 1, page: 1, ranges: {cost: {min: 0.05}}});
    expect(listed.meta.total).toBe(2);
    expect(listed.data).toHaveLength(1);
  });

  it("rejects a negative or non-numeric bound", async () => {
    let caught: unknown;
    try {
      await store.list({ranges: {cost: {min: -1}}});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(APIError);
  });
});
