import {describe, expect, it} from "bun:test";
import mongoose from "mongoose";

import type {HarnessFilePart} from "../types/harness";
import {NO_LOADED_INPUTS, userMessageOf} from "./agentLoop";
import {registerHarnessMessage} from "./models/harnessMessage";
import {markUnansweredToolCallsAborted} from "./turnAbort";

const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgo=";

const contentOf = (parts: HarnessFilePart[]): Array<Record<string, unknown>> =>
  userMessageOf([{text: "look", type: "text"}, ...parts], NO_LOADED_INPUTS).content as Array<
    Record<string, unknown>
  >;

describe("userMessageOf", () => {
  it("sends an image attachment as an image part with its type", () => {
    const [, image] = contentOf([{mediaType: "image/png", type: "file", url: PNG_DATA_URL}]);
    expect(image).toEqual({image: PNG_DATA_URL, mediaType: "image/png", type: "image"});
  });

  it("never sends a wildcard image type, taking the type from a data URL instead", () => {
    const [, image] = contentOf([{mediaType: "image/*", type: "file", url: PNG_DATA_URL}]);
    expect(image).toEqual({image: PNG_DATA_URL, mediaType: "image/png", type: "image"});
  });

  it("leaves the type of an untyped image URL to the SDK", () => {
    const [, image] = contentOf([
      {mediaType: "image/*", type: "file", url: "https://images.test/a.png"},
    ]);
    expect(image).toEqual({image: new URL("https://images.test/a.png"), type: "image"});
  });

  it("sends other files as file parts, with octet-stream when the type is unknown", () => {
    const [, pdf, unknown] = contentOf([
      {filename: "a.pdf", mediaType: "application/pdf", type: "file", url: "https://f.test/a"},
      {type: "file", url: "https://f.test/b"},
    ]);
    expect(pdf).toMatchObject({filename: "a.pdf", mediaType: "application/pdf", type: "file"});
    expect(unknown).toMatchObject({mediaType: "application/octet-stream", type: "file"});
  });

  it("sends a loaded source in place of the stored one", () => {
    const stored: HarnessFilePart = {
      gcsKey: "k",
      mediaType: "image/png",
      type: "file",
      url: "https://s.test/k",
    };
    const bytes = new Uint8Array([1, 2, 3]);
    const message = userMessageOf([{text: "look", type: "text"}, stored], {
      files: new Map([[stored, bytes]]),
      storedToolResults: new Map(),
      toolResults: new Map(),
    });
    expect((message.content as Array<Record<string, unknown>>)[1]).toEqual({
      image: bytes,
      mediaType: "image/png",
      type: "image",
    });
  });

  it("is plain text when nothing is attached", () => {
    expect(userMessageOf([{text: "hi", type: "text"}], NO_LOADED_INPUTS)).toEqual({
      content: "hi",
      role: "user",
    });
  });
});

describe("markUnansweredToolCallsAborted", () => {
  it("aborts a later step's call that reuses an id an earlier step answered", async () => {
    const MessageModel = registerHarnessMessage();
    const conversationId = new mongoose.Types.ObjectId();
    const turnTaskId = new mongoose.Types.ObjectId();
    const call = {input: {}, toolCallId: "call-1", toolName: "lookup", type: "tool-call"};
    await MessageModel.collection.insertMany([
      {conversationId, parts: [call], role: "assistant", seq: 1, turnTaskId},
      {
        conversationId,
        parts: [{output: {}, toolCallId: "call-1", toolName: "lookup", type: "tool-result"}],
        role: "tool",
        seq: 2,
        turnTaskId,
      },
      {conversationId, parts: [call], role: "assistant", seq: 3, turnTaskId},
    ]);

    await markUnansweredToolCallsAborted({
      conversationId: String(conversationId),
      models: {message: MessageModel} as never,
      turnTaskId: String(turnTaskId),
    });

    const aborted = await MessageModel.find({conversationId, role: "assistant"}).sort({seq: 1});
    expect(aborted.map((message) => Boolean(message.aborted))).toEqual([false, true]);
  });
});
