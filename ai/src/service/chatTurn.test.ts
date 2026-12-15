import {afterEach, describe, expect, it} from "bun:test";
import {isAPIError} from "@terreno/api";
import mongoose from "mongoose";
import {GptHistory} from "../models/gptHistory";

import {appendTurnRows, replyImagesOf, toolSpansFromRows} from "./chatTurn";

const png = (base64: string): {base64: string; mediaType: string} => ({
  base64,
  mediaType: "image/png",
});
const thought = {google: {thought: true}};

describe("replyImagesOf", () => {
  it("keeps each final image once and leaves drafts and non-images out", () => {
    expect(
      replyImagesOf([
        {file: png("ZHJhZnQ="), providerMetadata: thought},
        {file: png("ZmluYWw=")},
        {file: png("ZmluYWw=")},
        {file: {base64: "dGV4dA==", mediaType: "text/plain"}},
      ])
    ).toEqual([png("ZmluYWw=")]);
  });

  it("keeps the last draft when the reply has no final image", () => {
    expect(
      replyImagesOf([
        {file: png("b25l"), providerMetadata: thought},
        {file: png("dHdv"), providerMetadata: {vertex: {thought: true}}},
      ])
    ).toEqual([png("dHdv")]);
  });

  it("keeps nothing when the model returned no image", () => {
    expect(replyImagesOf([])).toEqual([]);
  });
});

describe("appendTurnRows", () => {
  afterEach(async () => {
    await GptHistory.collection.deleteMany({});
  });

  it("refuses with 409 a legacy turn's rows once the chat moved to the durable engine", async () => {
    const loaded = await GptHistory.create({
      prompts: [{text: "Hi", type: "user"}],
      userId: new mongoose.Types.ObjectId(),
    });
    // The migration lands after the legacy turn loaded the history.
    await GptHistory.collection.updateOne(
      {_id: loaded._id},
      {$set: {conversationId: new mongoose.Types.ObjectId()}}
    );

    const error = await appendTurnRows({
      history: loaded,
      isNewHistory: false,
      projectId: undefined,
      rows: [{text: "Again", type: "user"}],
    }).catch((caught: unknown) => caught);

    expect(isAPIError(error) ? [error.status, error.title] : error).toEqual([
      409,
      "history-on-durable-engine",
    ]);
    expect((await GptHistory.findById(loaded._id).lean())?.prompts).toHaveLength(1);
  });
});

describe("appendTurnRows for a retried send (D86)", () => {
  afterEach(async () => {
    await GptHistory.collection.deleteMany({});
  });

  const rowsOf = (streamId: string) => [
    {text: "Hi", type: "user" as const},
    {status: "streaming" as const, streamId, text: "", type: "assistant" as const},
  ];

  it("refuses with 409 a first save once another request saved a row with the send's request id", async () => {
    const userId = new mongoose.Types.ObjectId();
    const loaded = await GptHistory.create({prompts: [], userId});
    // The request that took the send's claim over saved its rows after this one loaded the chat.
    await GptHistory.updateOne({_id: loaded._id}, {$push: {prompts: {$each: rowsOf("send-1")}}});

    for (const isNewHistory of [false, true]) {
      // A send on a client-minted id holds the history it would insert, unsaved.
      const history = isNewHistory
        ? new GptHistory({_id: loaded._id, prompts: [], userId})
        : loaded;
      const error = await appendTurnRows({
        history,
        isNewHistory,
        projectId: undefined,
        rows: rowsOf("send-1"),
        unlessStreamId: "send-1",
      }).catch((caught: unknown) => caught);

      expect(isAPIError(error) ? [error.status, error.title] : error).toEqual([
        409,
        "send-superseded",
      ]);
    }
    expect((await GptHistory.findById(loaded._id).lean())?.prompts).toHaveLength(2);
  });

  it("appends a first save while no row carries the send's request id", async () => {
    const loaded = await GptHistory.create({prompts: [], userId: new mongoose.Types.ObjectId()});

    const saved = await appendTurnRows({
      history: loaded,
      isNewHistory: false,
      projectId: undefined,
      rows: rowsOf("send-2"),
      unlessStreamId: "send-2",
    });

    expect(saved.history.prompts).toHaveLength(2);
  });
});

describe("toolSpansFromRows", () => {
  it("gives each call its own result when a later step reused the id", () => {
    const spans = toolSpansFromRows({
      rows: [
        {args: {q: 1}, text: "", toolCallId: "c1", toolName: "lookup", type: "tool-call"},
        {result: "first", text: "", toolCallId: "c1", toolName: "lookup", type: "tool-result"},
        {args: {q: 2}, text: "", toolCallId: "c1", toolName: "lookup", type: "tool-call"},
        {result: "second", text: "", toolCallId: "c1", toolName: "lookup", type: "tool-result"},
      ],
      startTime: 0,
    });

    expect(spans.map((span) => [span.input, span.output])).toEqual([
      [{q: 1}, "first"],
      [{q: 2}, "second"],
    ]);
    expect(new Set(spans.map((span) => span.id)).size).toBe(2);
  });
});
