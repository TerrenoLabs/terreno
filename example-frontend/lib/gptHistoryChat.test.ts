import {describe, expect, it} from "bun:test";

import type {GptHistory} from "@/types/gptHistory";

import {mapHistoryToChat} from "./gptHistoryChat";

const historyWith = (prompts: GptHistory["prompts"]): GptHistory =>
  ({
    _id: "6650f1c2a1b2c3d4e5f60718",
    created: "2026-12-03T10:00:00.000Z",
    prompts,
    title: "Trip ideas",
    updated: "2026-12-03T10:05:00.000Z",
    userId: "6650f1c2a1b2c3d4e5f60719",
  }) as GptHistory;

describe("mapHistoryToChat", () => {
  it("marks a reply the user stopped as interrupted, keeping its partial text", () => {
    const chat = mapHistoryToChat(
      historyWith([
        {text: "Plan a trip", type: "user"},
        {status: "interrupted", text: "Here are three options: 1. Lisb", type: "assistant"},
        {text: "only Portugal", type: "user"},
        {status: "complete", text: "Lisbon and Porto.", type: "assistant"},
      ])
    );

    expect(chat.prompts.map((message) => message.isInterrupted)).toEqual([
      undefined,
      true,
      undefined,
      undefined,
    ]);
    expect(chat.prompts[1]?.content).toBe("Here are three options: 1. Lisb");
  });

  it("keeps the id, title, and roles of the stored conversation", () => {
    const chat = mapHistoryToChat(
      historyWith([
        {text: "Hi", type: "user"},
        {status: "complete", text: "Hello", type: "assistant"},
      ])
    );

    expect(chat.id).toBe("6650f1c2a1b2c3d4e5f60718");
    expect(chat.title).toBe("Trip ideas");
    expect(chat.prompts.map((message) => message.role)).toEqual(["user", "assistant"]);
  });
});
