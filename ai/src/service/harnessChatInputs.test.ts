import {beforeEach, describe, expect, it, spyOn} from "bun:test";
import mongoose from "mongoose";

import {dropTurnAttachments} from "../harness/commit";
import {registerHarnessAttachmentPiece} from "../harness/models/harnessAttachmentPiece";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {registerHarnessMessage} from "../harness/models/harnessMessage";
import {FileAttachment} from "../models/fileAttachment";
import type {GptRouteOptions} from "../types";
import type {
  HarnessConversationDocument,
  HarnessFilePart,
  HarnessToolResultPart,
} from "../types/harness";
import {GPT_CHAT_AGENT_NAME} from "../types/harness";
import type {ResolvedAskFile} from "./askFiles";
import {IMAGE_OUTPUT_PROVIDER_OPTIONS} from "./generateImageTool";
import {createChatModelInputLoader, storeAnswerFiles} from "./harnessChatInputs";

/** The conversation the files and frames under test belong to. */
const TEST_CONVERSATION_ID = new mongoose.Types.ObjectId();

type FileStorage = NonNullable<GptRouteOptions["fileStorageService"]>;

const BYTES = new Uint8Array([137, 80, 78, 71]);
const PNG: ResolvedAskFile = {bytes: BYTES, filename: "chart.png", mimeType: "image/png"};
const signal = new AbortController().signal;

const conversationOf = (userId: mongoose.Types.ObjectId): HarnessConversationDocument =>
  ({_id: TEST_CONVERSATION_ID, userId}) as unknown as HarnessConversationDocument;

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
        canUpload: true,
        conversationId: TEST_CONVERSATION_ID,
        fileStorageService: undefined,
        files: [file],
        userId: ownerId,
      });

      expect(result).toEqual({attachments: [], files: [file]});
    });

    it("refuses with fixed text and an errorRef when storage fails, never the storage's text", async () => {
      const storage = {
        download: async (): Promise<Buffer> => Buffer.from(BYTES),
        upload: async (): Promise<never> => {
          throw new Error("Access denied for gs://phi-bucket/uploads/Jane-Doe-chart.pdf");
        },
      } as unknown as FileStorage;

      const failure = await storeAnswerFiles({
        canUpload: true,
        conversationId: TEST_CONVERSATION_ID,
        fileStorageService: storage,
        files: [PNG],
        userId: ownerId,
      }).catch((error: unknown) => error);

      expect(
        JSON.stringify({...(failure as object), message: (failure as Error).message})
      ).not.toContain("phi-bucket");
      expect((failure as {detail?: string}).detail).toBe("upload-failed");
      expect(typeof (failure as {meta?: {errorRef?: string}}).meta?.errorRef).toBe("string");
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
        canUpload: true,
        conversationId: TEST_CONVERSATION_ID,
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
        canUpload: true,
        conversationId: TEST_CONVERSATION_ID,
        fileStorageService: storage,
        files: [PNG],
        userId: ownerId,
      });

      expect(result.files).toEqual([PNG]);
      expect(result.attachments).toEqual([
        {
          filename: "chart.png",
          mediaType: "image/png",
          type: "file",
          url: expect.stringMatching(/^terreno-harness-pieces:/),
        },
      ]);
    });

    it("never loads pieces another conversation kept, even when the answer names them", async () => {
      const files: ResolvedAskFile[] = [
        {bytes: new Uint8Array([1, 2, 3]), filename: "scan.png", mimeType: "image/png"},
      ];
      const result = await storeAnswerFiles({
        canUpload: true,
        conversationId: new mongoose.Types.ObjectId(),
        fileStorageService: undefined,
        files,
        userId: ownerId,
      });
      const message = await registerHarnessMessage().create({
        conversationId: TEST_CONVERSATION_ID,
        parts: [filesAnswer([{filename: "scan.png", mimeType: "image/png"}], result.attachments)],
        role: "tool",
        seq: 2,
        turnTaskId: new mongoose.Types.ObjectId(),
      });

      const output = await createChatModelInputLoader({} as GptRouteOptions).loadToolResult?.({
        ...context(ownerId),
        part: message.parts[0] as HarnessToolResultPart,
      });

      const value = (output as {value: Array<{type: string}>}).value;
      expect(value.filter((part) => part.type !== "text")).toHaveLength(0);
    });

    it("keeps files without storage that fit their own limit but not one document together, and loads them back", async () => {
      // Two 7 MiB files: each is valid, but their base64 data URLs together pass 16 MiB.
      const large = (fill: number): ResolvedAskFile => ({
        bytes: new Uint8Array(7 * 1024 * 1024).fill(fill),
        filename: `scan-${fill}.png`,
        mimeType: "image/png",
      });
      const files = [large(1), large(2)];
      await registerHarnessAttachmentPiece().deleteMany({});

      const result = await storeAnswerFiles({
        canUpload: true,
        conversationId: TEST_CONVERSATION_ID,
        fileStorageService: undefined,
        files,
        userId: ownerId,
      });
      const turnTaskId = new mongoose.Types.ObjectId();
      const message = await registerHarnessMessage().create({
        conversationId: TEST_CONVERSATION_ID,
        parts: [
          filesAnswer(
            files.map(({filename, mimeType}) => ({filename, mimeType})),
            result.attachments
          ),
        ],
        role: "tool",
        seq: 1,
        turnTaskId,
      });
      const loader = createChatModelInputLoader({} as GptRouteOptions);
      const output = await loader.loadToolResult?.({
        ...context(ownerId),
        part: message.parts[0] as HarnessToolResultPart,
      });

      const value = (output as {value: Array<{data?: string; type: string}>}).value;
      const loaded = value.filter((part) => part.type !== "text");
      expect(loaded).toHaveLength(2);
      expect(JSON.stringify(value)).not.toContain("Uploads not loaded here");

      // The answering turn's end deletes the pieces with the references to them.
      await dropTurnAttachments({models: {message: registerHarnessMessage()}, turnTaskId});
      expect(await registerHarnessAttachmentPiece().countDocuments({})).toBe(0);
    });

    describe("for a chat a delete has closed (D86)", () => {
      /** A conversation in `state`, as a history delete leaves it. */
      const conversationIn = async (
        state: {closed?: boolean; deleted?: boolean} = {}
      ): Promise<mongoose.Types.ObjectId> => {
        const _id = new mongoose.Types.ObjectId();
        await registerHarnessConversation().collection.insertOne({
          _id,
          agent: {name: "test.agent", version: 1},
          ...state,
        });
        return _id;
      };

      it("refuses the answer's files and keeps no bytes for a chat that is closed or deleted", async () => {
        for (const state of [{closed: true}, {closed: true, deleted: true}]) {
          const conversationId = await conversationIn(state);
          const uploads: string[] = [];
          const storage = {
            download: async (): Promise<Buffer> => Buffer.from(BYTES),
            upload: async ({filename}: {filename: string}): Promise<never> => {
              uploads.push(filename);
              throw new Error("A closed chat's file must not be uploaded");
            },
          } as unknown as FileStorage;

          for (const fileStorageService of [undefined, storage]) {
            const failure = await storeAnswerFiles({
              canUpload: true,
              conversationId,
              fileStorageService,
              files: [PNG],
              userId: ownerId,
            }).catch((error: unknown) => error);

            expect((failure as {status?: number}).status).toBe(404);
            expect((failure as Error).message).toBe("Conversation not found");
          }
          expect(uploads).toEqual([]);
          expect(await registerHarnessAttachmentPiece().countDocuments({conversationId})).toBe(0);
        }
      });

      it("drops the pieces it kept and refuses when a delete closes the chat while they are written", async () => {
        const conversationId = await conversationIn();
        const pieces = registerHarnessAttachmentPiece();
        const create = pieces.create.bind(pieces);
        // The delete closes the chat and drops its pieces just before this answer's piece lands.
        const racing = spyOn(pieces, "create").mockImplementation((async (doc: never) => {
          await registerHarnessConversation().updateOne(
            {_id: conversationId},
            {$set: {closed: true}}
          );
          await pieces.deleteMany({conversationId});
          return create(doc);
        }) as never);
        try {
          const failure = await storeAnswerFiles({
            canUpload: true,
            conversationId,
            fileStorageService: undefined,
            files: [PNG],
            userId: ownerId,
          }).catch((error: unknown) => error);

          expect((failure as {status?: number}).status).toBe(404);
          expect(await pieces.countDocuments({conversationId})).toBe(0);
        } finally {
          racing.mockRestore();
        }
      });

      it("keeps the answer's files for a chat that is open", async () => {
        const conversationId = await conversationIn();

        const result = await storeAnswerFiles({
          canUpload: true,
          conversationId,
          fileStorageService: undefined,
          files: [PNG],
          userId: ownerId,
        });

        expect(result.attachments).toHaveLength(1);
        expect(
          await registerHarnessAttachmentPiece().countDocuments({conversationId})
        ).toBeGreaterThan(0);
      });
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

    it("loads nothing for an upload the conversation's owner did not make", async () => {
      await recordUpload({gcsKey: "uploads/theirs.png", userId: new mongoose.Types.ObjectId()});
      let downloads = 0;
      const loader = createChatModelInputLoader({
        fileStorageService: downloadOnly(async () => {
          downloads += 1;
          return Buffer.from(BYTES);
        }),
      } as GptRouteOptions);

      const loaded = await loader.loadFile?.({
        ...context(ownerId),
        part: {gcsKey: "uploads/theirs.png", type: "file"},
      });

      expect(loaded).toBeUndefined();
      expect(downloads).toBe(0);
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

  describe("providerOptions", () => {
    it("asks for image output only when the chat agent runs on an image-output model", () => {
      const loader = createChatModelInputLoader({} as GptRouteOptions);
      const chat = {agent: {name: GPT_CHAT_AGENT_NAME}} as unknown as HarnessConversationDocument;
      const other = {agent: {name: "billing"}} as unknown as HarnessConversationDocument;

      expect(loader.providerOptions?.({conversation: chat, modelId: "gemini-3-pro-image"})).toEqual(
        IMAGE_OUTPUT_PROVIDER_OPTIONS
      );
      expect(loader.providerOptions?.({conversation: chat, modelId: "gemini-3.8-flash"})).toBe(
        undefined
      );
      expect(
        loader.providerOptions?.({conversation: other, modelId: "gemini-3-pro-image"})
      ).toBeUndefined();
    });
  });

  describe("storedToolResult", () => {
    const resultPart = (output: unknown): HarnessToolResultPart => ({
      isError: false,
      output,
      toolCallId: "call_1",
      toolName: "generate_image",
      type: "tool-result",
    });

    it("sends a result that carries a stored image or file without it, and leaves others alone", () => {
      const loader = createChatModelInputLoader({} as GptRouteOptions);
      const conversation = conversationOf(ownerId);
      const image = {mimeType: "image/png", url: "data:image/png;base64,aGVsbG8="};
      const file = {filename: "report.pdf", mimeType: "application/pdf", url: "https://x/r.pdf"};

      expect(
        loader.storedToolResult?.({
          conversation,
          part: resultPart({images: [{id: "img_1"}], storedImage: image}),
        })
      ).toEqual({type: "json", value: {images: [{id: "img_1"}]}});
      expect(
        loader.storedToolResult?.({conversation, part: resultPart({ok: true, storedFile: file})})
      ).toEqual({type: "json", value: {ok: true}});
      expect(loader.storedToolResult?.({conversation, part: resultPart({ok: true})})).toBe(
        undefined
      );
    });
  });

  describe("storeOutputFiles", () => {
    const PNG_BASE64 = Buffer.from(BYTES).toString("base64");
    const generated = [
      {base64: PNG_BASE64, mediaType: "image/png"},
      // The same image twice is kept once.
      {base64: PNG_BASE64, mediaType: "image/png"},
    ];
    const chatOf = (userId?: mongoose.Types.ObjectId): HarnessConversationDocument =>
      ({agent: {name: GPT_CHAT_AGENT_NAME}, userId}) as unknown as HarnessConversationDocument;

    it("keeps nothing for another agent's conversation", async () => {
      const loader = createChatModelInputLoader({} as GptRouteOptions);
      const conversation = {agent: {name: "billing"}} as unknown as HarnessConversationDocument;

      expect(
        await loader.storeOutputFiles?.({
          conversation,
          files: generated as never,
          signal,
          turnTaskId: new mongoose.Types.ObjectId(),
        })
      ).toBeUndefined();
    });

    it("keeps a chat's image as a data URL when nothing can store it, once per image", async () => {
      const loader = createChatModelInputLoader({} as GptRouteOptions);

      for (const conversation of [chatOf(ownerId), chatOf()]) {
        expect(
          await loader.storeOutputFiles?.({
            conversation,
            files: generated as never,
            signal,
            turnTaskId: new mongoose.Types.ObjectId(),
          })
        ).toEqual([
          {mediaType: "image/png", type: "file", url: `data:image/png;base64,${PNG_BASE64}`},
        ]);
      }
    });

    it("uploads the owner's image under generated/ and keeps its key", async () => {
      const uploads: string[] = [];
      const loader = createChatModelInputLoader({
        fileStorageService: {
          getSignedUrl: async (gcsKey: string) => `https://signed.example/${gcsKey}`,
          upload: async ({
            keyPrefix,
            userId,
          }: {
            keyPrefix?: string;
            userId: mongoose.Types.ObjectId;
          }) => {
            const gcsKey = `${keyPrefix}/${String(userId)}/image.png`;
            uploads.push(gcsKey);
            return {
              filename: "image.png",
              gcsKey,
              id: "file_1",
              mimeType: "image/png",
              url: `https://storage.example/${gcsKey}`,
            };
          },
        } as unknown as FileStorage,
      } as GptRouteOptions);

      const stored = await loader.storeOutputFiles?.({
        conversation: chatOf(ownerId),
        files: generated as never,
        signal,
        turnTaskId: new mongoose.Types.ObjectId(),
      });

      const gcsKey = `generated/${String(ownerId)}/image.png`;
      expect(uploads).toEqual([gcsKey]);
      expect(stored).toEqual([
        {gcsKey, mediaType: "image/png", type: "file", url: `https://storage.example/${gcsKey}`},
      ]);
    });
  });
});
