import {describe, expect, it} from "bun:test";

import type {GptHistory} from "@/types/gptHistory";

import {isReplyLive, mapHistoryToChat, mapViewToChat} from "./gptHistoryChat";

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

describe("block captions on assistant replies", () => {
  const captionOf = (text: string): string | undefined =>
    mapHistoryToChat(historyWith([{text, type: "assistant"}])).prompts[0]?.blockNote;

  it("counts the blocks of a block document", () => {
    expect(captionOf("v: 1\nblocks:\n  - type: divider\n")).toBe("1 component");
    expect(
      captionOf("v: 1\nblocks:\n  - type: divider\n  - type: divider\n  - type: divider\n")
    ).toBe("3 components");
  });

  it("gives no caption for plain text", () => {
    expect(captionOf("Lisbon and Porto.")).toBeUndefined();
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

describe("mapViewToChat", () => {
  it("maps saved rows, then the reply in flight with its tool calls", () => {
    const messages = mapViewToChat({
      messages: [{text: "hi", type: "user"}],
      status: "busy",
      streaming: {
        text: "Working",
        toolCalls: [{args: {}, result: {open: 2}, toolCallId: "c1", toolName: "todoStats"}],
      },
    });
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "tool-call",
      "tool-result",
      "assistant",
    ]);
    expect(messages.at(-1)?.content).toBe("Working");
  });

  it("skips result-only calls and calls the saved rows already hold", () => {
    const messages = mapViewToChat({
      messages: [
        {text: "hi", type: "user"},
        {args: {}, toolCallId: "c1", toolName: "todoStats", type: "tool-call"},
        {result: {open: 2}, toolCallId: "c1", toolName: "todoStats", type: "tool-result"},
      ],
      status: "busy",
      streaming: {
        text: "Working",
        toolCalls: [
          // A legacy resume replays the saved call and its result.
          {args: {}, result: {open: 2}, toolCallId: "c1", toolName: "todoStats"},
          // A resumed approval streams only its result.
          {isResultOnly: true, result: {approved: true}, toolCallId: "c2", toolName: "archive"},
        ],
      },
    });
    expect(
      messages.map((message) => [
        message.role,
        message.toolCall?.toolCallId ?? message.toolResult?.toolCallId,
      ])
    ).toEqual([
      ["user", undefined],
      ["tool-call", "c1"],
      ["tool-result", "c1"],
      ["tool-result", "c2"],
      ["assistant", undefined],
    ]);
  });

  it("shows tool rows that arrived after the reply's text after it, as the legacy chat did", () => {
    const messages = mapViewToChat({
      messages: [{text: "clean up", type: "user"}],
      status: "busy",
      streaming: {
        text: "Deleting them now.",
        toolCalls: [
          {args: {}, result: {count: 2}, toolCallId: "c0", toolName: "todoStats"},
          {
            isResultAfterText: true,
            isResultOnly: true,
            result: {deleted: 2},
            toolCallId: "c1",
            toolName: "deleteCompletedTodos",
          },
          {args: {}, isCallAfterText: true, toolCallId: "c2", toolName: "todoStats"},
        ],
      },
    });
    expect(
      messages.map((message) => [
        message.role,
        message.toolCall?.toolCallId ?? message.toolResult?.toolCallId,
      ])
    ).toEqual([
      ["user", undefined],
      ["tool-call", "c0"],
      ["tool-result", "c0"],
      ["assistant", undefined],
      ["tool-result", "c1"],
      ["tool-call", "c2"],
    ]);
  });

  it("shows the answer to a resolved ask from its result row", () => {
    const messages = mapViewToChat({
      messages: [
        {
          args: {prompt: "Pick"},
          ask: {kind: "choice", status: "answered"},
          toolCallId: "t1",
          toolName: "ask_choice",
          type: "tool-call",
        },
        {
          result: {action: "accept", content: {selected: ["a"]}},
          toolCallId: "t1",
          toolName: "ask_choice",
          type: "tool-result",
        },
      ],
    });
    expect(messages[0].ask).toMatchObject({
      response: {action: "accept", content: {selected: ["a"]}},
      status: "answered",
    });
  });

  it("keeps a pending ask's input and card from the view's pendingAsk", () => {
    const messages = mapViewToChat({
      messages: [
        {
          args: {},
          ask: {kind: "choice", status: "pending"},
          toolCallId: "t1",
          toolName: "ask_choice",
          type: "tool-call",
        },
      ],
      pendingAsk: {input: {prompt: "Pick"}, simple: {title: "T"}, toolCallId: "t1"},
    });
    expect(messages[0].ask).toMatchObject({input: {prompt: "Pick"}, status: "pending"});
  });
});

describe("isReplyLive", () => {
  const view = (status: "busy" | "idle"): {status: "busy" | "idle"} => ({status});

  it("keeps the last saved reply settled while a reopened chat waits for its stream", () => {
    expect(isReplyLive({isStreaming: true, view: view("idle")})).toBe(false);
    expect(isReplyLive({isStreaming: true, view: undefined})).toBe(false);
  });

  it("marks the reply live while a turn runs", () => {
    expect(isReplyLive({isStreaming: true, view: view("busy")})).toBe(true);
    expect(isReplyLive({isStreaming: false, view: view("busy")})).toBe(false);
  });
});
