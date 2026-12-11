import {describe, expect, it} from "bun:test";

import {chatToolRefusal, eligibleChatTools} from "./chatToolEligibility";

const execute = async (): Promise<unknown> => ({});

describe("chatToolRefusal", () => {
  it("reserves ask_ names whenever asks are on, on either engine", () => {
    for (const engine of ["durable", "legacy"] as const) {
      expect(chatToolRefusal({areAsksOn: true, engine, tool: {execute, name: "ask_choice"}})).toBe(
        "uses a name reserved for asks"
      );
      expect(
        chatToolRefusal({areAsksOn: false, engine, tool: {execute, name: "ask_choice"}})
      ).toBeUndefined();
    }
  });

  it("refuses a tool with no execute on the durable engine only", () => {
    expect(
      chatToolRefusal({areAsksOn: true, engine: "durable", tool: {name: "pickFile"}})
    ).toContain("has no execute");
    expect(
      chatToolRefusal({areAsksOn: true, engine: "legacy", tool: {name: "pickFile"}})
    ).toBeUndefined();
  });

  it("refuses an always-approved tool on the durable engine with asks off, never a predicate rule", () => {
    const always = {execute, name: "deleteAll", needsApproval: true};
    const perCall = {execute, name: "deleteOne", needsApproval: () => true};
    expect(chatToolRefusal({areAsksOn: false, engine: "durable", tool: always})).toBe(
      "needs approval while asks are off"
    );
    expect(chatToolRefusal({areAsksOn: true, engine: "durable", tool: always})).toBeUndefined();
    expect(chatToolRefusal({areAsksOn: false, engine: "durable", tool: perCall})).toBeUndefined();
    expect(chatToolRefusal({areAsksOn: false, engine: "legacy", tool: always})).toBeUndefined();
  });
});

describe("eligibleChatTools", () => {
  it("keeps only the tools the chat offers", () => {
    const tools = {
      ask_override: {execute},
      clientOnly: {},
      lookup: {execute},
    };
    expect(Object.keys(eligibleChatTools(tools, {areAsksOn: true, engine: "durable"}))).toEqual([
      "lookup",
    ]);
    expect(Object.keys(eligibleChatTools(tools, {areAsksOn: false, engine: "legacy"}))).toEqual([
      "ask_override",
      "clientOnly",
      "lookup",
    ]);
  });
});
