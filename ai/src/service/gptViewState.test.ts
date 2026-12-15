import {afterEach, describe, expect, it} from "bun:test";
import mongoose from "mongoose";

import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {FileAttachment} from "../models/fileAttachment";
import {GptHistory} from "../models/gptHistory";
import type {GptHistoryPrompt, GptRouteOptions} from "../types";
import {
  createGptChatView,
  createViewTracker,
  type GptChatViewEvent,
  reduceGptChatView,
  viewEventOfFrame,
} from "./gptViewState";

// Contract (T9 test brief): `createGptChatView(historyId)` is the idle empty view, and
// `reduceGptChatView(view, event)` returns the next view without mutating the input.
const HISTORY_ID = "64b000000000000000000001";
const USER_ROW: GptHistoryPrompt = {text: "hi", type: "user"};
const REPLY_ROW: GptHistoryPrompt = {status: "complete", text: "Hello world", type: "assistant"};

describe("gptViewState reducer", () => {
  it("keeps a later step's call that reuses an answered call's id, and pairs each result with its own call", () => {
    const events = [
      {args: {q: 1}, toolCallId: "c1", toolName: "lookup", type: "toolCall"},
      {result: "first", toolCallId: "c1", type: "toolResult"},
      {args: {q: 2}, toolCallId: "c1", toolName: "lookup", type: "toolCall"},
      // A replayed frame of the open call is the same call, not a new one.
      {args: {q: 2}, toolCallId: "c1", toolName: "lookup", type: "toolCall"},
      {result: "second", toolCallId: "c1", type: "toolResult"},
    ] as const;
    const view = events.reduce(
      (current, event) => reduceGptChatView(current, event),
      createGptChatView("h1")
    );

    expect(view.streaming?.toolCalls).toEqual([
      {args: {q: 1}, result: "first", toolCallId: "c1", toolName: "lookup"},
      {args: {q: 2}, result: "second", toolCallId: "c1", toolName: "lookup"},
    ]);
  });

  it("starts idle and empty", () => {
    expect(createGptChatView(HISTORY_ID)).toEqual({
      historyId: HISTORY_ID,
      messages: [],
      queued: 0,
      status: "idle",
    });
  });

  it("accumulates text deltas into streaming.text and marks the view busy", () => {
    let view = createGptChatView(HISTORY_ID);
    view = reduceGptChatView(view, {text: "Hello ", type: "text"});
    view = reduceGptChatView(view, {text: "wor", type: "text"});
    expect(view.status).toBe("busy");
    expect(view.streaming?.text).toBe("Hello wor");
    expect(view.streaming?.toolCalls).toEqual([]);
  });

  it("tracks a tool call from start to finish", () => {
    let view = reduceGptChatView(createGptChatView(HISTORY_ID), {
      args: {q: 1},
      toolCallId: "c1",
      toolName: "lookup",
      type: "toolCall",
    });
    expect(view.streaming?.toolCalls).toHaveLength(1);
    expect(view.streaming?.toolCalls[0]).toMatchObject({toolCallId: "c1", toolName: "lookup"});
    view = reduceGptChatView(view, {result: {ok: true}, toolCallId: "c1", type: "toolResult"});
    expect(view.streaming?.toolCalls[0]).toMatchObject({result: {ok: true}, toolCallId: "c1"});
  });

  it("clears streaming and goes idle at turn end, taking the projected messages", () => {
    let view = reduceGptChatView(createGptChatView(HISTORY_ID), {
      text: "Hello world",
      type: "text",
    });
    view = reduceGptChatView(view, {messages: [USER_ROW, REPLY_ROW], type: "turnEnd"});
    expect(view.status).toBe("idle");
    expect(view.streaming).toBeUndefined();
    expect(view.messages).toEqual([USER_ROW, REPLY_ROW]);
  });

  it("sets the queued count, and the pending ask", () => {
    let view = reduceGptChatView(createGptChatView(HISTORY_ID), {queued: 2, type: "queued"});
    expect(view.queued).toBe(2);
    view = reduceGptChatView(view, {queued: 0, type: "queued"});
    expect(view.queued).toBe(0);
    view = reduceGptChatView(view, {pendingAsk: {toolCallId: "a1"}, type: "pendingAsk"});
    expect(view.pendingAsk).toEqual({toolCallId: "a1"});
  });

  it("does not mutate the input view", () => {
    const view = createGptChatView(HISTORY_ID);
    reduceGptChatView(view, {text: "x", type: "text"});
    expect(view.streaming).toBeUndefined();
    expect(view.status).toBe("idle");
  });
});

const eventOf = (frame: Record<string, unknown>): GptChatViewEvent => {
  const event = viewEventOfFrame(frame);
  if (!event) {
    throw new Error("expected a view event");
  }
  return event;
};

describe("viewEventOfFrame", () => {
  it("maps a text frame to a text event", () => {
    expect(viewEventOfFrame({text: "hi"})).toEqual({text: "hi", type: "text"});
  });

  it("maps a replace frame to a replaceText event", () => {
    expect(viewEventOfFrame({replace: true, text: "again"})).toEqual({
      text: "again",
      type: "replaceText",
    });
  });

  it("maps a toolCall frame so the call lands in streaming.toolCalls", () => {
    const event = eventOf({
      toolCall: {args: {q: 1}, toolCallId: "c1", toolName: "lookup"},
    });
    expect(event).toEqual({args: {q: 1}, toolCallId: "c1", toolName: "lookup", type: "toolCall"});
    const view = reduceGptChatView(createGptChatView(HISTORY_ID), event);
    expect(view.streaming?.toolCalls[0]).toMatchObject({toolCallId: "c1", toolName: "lookup"});
  });

  it("maps a toolResult frame so the result lands on its call", () => {
    let view = reduceGptChatView(
      createGptChatView(HISTORY_ID),
      eventOf({toolCall: {toolCallId: "c1", toolName: "lookup"}})
    );
    const event = eventOf({
      toolResult: {result: {ok: true}, toolCallId: "c1", toolName: "lookup"},
    });
    expect(event).toMatchObject({result: {ok: true}, toolCallId: "c1", type: "toolResult"});
    view = reduceGptChatView(view, event);
    expect(view.streaming?.toolCalls[0]).toMatchObject({result: {ok: true}, toolCallId: "c1"});
  });

  it("maps image and file frames so they land in streaming.media", () => {
    const image = {image: {mimeType: "image/png", url: "https://cdn.example.com/a.png"}};
    const file = {
      file: {filename: "r.csv", mimeType: "text/csv", url: "https://cdn.example.com/r.csv"},
    };
    let view = createGptChatView(HISTORY_ID);
    for (const frame of [image, file]) {
      const event = viewEventOfFrame(frame);
      if (!event) {
        return expect.unreachable("No event");
      }
      view = reduceGptChatView(view, event);
    }
    expect(view.streaming?.media).toEqual([image, file]);
    expect(viewEventOfFrame({file: {url: "https://cdn.example.com/r.csv"}})).toBeUndefined();
  });

  it("files a medium under the call whose result sent it, even when a later call streamed first", () => {
    let view = createGptChatView(HISTORY_ID);
    const download = {filename: "a.csv", mimeType: "text/csv", url: "data:text/csv;base64,YQ=="};
    for (const frame of [
      {toolCall: {toolCallId: "call_a", toolName: "export"}},
      {toolCall: {toolCallId: "call_b", toolName: "export"}},
      {file: {...download, toolCallId: "call_a"}},
      {toolResult: {result: {}, toolCallId: "call_a", toolName: "export"}},
    ]) {
      view = reduceGptChatView(view, eventOf(frame));
    }
    expect(view.streaming?.media).toEqual([
      {file: download, toolCallId: "call_a", toolCallOccurrence: 1},
    ]);
    view = reduceGptChatView(view, {messages: [], type: "turnEnd"});
    expect(view.downloads).toEqual([{file: download, toolCallId: "call_a", toolCallOccurrence: 1}]);
  });

  it("names which call with a reused id sent a download (D84)", () => {
    let view = createGptChatView(HISTORY_ID);
    const first = {filename: "a.csv", mimeType: "text/csv", url: "data:text/csv;base64,YQ=="};
    const second = {filename: "b.csv", mimeType: "text/csv", url: "data:text/csv;base64,Yg=="};
    for (const frame of [
      {toolCall: {toolCallId: "call_a", toolName: "export"}},
      {file: {...first, toolCallId: "call_a"}},
      {toolResult: {result: {}, toolCallId: "call_a", toolName: "export"}},
      // The provider reuses the id for a second call in the same turn.
      {toolCall: {toolCallId: "call_a", toolName: "export"}},
      {file: {...second, toolCallId: "call_a"}},
      {toolResult: {result: {}, toolCallId: "call_a", toolName: "export"}},
    ]) {
      view = reduceGptChatView(view, eventOf(frame));
    }
    view = reduceGptChatView(view, {messages: [], type: "turnEnd"});
    expect(view.downloads).toEqual([
      {file: first, toolCallId: "call_a", toolCallOccurrence: 1},
      {file: second, toolCallId: "call_a", toolCallOccurrence: 2},
    ]);
  });

  it("files a medium a frame names no call for under the latest call", () => {
    let view = createGptChatView(HISTORY_ID);
    const download = {filename: "a.csv", mimeType: "text/csv", url: "data:text/csv;base64,YQ=="};
    for (const frame of [
      {toolCall: {toolCallId: "call_a", toolName: "export"}},
      {toolCall: {toolCallId: "call_b", toolName: "export"}},
      {file: download},
    ]) {
      view = reduceGptChatView(view, eventOf(frame));
    }
    expect(view.streaming?.media).toEqual([
      {file: download, toolCallId: "call_b", toolCallOccurrence: 1},
    ]);
  });

  it("returns undefined for frames that do not change the view", () => {
    expect(viewEventOfFrame({done: true})).toBeUndefined();
    expect(viewEventOfFrame({})).toBeUndefined();
  });
});

describe("gptViewState reducer, more events", () => {
  it("clears a pending ask when the event carries none", () => {
    let view = reduceGptChatView(createGptChatView(HISTORY_ID), {
      pendingAsk: {toolCallId: "a1"},
      type: "pendingAsk",
    });
    view = reduceGptChatView(view, {pendingAsk: undefined, type: "pendingAsk"});
    expect(view.pendingAsk).toBeUndefined();
  });

  it("replaceText restarts the reply, messages swaps the transcript, busy marks busy", () => {
    let view = reduceGptChatView(createGptChatView(HISTORY_ID), {text: "old", type: "text"});
    view = reduceGptChatView(view, {text: "new", type: "replaceText"});
    expect(view.streaming?.text).toBe("new");
    view = reduceGptChatView(view, {messages: [USER_ROW], type: "messages"});
    expect(view.messages).toEqual([USER_ROW]);
    view = reduceGptChatView(createGptChatView(HISTORY_ID), {type: "busy"});
    expect(view.status).toBe("busy");
  });
});

describe("gptViewState reducer, unknown events", () => {
  it("returns the view unchanged for an event type it does not know", () => {
    const view = createGptChatView(HISTORY_ID);
    expect(reduceGptChatView(view, {type: "unknown"} as unknown as GptChatViewEvent)).toBe(view);
  });
});

describe("createViewTracker", () => {
  afterEach(async () => {
    await GptHistory.collection.deleteMany({});
    await registerHarnessConversation().collection.deleteMany({});
  });

  /** A history with one user row and its conversation with two queued submissions. */
  const seed = async (): Promise<{
    conversationId: mongoose.Types.ObjectId;
    historyId: mongoose.Types.ObjectId;
  }> => {
    const history = await GptHistory.create({
      prompts: [USER_ROW],
      userId: new mongoose.Types.ObjectId(),
    });
    const conversationId = new mongoose.Types.ObjectId();
    await registerHarnessConversation().collection.insertOne({
      _id: conversationId,
      queued: [{prompt: "a"}, {prompt: "b"}],
    });
    return {conversationId, historyId: history._id as mongoose.Types.ObjectId};
  };

  const capture = (): {
    frames: {meta?: {id?: number}; view: ReturnType<typeof createGptChatView>}[];
    write: (frame: {view: ReturnType<typeof createGptChatView>}, meta?: {id?: number}) => void;
  } => {
    const frames: {meta?: {id?: number}; view: ReturnType<typeof createGptChatView>}[] = [];
    return {frames, write: (frame, meta) => frames.push({meta, view: frame.view})};
  };

  it("sends the projected transcript and queue count with the reply in flight", async () => {
    const {conversationId, historyId} = await seed();
    const {frames, write} = capture();
    const tracker = createViewTracker({conversationId, historyId, write});

    tracker.markBusy("turn-1");
    tracker.seedStreaming("Hel");
    tracker.apply({text: "lo"});
    tracker.apply({toolCall: {args: {q: 1}, toolCallId: "c1", toolName: "lookup"}});
    tracker.apply({toolResult: {result: "found", toolCallId: "c1", toolName: "lookup"}});
    tracker.apply({done: true});
    await tracker.send({id: 7});

    expect(frames).toHaveLength(1);
    expect(frames[0].meta).toEqual({id: 7});
    const {view} = frames[0];
    expect(view.historyId).toBe(String(historyId));
    expect(view.status).toBe("busy");
    expect(view.queued).toBe(2);
    expect(view.messages.map((row) => row.text)).toEqual(["hi"]);
    expect(view.streaming?.text).toBe("Hello");
    expect(view.streaming?.toolCalls).toEqual([
      {args: {q: 1}, result: "found", toolCallId: "c1", toolName: "lookup"},
    ]);
  });

  it("keeps a finished turn's downloads for a late join whose terminal frames built a reply", async () => {
    const {conversationId, historyId} = await seed();
    const {frames, write} = capture();
    const tracker = createViewTracker({conversationId, historyId, write});
    const download = {filename: "a.csv", mimeType: "text/csv", url: "data:text/csv;base64,YQ=="};
    tracker.recordDownloads([
      {toolCall: {toolCallId: "call_a", toolName: "export"}},
      {file: {...download, toolCallId: "call_a"}},
      {toolResult: {result: {}, toolCallId: "call_a", toolName: "export"}},
    ]);
    await tracker.send();
    // The finished turn's terminal frames (its reply text, when the deltas expired) reach the
    // view before the turn's end.
    tracker.apply({replace: true, text: "Here is the export."});

    await tracker.sendTurnEnd({id: 4});

    const {view} = frames.at(-1) ?? expect.unreachable("No view");
    expect(view.status).toBe("idle");
    expect(view.downloads).toEqual([{file: download, toolCallId: "call_a", toolCallOccurrence: 1}]);
  });

  it("names each call a reused id made in a finished turn's recorded frames (D84)", async () => {
    const {conversationId, historyId} = await seed();
    const {frames, write} = capture();
    const tracker = createViewTracker({conversationId, historyId, write});
    const first = {filename: "a.csv", mimeType: "text/csv", url: "data:text/csv;base64,YQ=="};
    const second = {filename: "b.csv", mimeType: "text/csv", url: "data:text/csv;base64,Yg=="};
    tracker.recordDownloads([
      {toolCall: {toolCallId: "call_a", toolName: "export"}},
      {file: {...first, toolCallId: "call_a"}},
      {toolResult: {result: {}, toolCallId: "call_a", toolName: "export"}},
      // The provider reuses the id for a second call in the same turn.
      {toolCall: {toolCallId: "call_a", toolName: "export"}},
      {file: {...second, toolCallId: "call_a"}},
      {toolResult: {result: {}, toolCallId: "call_a", toolName: "export"}},
    ]);

    await tracker.sendTurnEnd({id: 4});

    const {view} = frames.at(-1) ?? expect.unreachable("No view");
    expect(view.downloads).toEqual([
      {file: first, toolCallId: "call_a", toolCallOccurrence: 1},
      {file: second, toolCallId: "call_a", toolCallOccurrence: 2},
    ]);
  });

  it("names the recorded occurrences the live reducer names for the same frames", async () => {
    const {conversationId, historyId} = await seed();
    const {frames, write} = capture();
    const tracker = createViewTracker({conversationId, historyId, write});
    const file = (name: string): {filename: string; mimeType: string; url: string} => ({
      filename: `${name}.csv`,
      mimeType: "text/csv",
      url: `data:text/csv;base64,${btoa(name)}`,
    });
    const turn = [
      // A result whose call came in an earlier turn adds no occurrence.
      {toolResult: {result: {}, toolCallId: "call_a", toolName: "export"}},
      {file: {...file("early"), toolCallId: "call_a"}},
      {toolCall: {toolCallId: "call_a", toolName: "export"}},
      // A call row while its call is open is that call again.
      {toolCall: {toolCallId: "call_a", toolName: "export"}},
      {file: {...file("one"), toolCallId: "call_a"}},
      {toolResult: {result: {}, toolCallId: "call_a", toolName: "export"}},
      {toolCall: {toolCallId: "call_a", toolName: "export"}},
      {file: {...file("two"), toolCallId: "call_a"}},
      {toolResult: {result: {}, toolCallId: "call_a", toolName: "export"}},
    ];
    let live = createGptChatView(HISTORY_ID);
    for (const frame of turn) {
      live = reduceGptChatView(live, viewEventOfFrame(frame) ?? expect.unreachable("No event"));
    }
    live = reduceGptChatView(live, {messages: [], type: "turnEnd"});
    tracker.recordDownloads(turn);

    await tracker.sendTurnEnd({id: 4});

    const {view} = frames.at(-1) ?? expect.unreachable("No view");
    expect(view.downloads).toEqual(live.downloads);
    expect(view.downloads?.map((download) => download.toolCallOccurrence)).toEqual([1, 1, 2]);
  });

  it("lists a recorded file once when the turn's terminal frames carry it again", async () => {
    const {conversationId, historyId} = await seed();
    const {frames, write} = capture();
    const tracker = createViewTracker({conversationId, historyId, write});
    const first = {filename: "a.csv", mimeType: "text/csv", url: "data:text/csv;base64,YQ=="};
    const second = {filename: "b.csv", mimeType: "text/csv", url: "data:text/csv;base64,Yg=="};
    tracker.recordDownloads([
      {toolCall: {toolCallId: "call_a", toolName: "export"}},
      {file: {...first, toolCallId: "call_a"}},
      {toolResult: {result: {}, toolCallId: "call_a", toolName: "export"}},
      {toolCall: {toolCallId: "call_a", toolName: "export"}},
      {file: {...second, toolCallId: "call_a"}},
      {toolResult: {result: {}, toolCallId: "call_a", toolName: "export"}},
    ]);
    await tracker.send();
    // The live view sees only the terminal frames, so it counts the second call's file as the
    // first call with the id.
    tracker.apply({file: {...second, toolCallId: "call_a"}});

    await tracker.sendTurnEnd({id: 4});

    const {view} = frames.at(-1) ?? expect.unreachable("No view");
    expect(view.downloads).toEqual([
      {file: first, toolCallId: "call_a", toolCallOccurrence: 1},
      {file: second, toolCallId: "call_a", toolCallOccurrence: 2},
    ]);
  });

  it("keeps the running turn's projected reply text out of a busy view whose replay has no text yet (R23 codex R7)", async () => {
    const {conversationId, historyId} = await seed();
    // The reply was projected as a complete row when the model's last step committed; the
    // resume's prefix (its started frame) holds no text, and its tail sends the deltas.
    await GptHistory.collection.updateOne({_id: historyId}, {
      $push: {prompts: {...REPLY_ROW, streamId: "turn-1"}},
    } as Record<string, unknown>);
    const {frames, write} = capture();
    const tracker = createViewTracker({conversationId, historyId, write});

    tracker.markBusy("turn-1");
    await tracker.send();
    tracker.apply({text: "Hello world"});
    await tracker.send();

    for (const {view} of frames) {
      expect(view.messages.map((row) => row.text)).toEqual(["hi"]);
    }
    expect(frames.at(-1)?.view.streaming?.text).toBe("Hello world");
    await tracker.sendTurnEnd();
    expect(frames.at(-1)?.view.messages.map((row) => row.text)).toEqual(["hi", "Hello world"]);
  });

  it("keeps every saved row at its stored index while it follows an earlier turn, so a rating hits its own prompt (R24 codex R7)", async () => {
    const {conversationId, historyId} = await seed();
    // An earlier turn's text-only reply, then a later turn's prompt and reply.
    await GptHistory.collection.updateOne({_id: historyId}, {
      $push: {
        prompts: {
          $each: [
            {...REPLY_ROW, streamId: "turn-1", text: "First reply"},
            {...USER_ROW, text: "again"},
            {...REPLY_ROW, streamId: "turn-2", text: "Second reply"},
          ],
        },
      },
    } as Record<string, unknown>);
    const {frames, write} = capture();
    const tracker = createViewTracker({conversationId, historyId, write});

    // A resume follows the earlier turn, so the view is busy with it.
    tracker.markBusy("turn-1");
    await tracker.send();

    // Its replay folds the earlier reply in as streaming.
    tracker.apply({text: "First reply"});
    await tracker.send();

    const stored = ((await GptHistory.findById(historyId).lean())?.prompts ??
      []) as GptHistoryPrompt[];
    const {view} = frames.at(-1) ?? expect.unreachable("No view");
    expect(view.messages).toHaveLength(stored.length);
    expect(view.messages[3]?.text).toBe("Second reply");
    expect(view.messages.map((row) => row.type)).toEqual(stored.map((row) => row.type));
    // The followed reply is shown once: as streaming, its saved row keeping only its place.
    const shown = [...view.messages.map((row) => row.text), view.streaming?.text];
    expect(shown.filter((text) => text === "First reply")).toHaveLength(1);
    await tracker.sendTurnEnd();
    expect(frames.at(-1)?.view.messages.map((row) => row.text)).toEqual(
      stored.map((row) => row.text)
    );
  });

  it("lists each call's file when two calls return the same bytes under different names (R23 codex R8)", async () => {
    const {conversationId, historyId} = await seed();
    const {frames, write} = capture();
    const tracker = createViewTracker({conversationId, historyId, write});
    const url = "data:text/csv;base64,YQ==";
    const first = {filename: "a.csv", mimeType: "text/csv", url};
    const second = {filename: "b.csv", mimeType: "text/csv", url};
    tracker.recordDownloads([
      {toolCall: {toolCallId: "call_a", toolName: "export"}},
      {file: {...first, toolCallId: "call_a"}},
      {toolResult: {result: {}, toolCallId: "call_a", toolName: "export"}},
      {toolCall: {toolCallId: "call_b", toolName: "export"}},
      {file: {...second, toolCallId: "call_b"}},
      {toolResult: {result: {}, toolCallId: "call_b", toolName: "export"}},
    ]);
    await tracker.send();
    // The terminal frames carry the second call's file again: it is the recorded copy.
    tracker.apply({file: {...second, toolCallId: "call_b"}});

    await tracker.sendTurnEnd({id: 4});

    const {view} = frames.at(-1) ?? expect.unreachable("No view");
    expect(view.downloads).toEqual([
      {file: first, toolCallId: "call_a", toolCallOccurrence: 1},
      {file: second, toolCallId: "call_b", toolCallOccurrence: 1},
    ]);
  });

  it("ends the turn idle with the reloaded transcript and the pending ask", async () => {
    const {conversationId, historyId} = await seed();
    const {frames, write} = capture();
    const tracker = createViewTracker({conversationId, historyId, write});
    tracker.apply({text: "Hello world"});
    await GptHistory.updateOne({_id: historyId}, {$push: {prompts: REPLY_ROW}});

    await GptHistory.updateOne(
      {_id: historyId},
      {$set: {pendingAsk: {kind: "confirm", toolCallId: "ask1"}}}
    );

    await tracker.sendTurnEnd({id: 3});

    expect(frames[0].meta).toEqual({id: 3});
    const {view} = frames[0];
    expect(view.status).toBe("idle");
    expect(view.streaming).toBeUndefined();
    expect(view.messages.map((row) => row.text)).toEqual(["hi", "Hello world"]);
    expect(view.pendingAsk).toEqual({toolCallId: "ask1"});
  });

  it("names the asking turn the history stored with the ask, not a later ask's that reused the call id", async () => {
    const {conversationId, historyId} = await seed();
    const olderTurn = new mongoose.Types.ObjectId();
    const newerTurn = new mongoose.Types.ObjectId();
    // The history still holds the older ask; the conversation already waits on a newer ask that
    // reused its call id.
    await GptHistory.updateOne(
      {_id: historyId},
      {$set: {pendingAsk: {kind: "confirm", toolCallId: "c1", turnTaskId: olderTurn}}}
    );
    await registerHarnessConversation().updateOne(
      {_id: conversationId},
      {
        $set: {
          pendingToolCall: {
            input: {},
            kind: "client",
            toolCallId: "c1",
            toolName: "ask_confirm",
            turnTaskId: newerTurn,
          },
        },
      }
    );
    const {frames, write} = capture();
    const tracker = createViewTracker({conversationId, historyId, write});

    await tracker.sendTurnEnd({id: 1});

    expect(frames[0].view.pendingAsk).toEqual({
      toolCallId: "c1",
      turnTaskId: String(olderTurn),
    });
  });

  it("ends a replayed older turn with the history's current ask, never the older turn's own", async () => {
    const {conversationId, historyId} = await seed();
    await GptHistory.updateOne(
      {_id: historyId},
      {$set: {pendingAsk: {kind: "confirm", toolCallId: "current"}}}
    );
    const {frames, write} = capture();
    const tracker = createViewTracker({conversationId, historyId, write});

    await tracker.sendTurnEnd({id: 1, pendingAsk: {toolCallId: "older"}} as never);
    await GptHistory.updateOne({_id: historyId}, {$unset: {pendingAsk: 1}});
    await tracker.sendTurnEnd({id: 2, pendingAsk: {toolCallId: "older"}} as never);

    expect(frames.map((frame) => frame.view.pendingAsk)).toEqual([
      {toolCallId: "current"},
      undefined,
    ]);
  });

  it("signs the owner's stored attachments in the view's transcript", async () => {
    const userId = new mongoose.Types.ObjectId();
    const gcsKey = `generated/${userId}/image.png`;
    await FileAttachment.create({
      filename: "image.png",
      gcsKey,
      mimeType: "image/png",
      size: 1,
      url: "https://storage.test/unsigned",
      userId,
    });
    const history = await GptHistory.create({
      prompts: [
        USER_ROW,
        {
          content: [
            {gcsKey, mimeType: "image/png", type: "image", url: "https://storage.test/unsigned"},
          ],
          status: "complete",
          text: "",
          type: "assistant",
        },
      ],
      userId,
    });
    const fileStorageService = {
      getSignedUrl: async (key: string): Promise<string> => `https://signed.test/${key}`,
    } as unknown as NonNullable<GptRouteOptions["fileStorageService"]>;
    const {frames, write} = capture();
    const tracker = createViewTracker({
      conversationId: new mongoose.Types.ObjectId(),
      fileStorageService,
      historyId: history._id as mongoose.Types.ObjectId,
      write,
    });

    await tracker.sendTurnEnd({id: 1});

    const [, reply] = frames[0].view.messages;
    expect(reply.content?.[0]).toMatchObject({gcsKey, url: `https://signed.test/${gcsKey}`});
    await FileAttachment.collection.deleteMany({gcsKey});
  });

  it("sends an empty idle view without an id when the history and conversation are gone", async () => {
    const {frames, write} = capture();
    const tracker = createViewTracker({
      conversationId: new mongoose.Types.ObjectId(),
      historyId: new mongoose.Types.ObjectId(),
      write,
    });

    await tracker.sendTurnEnd();

    expect(frames[0].meta).toBeUndefined();
    expect(frames[0].view).toMatchObject({messages: [], queued: 0, status: "idle"});
    expect(frames[0].view.pendingAsk).toBeUndefined();
  });
});
