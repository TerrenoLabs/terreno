import {describe, expect, it} from "bun:test";
import {estimateContextTokens} from "./contextBudget";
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
