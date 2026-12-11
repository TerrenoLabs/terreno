import {afterEach, describe, expect, it, spyOn} from "bun:test";
import {isAPIError, logger} from "@terreno/api";
import mongoose from "mongoose";

import {GptHistory} from "../models/gptHistory";
import type {GptHistoryPrompt} from "../types";
import {
  INTERRUPTED_TOOL_RESULT,
  interruptedResultsFor,
  interruptRunningTurn,
  registerRunningTurn,
} from "./turnInterrupts";

const seedStreamingHistory = async (
  userId: mongoose.Types.ObjectId
): Promise<{historyId: string}> => {
  const history = await GptHistory.create({
    prompts: [
      {text: "Plan a trip", type: "user"},
      {status: "streaming", streamId: "s1", text: "Lisbon", type: "assistant"},
    ],
    userId,
  });
  return {historyId: history._id.toString()};
};

describe("interruptRunningTurn", () => {
  afterEach(async () => {
    await GptHistory.collection.deleteMany({});
  });

  it("does nothing for an id that is not an ObjectId", async () => {
    await interruptRunningTurn({historyId: "not-an-id", userId: new mongoose.Types.ObjectId()});
    await interruptRunningTurn({historyId: 42, userId: new mongoose.Types.ObjectId()});
  });

  it("does nothing for a conversation that does not exist", async () => {
    const historyId = new mongoose.Types.ObjectId().toString();

    await interruptRunningTurn({historyId, userId: new mongoose.Types.ObjectId()});

    expect(await GptHistory.findById(historyId)).toBeNull();
  });

  it("refuses to stop another user's reply and leaves it streaming", async () => {
    const {historyId} = await seedStreamingHistory(new mongoose.Types.ObjectId());

    const error = await interruptRunningTurn({
      historyId,
      userId: new mongoose.Types.ObjectId(),
    }).catch((caught: unknown) => caught);

    expect(isAPIError(error) ? error.status : undefined).toBe(403);
    const stored = await GptHistory.findById(historyId);
    expect(stored?.prompts[1]?.status).toBe("streaming");
    expect(stored?.prompts[1]?.interruptRequested).toBeFalsy();
  });

  it("leaves a chat the durable engine owns alone", async () => {
    const userId = new mongoose.Types.ObjectId();
    const {historyId} = await seedStreamingHistory(userId);
    await GptHistory.collection.updateOne(
      {_id: new mongoose.Types.ObjectId(historyId)},
      {$set: {conversationId: new mongoose.Types.ObjectId()}}
    );

    await interruptRunningTurn({historyId, pollIntervalMs: 5, userId, waitMs: 20});

    const stored = await GptHistory.findById(historyId);
    expect(
      stored?.prompts.map((row) => [row.status ?? null, row.interruptRequested ?? null])
    ).toEqual([
      [null, null],
      ["streaming", null],
    ]);
  });

  it("cancels a call of the stopped reply that reuses an id an earlier turn answered", async () => {
    const userId = new mongoose.Types.ObjectId();
    const call: GptHistoryPrompt = {
      args: {},
      text: "Tool call: lookup",
      toolCallId: "c1",
      toolName: "lookup",
      type: "tool-call",
    };
    const prompts: GptHistoryPrompt[] = [
      {text: "first", type: "user" as const},
      call,
      {
        result: "found",
        text: "Tool result: lookup",
        toolCallId: "c1",
        toolName: "lookup",
        type: "tool-result",
      },
      {text: "second", type: "user" as const},
      {status: "streaming" as const, streamId: "s1", text: "", type: "assistant" as const},
      call,
    ];
    const history = await GptHistory.create({prompts, userId});

    await interruptRunningTurn({
      historyId: String(history._id),
      pollIntervalMs: 5,
      userId,
      waitMs: 20,
    });

    const stored = await GptHistory.findById(history._id).lean();
    expect(stored?.prompts.at(-1)).toMatchObject({
      result: INTERRUPTED_TOOL_RESULT,
      toolCallId: "c1",
    });
    expect(stored?.prompts).toHaveLength(7);
  });

  it("gives an interrupted result only to the calls a turn's own results did not answer, by order", () => {
    const call: GptHistoryPrompt = {
      text: "",
      toolCallId: "c1",
      toolName: "lookup",
      type: "tool-call",
    };
    const rows: GptHistoryPrompt[] = [
      call,
      {result: "found", text: "", toolCallId: "c1", toolName: "lookup", type: "tool-result"},
      call,
    ];

    expect(interruptedResultsFor(rows)).toEqual([
      {
        result: INTERRUPTED_TOOL_RESULT,
        text: "Tool result: lookup",
        toolCallId: "c1",
        toolName: "lookup",
        type: "tool-result",
      },
    ]);
  });

  it("aborts a turn running here and returns once that turn has finished", async () => {
    const userId = new mongoose.Types.ObjectId();
    const {historyId} = await seedStreamingHistory(userId);
    const controller = new AbortController();
    const unregister = registerRunningTurn({controller, historyId, streamId: "s1"});
    // The stand-in turn saves its reply as interrupted and unregisters once it sees the abort.
    controller.signal.addEventListener("abort", () => {
      void GptHistory.updateOne(
        {_id: historyId, "prompts.streamId": "s1"},
        {$set: {"prompts.$.status": "interrupted"}}
      ).then(unregister);
    });

    await interruptRunningTurn({historyId, pollIntervalMs: 10, userId, waitMs: 2000});

    expect(controller.signal.aborted).toBe(true);
    const stored = await GptHistory.findById(historyId);
    expect(stored?.prompts[1]).toMatchObject({
      interruptRequested: true,
      status: "interrupted",
      text: "Lisbon",
    });
  });

  it("aborts every turn running here for the conversation, and unregisters each on its own", async () => {
    const userId = new mongoose.Types.ObjectId();
    const {historyId} = await seedStreamingHistory(userId);
    const streaming = new AbortController();
    const inSetup = new AbortController();
    const unregisterStreaming = registerRunningTurn({
      controller: streaming,
      historyId,
      streamId: "s1",
    });
    const unregisterInSetup = registerRunningTurn({controller: inSetup, historyId, streamId: "s2"});
    streaming.signal.addEventListener("abort", () => {
      void GptHistory.updateOne(
        {_id: historyId, "prompts.streamId": "s1"},
        {$set: {"prompts.$.status": "interrupted"}}
      ).then(unregisterStreaming);
    });
    inSetup.signal.addEventListener("abort", unregisterInSetup);

    await interruptRunningTurn({historyId, pollIntervalMs: 10, userId, waitMs: 2000});

    expect(streaming.signal.aborted).toBe(true);
    expect(inSetup.signal.aborted).toBe(true);
    // Both turns unregistered, so a later interrupt finds nothing running here.
    const later = new AbortController();
    const unregisterLater = registerRunningTurn({controller: later, historyId, streamId: "s3"});
    unregisterLater();
    await interruptRunningTurn({historyId, pollIntervalMs: 10, userId, waitMs: 100});
    expect(later.signal.aborted).toBe(false);
  });

  it("does nothing when no reply is streaming", async () => {
    const userId = new mongoose.Types.ObjectId();
    const history = await GptHistory.create({
      prompts: [
        {text: "Hi", type: "user"},
        {status: "complete", text: "Hello", type: "assistant"},
      ],
      userId,
    });

    await interruptRunningTurn({historyId: history._id.toString(), userId});

    const stored = await GptHistory.findById(history._id);
    expect(stored?.prompts[1]).toMatchObject({status: "complete", text: "Hello"});
    expect(stored?.prompts[1]?.interruptRequested).toBeFalsy();
  });

  it("logs a client-chosen stream id that is id-shaped text only as a hash", async () => {
    const phi = "jane-doe_dob-1990-01-02_mdd";
    const userId = new mongoose.Types.ObjectId();
    const history = await GptHistory.create({
      prompts: [
        {text: "Hi", type: "user"},
        {status: "streaming", streamId: phi, text: "Hel", type: "assistant"},
      ],
      userId,
    });
    const logged: unknown[] = [];
    const spies = (["debug", "info", "warn", "error"] as const).map((level) =>
      spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
        logged.push(args);
      }) as never)
    );
    try {
      await interruptRunningTurn({
        historyId: history._id.toString(),
        pollIntervalMs: 1,
        userId,
        waitMs: 0,
      });
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }

    const text = JSON.stringify(logged);
    expect(text).toContain("did not stop in time");
    expect(text).not.toContain(phi);
  });
});
