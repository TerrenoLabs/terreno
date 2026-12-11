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
