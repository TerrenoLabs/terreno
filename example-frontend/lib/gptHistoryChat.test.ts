import {describe, expect, it} from "bun:test";

import type {GptHistory} from "@/types/gptHistory";

import {componentCaption, mapHistoryToChat} from "./gptHistoryChat";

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

describe("componentCaption", () => {
  it("counts the blocks of a block document", () => {
    expect(componentCaption("v: 1\nblocks:\n  - type: divider\n")).toBe("1 component");
    expect(
      componentCaption("v: 1\nblocks:\n  - type: divider\n  - type: divider\n  - type: divider\n")
    ).toBe("3 components");
  });

  it("gives no caption for plain text", () => {
    expect(componentCaption("Lisbon and Porto.")).toBeUndefined();
  });
});

describe("mapHistoryToChat content", () => {
  it("maps text, image, and file parts", () => {
    const chat = mapHistoryToChat(
      historyWith([
        {
          content: [
            {text: "Look at these", type: "text"},
            {mimeType: "image/png", type: "image", url: "https://example.com/a.png"},
            {filename: "notes.pdf", mimeType: "application/pdf", type: "file"},
          ],
          text: "Look at these",
          type: "user",
        },
      ] as GptHistory["prompts"])
    );

    expect(chat.prompts[0]?.contentParts).toEqual([
      {text: "Look at these", type: "text"},
      {mimeType: "image/png", type: "image", url: "https://example.com/a.png"},
      {filename: "notes.pdf", mimeType: "application/pdf", type: "file", url: ""},
    ]);
  });

  it("maps a stored artifact part to an artifact card part", () => {
    const chat = mapHistoryToChat(
      historyWith([
        {
          content: [
            {
              artifactId: "6650f1c2a1b2c3d4e5f60720",
              kind: "design",
              mimeType: "image/svg+xml",
              name: "Bake sale poster",
              type: "artifact",
              version: 2,
              versionId: "6650f1c2a1b2c3d4e5f60721",
            },
          ],
          text: "Here is your poster.",
          type: "assistant",
        },
      ] as unknown as GptHistory["prompts"])
    );

    expect(chat.prompts[0]?.contentParts).toEqual([
      {
        artifactId: "6650f1c2a1b2c3d4e5f60720",
        kind: "design",
        mimeType: "image/svg+xml",
        name: "Bake sale poster",
        type: "artifact",
        version: 2,
        versionId: "6650f1c2a1b2c3d4e5f60721",
      },
    ]);
  });

  it("captions a block reply and keeps tool calls, tool results, and trace ids", () => {
    const chat = mapHistoryToChat(
      historyWith([
        {
          args: {city: "Lisbon"},
          text: "Tool call: weather",
          toolCallId: "call_1",
          toolName: "weather",
          type: "tool-call",
        },
        {
          result: {tempC: 21},
          text: "Tool result: weather",
          toolCallId: "call_1",
          toolName: "weather",
          type: "tool-result",
        },
        {
          status: "complete",
          text: "v: 1\nblocks:\n  - type: divider\n",
          traceId: "trace-1",
          type: "assistant",
        },
      ] as GptHistory["prompts"])
    );

    expect(chat.prompts[0]?.toolCall).toEqual({
      args: {city: "Lisbon"},
      toolCallId: "call_1",
      toolName: "weather",
    });
    expect(chat.prompts[1]?.toolResult).toEqual({
      result: {tempC: 21},
      toolCallId: "call_1",
      toolName: "weather",
    });
    expect(chat.prompts[2]).toMatchObject({blockNote: "1 component", traceId: "trace-1"});
  });
});
