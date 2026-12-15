import {describe, expect, it} from "bun:test";
import type {GptConversationDownload} from "@terreno/syncdb/react";
import type {GPTChatMessage} from "@terreno/ui";

import type {GptHistory} from "@/types/gptHistory";

import {
  isReplyLive,
  leftChatNotice,
  leftChatSendFailure,
  mapHistoryToChat,
  mapViewToChat,
} from "./gptHistoryChat";

/** The urls of a message's file and image parts. */
const urlsOf = (message: GPTChatMessage | undefined): string[] =>
  (message?.contentParts ?? []).flatMap((part) => {
    const url = (part as {url?: unknown}).url;
    return typeof url === "string" ? [url] : [];
  });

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

describe("mapHistoryToChat asks that reuse a call id", () => {
  it("gives the pending ask's input and card only to the latest row with its call id", () => {
    const oldInput = {options: [{id: "a", label: "A"}], prompt: "Old question?", select: "one"};
    const newInput = {options: [{id: "b", label: "B"}], prompt: "New question?", select: "one"};
    const history = {
      ...historyWith([
        {
          args: oldInput,
          ask: {kind: "choice", status: "answered"},
          toolCallId: "call_x",
          toolName: "ask_choice",
          type: "tool-call",
        },
        {
          result: {action: "accept"},
          toolCallId: "call_x",
          toolName: "ask_choice",
          type: "tool-result",
        },
        {
          args: newInput,
          ask: {kind: "choice", status: "pending"},
          toolCallId: "call_x",
          toolName: "ask_choice",
          type: "tool-call",
        },
      ] as GptHistory["prompts"]),
      pendingAsk: {
        created: "2026-12-03T10:05:00.000Z",
        input: newInput,
        kind: "choice",
        simple: {buttons: [], question: "New question?", title: "New"},
        toolCallId: "call_x",
      },
    } as GptHistory;

    const chat = mapHistoryToChat(history);

    expect(chat.prompts[0]?.ask).toMatchObject({input: oldInput, status: "answered"});
    expect(chat.prompts[0]?.ask?.simple).toBeUndefined();
    expect(chat.prompts[2]?.ask).toMatchObject({input: newInput, status: "pending"});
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

  it("pairs each answered ask with the result after it when a call id is reused", () => {
    const ask = (toolCallId: string) => ({
      args: {},
      toolCallId,
      toolName: "ask_choice",
      type: "tool-call",
    });
    const result = (value: string) => ({
      result: {action: "accept", content: {pick: value}},
      toolCallId: "call_plan",
      toolName: "ask_choice",
      type: "tool-result",
    });
    const chat = mapHistoryToChat(
      historyWith([
        {...ask("call_plan"), ask: {input: {prompt: "One?"}, kind: "choice", status: "answered"}},
        result("first"),
        {...ask("call_plan"), ask: {input: {prompt: "Two?"}, kind: "choice", status: "answered"}},
        result("second"),
      ] as unknown as GptHistory["prompts"])
    );

    const responses = chat.prompts.map((row) => row.ask?.response);
    expect(responses[0]).toEqual({action: "accept", content: {pick: "first"}});
    expect(responses[2]).toEqual({action: "accept", content: {pick: "second"}});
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

  it("names the chat and asking turn on the pending ask, and on no other ask", () => {
    const askRow = (status: "answered" | "pending") => ({
      args: {},
      ask: {kind: "confirm" as const, status},
      toolCallId: "a1",
      toolName: "ask_confirm",
      type: "tool-call",
    });
    const messages = mapViewToChat({
      historyId: "h7",
      messages: [
        {text: "hi", type: "user"},
        askRow("answered"),
        {
          result: {action: "accept"},
          toolCallId: "a1",
          toolName: "ask_confirm",
          type: "tool-result",
        },
        askRow("pending"),
      ],
      pendingAsk: {input: {}, simple: {}, toolCallId: "a1", turnTaskId: "turn-2"},
      status: "idle",
    });
    const asks = messages.flatMap((message) => (message.ask ? [message.ask] : []));
    expect(asks.map((ask) => [ask.status, ask.historyId, ask.turnTaskId])).toEqual([
      ["answered", undefined, undefined],
      ["pending", "h7", "turn-2"],
    ]);
  });

  it("marks the reply in flight unsaved, so only saved rows can be rated", () => {
    const messages = mapViewToChat({
      messages: [
        {text: "hi", type: "user"},
        {text: "Saved reply", type: "assistant"},
        {text: "again", type: "user"},
      ],
      status: "idle",
      streaming: {text: "Partial", toolCalls: []},
    });
    expect(messages.map((message) => Boolean(message.isUnsaved))).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  it("marks rows past the view's saved count unsaved", () => {
    const messages = mapViewToChat({
      messages: [
        {text: "hi", type: "user"},
        {status: "complete", text: "Finished here after an error", type: "assistant"},
      ],
      savedCount: 1,
      status: "idle",
    });
    expect(messages.map((message) => Boolean(message.isUnsaved))).toEqual([false, true]);
  });

  it("names which call with its id in the turn the pending ask is", () => {
    const messages = mapViewToChat({
      historyId: "h7",
      messages: [
        {text: "hi", type: "user"},
        {args: {}, toolCallId: "a1", toolName: "lookup", type: "tool-call"},
        {result: {}, toolCallId: "a1", toolName: "lookup", type: "tool-result"},
        {
          args: {},
          ask: {kind: "confirm", status: "pending"},
          toolCallId: "a1",
          toolName: "ask_confirm",
          type: "tool-call",
        },
      ],
      pendingAsk: {input: {}, simple: {}, toolCallId: "a1", turnTaskId: "turn-2"},
      status: "idle",
    });
    expect(messages.at(-1)?.ask?.occurrence).toBe(2);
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

  it("shows the reply in flight's rows in the order they arrived, around its text", () => {
    const messages = mapViewToChat({
      messages: [{text: "clean up", type: "user"}],
      status: "busy",
      streaming: {
        parts: [{type: "image", url: "http://x/after.png"}],
        rows: [
          {status: "complete", text: "Deleting them now.", type: "assistant"},
          {args: {}, toolCallId: "c1", toolName: "deleteCompletedTodos", type: "tool-call"},
          {args: {}, toolCallId: "c2", toolName: "todoStats", type: "tool-call"},
          {
            result: {deleted: 2},
            toolCallId: "c1",
            toolName: "deleteCompletedTodos",
            type: "tool-result",
          },
        ],
        text: "Done.",
        toolCalls: [],
      },
    });
    expect(
      messages.map((message) => [
        message.role,
        message.toolCall?.toolCallId ?? message.toolResult?.toolCallId ?? message.content,
      ])
    ).toEqual([
      ["user", "clean up"],
      ["assistant", "Deleting them now."],
      ["tool-call", "c1"],
      ["tool-call", "c2"],
      ["tool-result", "c1"],
      ["assistant", "Done."],
    ]);
    expect(messages.at(-1)?.contentParts).toEqual([
      {mimeType: undefined, type: "image", url: "http://x/after.png"},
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

  it("shows a finished turn's downloads on the result rows of the calls that sent them", () => {
    const rows = [
      {text: "export twice", type: "user"},
      {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
      {result: {ok: 1}, toolCallId: "c1", toolName: "export", type: "tool-result"},
      {args: {}, toolCallId: "c2", toolName: "export", type: "tool-call"},
      {result: {ok: 2}, toolCallId: "c2", toolName: "export", type: "tool-result"},
      {status: "complete", text: "Both exports are ready.", type: "assistant"},
    ];
    const messages = mapViewToChat({
      downloads: [
        {
          file: {filename: "a.csv", id: "piece-a", mimeType: "text/csv", url: "data:text/csv,a"},
          toolCallId: "c2",
        },
        {
          file: {expired: true, filename: "b.csv", id: "piece-b", mimeType: "text/csv", url: ""},
          toolCallId: "c1",
        },
        // A call the transcript holds no result for has nowhere to show its file.
        {file: {filename: "c.csv", url: "data:text/csv,c"}, toolCallId: "gone"},
      ],
      messages: rows,
      savedCount: rows.length,
      status: "idle",
    });
    // No row is added or moved, and every saved row stays rateable.
    expect(messages.map((message) => String(message.role))).toEqual(rows.map((row) => row.type));
    expect(messages.some((message) => message.isUnsaved)).toBe(false);
    expect(messages[2]?.contentParts).toEqual([
      {expired: true, filename: "b.csv", mimeType: "text/csv", type: "file", url: ""},
    ]);
    expect(messages[4]?.contentParts).toEqual([
      {filename: "a.csv", mimeType: "text/csv", type: "file", url: "data:text/csv,a"},
    ]);
    expect(
      messages
        .flatMap((message) => message.contentParts ?? [])
        .map((part) => (part as {url?: string}).url)
    ).not.toContain("data:text/csv,c");
  });

  it("shows a resumed earlier turn's download on that turn's result, not a later turn's", () => {
    // Turn A sent the file; turn B, saved after it, reused the call id and occurrence.
    const rows = [
      {text: "export it", type: "user"},
      {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
      {result: {ok: 1}, toolCallId: "c1", toolName: "export", type: "tool-result"},
      {status: "complete", streamId: "turn-a", text: "Exported.", type: "assistant"},
      {text: "again", type: "user"},
      {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
      {result: {ok: 2}, toolCallId: "c1", toolName: "export", type: "tool-result"},
      {status: "complete", streamId: "turn-b", text: "Exported again.", type: "assistant"},
    ];
    const file = {filename: "a.csv", id: "piece-a", mimeType: "text/csv", url: "data:text/csv,a"};
    const messages = mapViewToChat({
      downloads: [{file, streamId: "turn-a", toolCallId: "c1", toolCallOccurrence: 1}],
      messages: rows,
      savedCount: rows.length,
      status: "idle",
    });
    expect(messages[2]?.contentParts).toEqual([
      {filename: "a.csv", mimeType: "text/csv", type: "file", url: "data:text/csv,a"},
    ]);
    expect(messages[6]?.contentParts).toBeUndefined();
  });

  it("shows a named turn's download on the latest turn when that turn saved no reply row", () => {
    // The turn paused at an ask after its file tool ran, so no assistant row names it yet.
    const rows = [
      {status: "complete", streamId: "turn-0", text: "Earlier.", type: "assistant"},
      {text: "export it", type: "user"},
      {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
      {result: {ok: 1}, toolCallId: "c1", toolName: "export", type: "tool-result"},
      {
        args: {},
        ask: {kind: "confirm", status: "pending"},
        toolCallId: "ask-1",
        toolName: "ask_confirm",
        type: "tool-call",
      },
    ];
    const messages = mapViewToChat({
      downloads: [
        {
          file: {filename: "a.csv", mimeType: "text/csv", url: "data:text/csv,a"},
          streamId: "turn-x",
          toolCallId: "c1",
        },
      ],
      messages: rows,
      savedCount: rows.length,
      status: "idle",
    });
    expect(messages[3]?.contentParts).toEqual([
      {filename: "a.csv", mimeType: "text/csv", type: "file", url: "data:text/csv,a"},
    ]);
  });

  it("leaves out a download whose turn has no saved reply row", () => {
    const rows = [
      {text: "export it", type: "user"},
      {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
      {result: {ok: 1}, toolCallId: "c1", toolName: "export", type: "tool-result"},
      {status: "complete", streamId: "turn-b", text: "Exported.", type: "assistant"},
    ];
    const messages = mapViewToChat({
      downloads: [
        {file: {filename: "a.csv", url: "data:text/csv,a"}, streamId: "turn-a", toolCallId: "c1"},
      ],
      messages: rows,
      savedCount: rows.length,
      status: "idle",
    });
    expect(messages.flatMap((message) => message.contentParts ?? [])).toEqual([]);
  });

  it("puts a download on the latest result of a reused call id, once", () => {
    const messages = mapViewToChat({
      downloads: [
        {file: {filename: "a.csv", id: "piece-a", url: "data:text/csv,a"}, toolCallId: "c1"},
      ],
      messages: [
        {text: "first", type: "user"},
        {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
        {result: {ok: 1}, toolCallId: "c1", toolName: "export", type: "tool-result"},
        {text: "second", type: "user"},
        {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
        {
          content: [{filename: "a.csv", id: "piece-a", type: "file", url: "data:text/csv,a"}],
          result: {ok: 2},
          toolCallId: "c1",
          toolName: "export",
          type: "tool-result",
        },
      ],
      status: "idle",
    });
    expect(messages[2]?.contentParts).toBeUndefined();
    expect(messages[5]?.contentParts).toHaveLength(1);
  });

  it("puts each download on the result of the call that sent it when one turn reuses a call id", () => {
    const rows = [
      {text: "export twice", type: "user"},
      {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
      {result: {ok: 1}, toolCallId: "c1", toolName: "export", type: "tool-result"},
      {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
      {result: {ok: 2}, toolCallId: "c1", toolName: "export", type: "tool-result"},
      {status: "complete", text: "Both exports are ready.", type: "assistant"},
    ];
    const messages = mapViewToChat({
      downloads: [
        {
          file: {filename: "a.csv", id: "piece-a", mimeType: "text/csv", url: "data:text/csv,a"},
          toolCallId: "c1",
          toolCallOccurrence: 1,
        },
        {
          file: {filename: "b.csv", id: "piece-b", mimeType: "text/csv", url: "data:text/csv,b"},
          toolCallId: "c1",
          toolCallOccurrence: 2,
        },
        // An occurrence the turn has no result for has nowhere to show its file.
        {
          file: {filename: "c.csv", id: "piece-c", mimeType: "text/csv", url: "data:text/csv,c"},
          toolCallId: "c1",
          toolCallOccurrence: 3,
        },
      ],
      messages: rows,
      status: "idle",
    });
    expect(messages[2]?.contentParts).toEqual([
      {filename: "a.csv", mimeType: "text/csv", type: "file", url: "data:text/csv,a"},
    ]);
    expect(messages[4]?.contentParts).toEqual([
      {filename: "b.csv", mimeType: "text/csv", type: "file", url: "data:text/csv,b"},
    ]);
    expect(
      messages
        .flatMap((message) => message.contentParts ?? [])
        .map((part) => (part as {url?: string}).url)
    ).not.toContain("data:text/csv,c");
  });

  it("counts a reused call id's occurrences by call as the server does, not by result", () => {
    const file = (name: string): {file: GptConversationDownload["file"]; toolCallId: string} => ({
      file: {filename: `${name}.csv`, id: `piece-${name}`, url: `data:text/csv,${name}`},
      toolCallId: "c1",
    });
    const messages = mapViewToChat({
      downloads: [
        {...file("a"), toolCallOccurrence: 1},
        {...file("b"), toolCallOccurrence: 2},
        {...file("c"), toolCallOccurrence: 3},
      ],
      messages: [
        {text: "export three times", type: "user"},
        // A call row while the call with its id waits on its result is that call again.
        {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
        {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
        {result: {ok: 1}, toolCallId: "c1", toolName: "export", type: "tool-result"},
        // A result with no open call adds no occurrence.
        {result: {ok: 2}, toolCallId: "c1", toolName: "export", type: "tool-result"},
        {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
        {result: {ok: 3}, toolCallId: "c1", toolName: "export", type: "tool-result"},
        {status: "complete", text: "Done.", type: "assistant"},
      ],
      status: "idle",
    });
    expect(urlsOf(messages[3])).toEqual(["data:text/csv,a"]);
    expect(urlsOf(messages[4])).toEqual([]);
    expect(urlsOf(messages[6])).toEqual(["data:text/csv,b"]);
    expect(messages.flatMap((message) => urlsOf(message))).not.toContain("data:text/csv,c");
  });

  it("puts a new call's file on its own result, not on an earlier turn's call's result-only row", () => {
    const messages = mapViewToChat({
      downloads: [
        {
          file: {filename: "a.csv", id: "piece-a", url: "data:text/csv,a"},
          toolCallId: "x",
          toolCallOccurrence: 1,
        },
      ],
      messages: [
        {text: "archive it", type: "user"},
        {args: {}, toolCallId: "x", toolName: "archive", type: "tool-call"},
        {text: "yes", type: "user"},
        // The earlier turn's gated call runs now: its result has no call row in this turn.
        {result: {approved: true}, toolCallId: "x", toolName: "archive", type: "tool-result"},
        {args: {}, toolCallId: "x", toolName: "export", type: "tool-call"},
        {result: {ok: 1}, toolCallId: "x", toolName: "export", type: "tool-result"},
        {status: "complete", text: "Done.", type: "assistant"},
      ],
      status: "idle",
    });
    expect(urlsOf(messages[3])).toEqual([]);
    expect(urlsOf(messages[5])).toEqual(["data:text/csv,a"]);
  });

  it("puts a file a result-only call sent on its result when the turn has no call with its id", () => {
    const messages = mapViewToChat({
      downloads: [
        {
          file: {filename: "a.csv", id: "piece-a", url: "data:text/csv,a"},
          toolCallId: "x",
          toolCallOccurrence: 1,
        },
      ],
      messages: [
        {text: "archive it", type: "user"},
        {args: {}, toolCallId: "x", toolName: "archive", type: "tool-call"},
        {text: "yes", type: "user"},
        {result: {approved: true}, toolCallId: "x", toolName: "archive", type: "tool-result"},
        {status: "complete", text: "Done.", type: "assistant"},
      ],
      status: "idle",
    });
    expect(urlsOf(messages[3])).toEqual(["data:text/csv,a"]);
  });

  it("never puts the finished turn's download on a later turn's result that reuses its call id", () => {
    const download = {
      file: {filename: "a.csv", id: "piece-a", mimeType: "text/csv", url: "data:text/csv,a"},
      toolCallId: "c1",
    };
    const finished = [
      {text: "first", type: "user"},
      {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
      {result: {ok: 1}, toolCallId: "c1", toolName: "export", type: "tool-result"},
    ];
    // The next turn runs and has committed a result of a call that reuses the id, with no file.
    const running = mapViewToChat({
      downloads: [download],
      messages: [
        ...finished,
        {text: "second", type: "user"},
        {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
        {result: {ok: 2}, toolCallId: "c1", toolName: "export", type: "tool-result"},
      ],
      status: "busy",
      streaming: {
        text: "",
        toolCalls: [{args: {}, result: {ok: 2}, toolCallId: "c1", toolName: "export"}],
      },
    });
    expect(running[5]?.contentParts).toBeUndefined();
    expect(running[2]?.contentParts).toHaveLength(1);
    // An idle view whose last turn has no result for the call leaves the file out rather than
    // putting it on an earlier turn's result.
    const idle = mapViewToChat({
      downloads: [download],
      messages: [...finished, {text: "second", type: "user"}, {text: "ok", type: "assistant"}],
      status: "idle",
    });
    expect(idle[2]?.contentParts).toBeUndefined();
  });

  it("never puts a download on an earlier turn's result while a turn an answered ask started runs", () => {
    const messages = mapViewToChat({
      downloads: [
        {file: {filename: "a.csv", id: "piece-a", url: "data:text/csv,a"}, toolCallId: "c1"},
      ],
      messages: [
        {text: "first", type: "user"},
        {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
        {result: {ok: 1}, toolCallId: "c1", toolName: "export", type: "tool-result"},
        // The finished turn: its call reused c1, sent the file, then asked.
        {text: "second", type: "user"},
        {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
        {result: {ok: 2}, toolCallId: "c1", toolName: "export", type: "tool-result"},
        {
          args: {},
          ask: {kind: "confirm", status: "answered"},
          toolCallId: "ask1",
          toolName: "ask_confirm",
          type: "tool-call",
        },
        // The answer starts the running turn.
        {
          result: {action: "accept"},
          toolCallId: "ask1",
          toolName: "ask_confirm",
          type: "tool-result",
        },
      ],
      status: "busy",
    });
    expect(messages[2]?.contentParts).toBeUndefined();
    expect(messages[5]?.contentParts).toHaveLength(1);
  });

  it("leaves a busy view's download out while the running turn's prompt is not saved yet", () => {
    const messages = mapViewToChat({
      downloads: [
        {file: {filename: "a.csv", id: "piece-a", url: "data:text/csv,a"}, toolCallId: "c1"},
      ],
      // The last boundary is the finished turn's own prompt: the running turn's is not saved.
      messages: [
        {text: "first", type: "user"},
        {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
        {result: {ok: 1}, toolCallId: "c1", toolName: "export", type: "tool-result"},
        {text: "second", type: "user"},
        {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
        {result: {ok: 2}, toolCallId: "c1", toolName: "export", type: "tool-result"},
        {status: "complete", text: "Exported.", type: "assistant"},
      ],
      status: "busy",
      streaming: {text: "Working", toolCalls: []},
    });
    expect(messages.flatMap((message) => urlsOf(message))).toEqual([]);
  });

  it("keeps a busy view's download on the finished turn once the running turn's prompt is saved", () => {
    const messages = mapViewToChat({
      downloads: [
        {file: {filename: "a.csv", id: "piece-a", url: "data:text/csv,a"}, toolCallId: "c1"},
      ],
      messages: [
        {text: "first", type: "user"},
        {args: {}, toolCallId: "c1", toolName: "export", type: "tool-call"},
        {result: {ok: 1}, toolCallId: "c1", toolName: "export", type: "tool-result"},
        {status: "complete", text: "Exported.", type: "assistant"},
        {text: "second", type: "user"},
        // The running reply's row keeps its place; a busy view leaves its text out.
        {content: [{type: "image", url: "https://x/i.png"}], text: "", type: "assistant"},
      ],
      status: "busy",
      streaming: {text: "Working", toolCalls: []},
    });
    expect(urlsOf(messages[2])).toEqual(["data:text/csv,a"]);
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

describe("leftChatSendFailure", () => {
  it("quotes the prompt that did not reach the chat the user left", () => {
    expect(leftChatSendFailure("  plan a trip ")).toBe(
      'Your message "plan a trip" did not reach the chat you sent it in. Open that chat and send it again.'
    );
  });

  it("shortens a long prompt", () => {
    expect(leftChatSendFailure("x".repeat(80))).toContain(`"${"x".repeat(60)}…"`);
  });
});

describe("leftChatNotice", () => {
  it("shows a failure of a chat the user left and is not back on", () => {
    expect(
      leftChatNotice({failure: new Error("lost"), hasLeftChat: true, notice: "Send it again."})
    ).toBe("Send it again.");
  });

  it("shows nothing when the user never left the chat, which shows the failure", () => {
    expect(
      leftChatNotice({failure: new Error("lost"), hasLeftChat: false, notice: "Send it again."})
    ).toBeUndefined();
  });
});
