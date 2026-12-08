import {beforeEach, describe, expect, it} from "bun:test";
import mongoose from "mongoose";

import {FileAttachment} from "../models/fileAttachment";
import type {GptRouteOptions} from "../types";
import type {
  HarnessConversationDocument,
  HarnessFilePart,
  HarnessToolResultPart,
} from "../types/harness";
import type {ResolvedAskFile} from "./askFiles";
import {createChatModelInputLoader, storeAnswerFiles} from "./harnessChatInputs";

type FileStorage = NonNullable<GptRouteOptions["fileStorageService"]>;

const BYTES = new Uint8Array([137, 80, 78, 71]);
const PNG: ResolvedAskFile = {bytes: BYTES, filename: "chart.png", mimeType: "image/png"};
const signal = new AbortController().signal;

const conversationOf = (userId: mongoose.Types.ObjectId): HarnessConversationDocument =>
  ({userId}) as unknown as HarnessConversationDocument;

const context = (
  userId: mongoose.Types.ObjectId
): {
  conversation: HarnessConversationDocument;
  signal: AbortSignal;
  turnTaskId: mongoose.Types.ObjectId;
} => ({conversation: conversationOf(userId), signal, turnTaskId: new mongoose.Types.ObjectId()});

const recordUpload = async ({
  gcsKey,
  userId,
}: {
  gcsKey: string;
  userId: mongoose.Types.ObjectId;
}): Promise<string> => {
  const attachment = await FileAttachment.create({
    filename: "chart.png",
    gcsKey,
    mimeType: "image/png",
    size: BYTES.length,
    url: `https://storage.example.com/${gcsKey}`,
    userId,
  });
  return String(attachment._id);
};

/** Storage that can only download, the way a host without signed URLs is set up. */
const downloadOnly = (download: (gcsKey: string) => Promise<Buffer>): FileStorage =>
  ({download}) as unknown as FileStorage;

const filesAnswer = (
  files: Array<{fileId?: string; filename: string; mimeType: string}>,
  attachments?: HarnessFilePart[]
): HarnessToolResultPart => ({
  ...(attachments ? {attachments} : {}),
  isError: false,
  output: {action: "accept", content: {files}},
  toolCallId: "call_files",
  toolName: "ask_files",
  type: "tool-result",
});

describe("harness chat model inputs", () => {
  let ownerId: mongoose.Types.ObjectId;

  beforeEach(async () => {
    ownerId = new mongoose.Types.ObjectId();
    await FileAttachment.collection.deleteMany({});
  });

  describe("storeAnswerFiles", () => {
    it("keeps a file that already names an upload as it is", async () => {
      const file = {...PNG, fileId: new mongoose.Types.ObjectId().toString()};

      const result = await storeAnswerFiles({
        fileStorageService: undefined,
        files: [file],
        userId: ownerId,
      });

      expect(result).toEqual({attachments: [], files: [file]});
    });

    it("reads the upload's id from its record when the storage returns none", async () => {
      const storage = {
        download: async (): Promise<Buffer> => Buffer.from(BYTES),
        upload: async (): Promise<{gcsKey: string; url: string}> => {
          await recordUpload({gcsKey: "uploads/answer.png", userId: ownerId});
          return {gcsKey: "uploads/answer.png", url: "https://storage.example.com/answer.png"};
        },
      } as unknown as FileStorage;

      const result = await storeAnswerFiles({
        fileStorageService: storage,
        files: [PNG],
        userId: ownerId,
      });

      const recorded = await FileAttachment.findExactlyOne({gcsKey: "uploads/answer.png"});
      expect(result.attachments).toEqual([]);
      expect(result.files).toEqual([{...PNG, fileId: String(recorded._id)}]);
    });

    it("keeps the bytes beside the result when the upload leaves no record", async () => {
      const storage = {
        download: async (): Promise<Buffer> => Buffer.from(BYTES),
        upload: async (): Promise<{gcsKey: string; url: string}> => ({
          gcsKey: "uploads/lost.png",
          url: "https://storage.example.com/lost.png",
        }),
      } as unknown as FileStorage;

      const result = await storeAnswerFiles({
        fileStorageService: storage,
        files: [PNG],
        userId: ownerId,
      });

      expect(result.files).toEqual([PNG]);
      expect(result.attachments).toEqual([
        {
          data: `data:image/png;base64,${Buffer.from(BYTES).toString("base64")}`,
          filename: "chart.png",
          mediaType: "image/png",
          type: "file",
        },
      ]);
    });
  });

  describe("loadFile", () => {
    it("loads nothing for a part without a storage key or without storage", async () => {
      const withStorage = createChatModelInputLoader({
        fileStorageService: downloadOnly(async () => Buffer.from(BYTES)),
      } as GptRouteOptions);
      const withoutStorage = createChatModelInputLoader({} as GptRouteOptions);
      const part: HarnessFilePart = {gcsKey: "uploads/a.png", type: "file"};

      expect(
        await withStorage.loadFile?.({...context(ownerId), part: {type: "file"}})
      ).toBeUndefined();
      expect(await withoutStorage.loadFile?.({...context(ownerId), part})).toBeUndefined();
    });

    it("downloads the owner's upload when the storage cannot sign URLs", async () => {
      await recordUpload({gcsKey: "uploads/a.png", userId: ownerId});
      const loader = createChatModelInputLoader({
        fileStorageService: downloadOnly(async () => Buffer.from(BYTES)),
      } as GptRouteOptions);

      const loaded = await loader.loadFile?.({
        ...context(ownerId),
        part: {gcsKey: "uploads/a.png", type: "file"},
      });

      expect(loaded).toEqual(BYTES);
    });

    it("loads nothing when the storage fails", async () => {
      await recordUpload({gcsKey: "uploads/a.png", userId: ownerId});
      const loader = createChatModelInputLoader({
        fileStorageService: downloadOnly(async () => {
          throw new Error("storage down");
        }),
      } as GptRouteOptions);

      const loaded = await loader.loadFile?.({
        ...context(ownerId),
        part: {gcsKey: "uploads/a.png", type: "file"},
      });

      expect(loaded).toBeUndefined();
    });
  });

  describe("loadToolResult", () => {
    it("leaves every result but an accepted files answer to the transcript", async () => {
      const loader = createChatModelInputLoader({} as GptRouteOptions);
      const declined: HarnessToolResultPart = {
        ...filesAnswer([]),
        output: {action: "decline"},
      };

      expect(await loader.loadToolResult?.({...context(ownerId), part: declined})).toBeUndefined();
      expect(
        await loader.loadToolResult?.({
          ...context(ownerId),
          part: {...filesAnswer([]), toolName: "lookupPlans"},
        })
      ).toBeUndefined();
    });

    it("loads kept bytes and an owned upload, and names an upload it cannot load", async () => {
      const fileId = await recordUpload({gcsKey: "uploads/a.png", userId: ownerId});
      const missingId = new mongoose.Types.ObjectId().toString();
      const loader = createChatModelInputLoader({
        fileStorageService: downloadOnly(async () => Buffer.from(BYTES)),
      } as GptRouteOptions);
      const kept: HarnessFilePart = {
        data: `data:image/png;base64,${Buffer.from(BYTES).toString("base64")}`,
        mediaType: "image/png",
        type: "file",
      };
      const missing = {fileId: missingId, filename: "gone.png", mimeType: "image/png"};

      const output = await loader.loadToolResult?.({
        ...context(ownerId),
        part: filesAnswer(
          [
            {filename: "kept.png", mimeType: "image/png"},
            {fileId, filename: "chart.png", mimeType: "image/png"},
            missing,
          ],
          [kept]
        ),
      });

      expect(output?.type).toBe("content");
      const value = (output as {value: Array<{text?: string; type: string}>}).value;
      expect(value.filter((part) => part.type !== "text")).toHaveLength(2);
      expect(value.at(-1)).toEqual({
        text: `Uploads not loaded here: ${JSON.stringify([missing])}`,
        type: "text",
      });
    });
  });
});
