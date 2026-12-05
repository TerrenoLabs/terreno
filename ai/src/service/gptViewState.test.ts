import {describe, expect, it} from "bun:test";

import type {GptHistoryPrompt} from "../types";
import {
  createGptChatView,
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
