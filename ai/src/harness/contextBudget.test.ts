import {describe, expect, it} from "bun:test";
import mongoose from "mongoose";
import type {HarnessMessageDocument} from "../types/harness";
import type {HarnessModels} from "./commit";
import {estimateContextTokens, estimateHistoryTokens} from "./contextBudget";
import {
  defineAgent,
  type HarnessModelRef,
  estimateContextTokens as publicEstimateContextTokens,
} from "./harness";

const MODEL: HarnessModelRef = {modelId: "budget-model", provider: "mock"};

const agentWithContext = (context: Record<string, unknown>) =>
  defineAgent({
    context,
    instructions: "Answer.",
    model: MODEL,
    name: "test.contextBudget",
    tools: [],
  } as never);

describe("estimateContextTokens", () => {
  it("is exported from the public harness entry point", () => {
    expect(publicEstimateContextTokens).toBe(estimateContextTokens);
  });

  it("is chars/4 when no request has reported usage yet", () => {
    expect(estimateContextTokens({texts: ["x".repeat(400)]})).toBe(100);
  });

  it("adds the last request's input tokens to the new messages' estimate", () => {
    expect(estimateContextTokens({lastInputTokens: 1000, texts: ["x".repeat(40)]})).toBe(1010);
  });

  it("rounds the summed characters up, not each text", () => {
    expect(estimateContextTokens({texts: ["a", "b", "c"]})).toBe(1);
    expect(estimateContextTokens({lastInputTokens: 1000, texts: ["x".repeat(41)]})).toBe(1011);
  });

  it("is zero for no usage and no texts", () => {
    expect(estimateContextTokens({texts: []})).toBe(0);
  });

  it("is exactly lastInputTokens when nothing was added since", () => {
    expect(estimateContextTokens({lastInputTokens: 777, texts: []})).toBe(777);
  });
});

describe("defineAgent context options", () => {
  it("throws when reserveTokens equals contextWindow", () => {
    expect(() => agentWithContext({contextWindow: 1000, reserveTokens: 1000})).toThrow();
  });

  it("throws when reserveTokens exceeds contextWindow", () => {
    expect(() => agentWithContext({contextWindow: 1000, reserveTokens: 5000})).toThrow();
  });

  it("accepts a reserve below the window", () => {
    expect(() => agentWithContext({contextWindow: 100_000, reserveTokens: 1000})).not.toThrow();
  });
});

interface StubSpan {
  parentSpanId: mongoose.Types.ObjectId;
  traceId: mongoose.Types.ObjectId;
  usage: {inputTokens: number};
}

const CONVERSATION_ID = new mongoose.Types.ObjectId();
const TRACE_ID = new mongoose.Types.ObjectId();
const TURN = {
  _id: new mongoose.Types.ObjectId(),
  rootSpanId: new mongoose.Types.ObjectId(),
  traceId: TRACE_ID,
};

const message = ({
  conversationId = CONVERSATION_ID,
  role,
  seq,
  text,
  turnTaskId,
}: {
  conversationId?: mongoose.Types.ObjectId;
  role: "assistant" | "system" | "user";
  seq: number;
  text: string;
  turnTaskId?: mongoose.Types.ObjectId;
}): HarnessMessageDocument =>
  ({
    conversationId,
    parts: [{text, type: "text"}],
    role,
    seq,
    turnTaskId,
  }) as HarnessMessageDocument;

/** Stub models: the turn task and LLM spans, newest last, matched on parentSpanId and traceId. */
const stubModels = (spans: StubSpan[]): HarnessModels =>
  ({
    span: {
      find: (filter: {
        parentSpanId?: mongoose.Types.ObjectId;
        traceId: mongoose.Types.ObjectId;
      }) => {
        const matches = spans
          .filter(
            (span) =>
              String(span.traceId) === String(filter.traceId) &&
              (filter.parentSpanId === undefined ||
                String(span.parentSpanId) === String(filter.parentSpanId))
          )
          .reverse();
        return {sort: () => ({limit: (count: number) => matches.slice(0, count)})};
      },
    },
    task: {
      findOneOrNone: async ({_id}: {_id: mongoose.Types.ObjectId}) =>
        String(_id) === String(TURN._id) ? TURN : null,
    },
  }) as unknown as HarnessModels;

describe("estimateHistoryTokens", () => {
  const agentSpan: StubSpan = {
    parentSpanId: TURN.rootSpanId,
    traceId: TRACE_ID,
    usage: {inputTokens: 5000},
  };
  const history = [
    message({role: "user", seq: 10, text: "x".repeat(40)}),
    message({role: "assistant", seq: 11, text: "y".repeat(40), turnTaskId: TURN._id}),
    message({role: "user", seq: 12, text: "z".repeat(40)}),
  ];

  it("adds the agent request's input tokens to the messages since its reply", async () => {
    const estimate = await estimateHistoryTokens({history, models: stubModels([agentSpan])});
    expect(estimate).toBe(5000 + 20);
  });

  it("ignores a newer LLM span from a child task on the same trace", async () => {
    const summarizerSpan: StubSpan = {
      parentSpanId: new mongoose.Types.ObjectId(),
      traceId: TRACE_ID,
      usage: {inputTokens: 90_000},
    };
    const estimate = await estimateHistoryTokens({
      history,
      models: stubModels([agentSpan, summarizerSpan]),
    });
    expect(estimate).toBe(5000 + 20);
  });

  it("estimates by size when the boundary was placed after the agent request", async () => {
    const boundary = message({role: "system", seq: 13, text: "s".repeat(40)});
    const estimate = await estimateHistoryTokens({
      boundary,
      history,
      models: stubModels([{...agentSpan, usage: {inputTokens: 90_000}}]),
    });
    expect(estimate).toBe(40);
  });

  it("keeps the reported figure when the boundary predates the agent request", async () => {
    const boundary = message({role: "system", seq: 9, text: "s".repeat(40)});
    const estimate = await estimateHistoryTokens({
      boundary,
      history,
      models: stubModels([agentSpan]),
    });
    expect(estimate).toBe(5000 + 20);
  });

  it("keeps the reported figure when the boundary is in an older conversation of a fork chain", async () => {
    const boundary = message({
      conversationId: new mongoose.Types.ObjectId(),
      role: "system",
      seq: 50,
      text: "s".repeat(40),
    });
    const estimate = await estimateHistoryTokens({
      boundary,
      history,
      models: stubModels([agentSpan]),
    });
    expect(estimate).toBe(5000 + 20);
  });
});
