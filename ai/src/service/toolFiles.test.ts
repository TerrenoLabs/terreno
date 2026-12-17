import {beforeEach, describe, expect, it, spyOn} from "bun:test";
import mongoose from "mongoose";

import {registerHarnessAttachmentPiece} from "../harness/models/harnessAttachmentPiece";
import {registerHarnessConversation} from "../harness/models/harnessConversation";
import {FileAttachment} from "../models/fileAttachment";
import type {GptRouteOptions} from "../types";
import {framesOfEvent, signFrames} from "./harnessTurnFrames";
import {storedFileOf, storeToolFileData, withoutStoredFile} from "./toolFiles";

/** The conversation the files and frames under test belong to. */
const TEST_CONVERSATION_ID = new mongoose.Types.ObjectId();

const CSV = "name,count\nwidgets,7\n";
const CSV_DATA_URL = `data:text/csv;base64,${Buffer.from(CSV).toString("base64")}`;

const fakeStorage = (): {
  service: NonNullable<GptRouteOptions["fileStorageService"]>;
  uploads: {bytes: string; filename: string; keyPrefix?: string; mimeType: string}[];
} => {
  const uploads: {bytes: string; filename: string; keyPrefix?: string; mimeType: string}[] = [];
  const service = {
    getSignedUrl: async (gcsKey: string): Promise<string> => `https://signed.test/${gcsKey}`,
    upload: async (input: {
      buffer: Buffer;
      filename: string;
      keyPrefix?: string;
      mimeType: string;
    }): Promise<{gcsKey: string; id: string; url: string}> => {
      uploads.push({
        bytes: input.buffer.toString(),
        filename: input.filename,
        keyPrefix: input.keyPrefix,
        mimeType: input.mimeType,
      });
      return {gcsKey: "generated/u/report.csv", id: "file-1", url: "https://storage.test/report"};
    },
  };
  return {
    service: service as unknown as NonNullable<GptRouteOptions["fileStorageService"]>,
    uploads,
  };
};

/** Records `gcsKey` as an upload of `userId`, as `FileStorageService.upload` does. */
const recordUpload = async (gcsKey: string, userId: mongoose.Types.ObjectId): Promise<void> => {
  await FileAttachment.create({
    filename: gcsKey.split("/").at(-1) ?? "file",
    gcsKey,
    mimeType: "application/octet-stream",
    size: 1,
    url: `https://storage.test/${gcsKey}`,
    userId,
  });
};

const toolFinished = (value: unknown) =>
  framesOfEvent({
    event: {
      payload: {
        outcome: {result: {value}, status: "completed"},
        toolCallId: "call_remote",
        toolName: "remoteTool",
      },
      seq: 4,
      type: "tool.finished",
    },
    state: {isHoldingText: false, sentText: ""},
  });

describe("tool files", () => {
  beforeEach(async () => {
    await FileAttachment.deleteMany({});
  });

  it("passes a result without fileData through unchanged", async () => {
    const result = {rows: 2};
    expect(
      await storeToolFileData({
        conversationId: TEST_CONVERSATION_ID,
        fileStorageService: undefined,
        result,
        userId: undefined,
      })
    ).toEqual(result);
    expect(withoutStoredFile(result)).toBe(result);
    expect(storedFileOf(result)).toBeUndefined();
  });

  it("uploads a data URL file when storage can and keeps only its key beside the result", async () => {
    const storage = fakeStorage();
    const stored = await storeToolFileData({
      conversationId: TEST_CONVERSATION_ID,
      fileStorageService: storage.service,
      result: {fileData: CSV_DATA_URL, filename: "report.csv", mimeType: "text/csv", rows: 1},
      userId: new mongoose.Types.ObjectId(),
    });

    expect(storage.uploads).toEqual([
      {bytes: CSV, filename: "report.csv", keyPrefix: "generated", mimeType: "text/csv"},
    ]);
    expect(JSON.stringify(stored)).not.toContain(Buffer.from(CSV).toString("base64"));
    expect(withoutStoredFile(stored)).toEqual({
      filename: "report.csv",
      mimeType: "text/csv",
      rows: 1,
    });
    expect(storedFileOf(stored)).toEqual({
      filename: "report.csv",
      gcsKey: "generated/u/report.csv",
      mimeType: "text/csv",
      url: "https://storage.test/report",
    });
  });

  it("refuses with fixed text and an errorRef when storage fails, never the storage's text", async () => {
    const service = {
      upload: async (): Promise<never> => {
        throw new Error("Access denied for gs://phi-bucket/uploads/Jane-Doe-chart.pdf");
      },
    } as unknown as NonNullable<GptRouteOptions["fileStorageService"]>;

    const failure = await storeToolFileData({
      conversationId: TEST_CONVERSATION_ID,
      fileStorageService: service,
      result: {fileData: CSV_DATA_URL, filename: "report.csv", mimeType: "text/csv"},
      userId: new mongoose.Types.ObjectId(),
    }).catch((error: unknown) => error);

    expect((failure as Error).message).not.toContain("phi-bucket");
    expect((failure as {detail?: string}).detail).toBe("upload-failed");
    expect(typeof (failure as {meta?: {errorRef?: string}}).meta?.errorRef).toBe("string");
  });

  it("keeps a file as returned without storage, with the legacy default name and type", async () => {
    const stored = await storeToolFileData({
      conversationId: TEST_CONVERSATION_ID,
      fileStorageService: undefined,
      result: {fileData: "https://files.test/x"},
      userId: undefined,
    });
    expect(storedFileOf(stored)).toEqual({
      filename: "document",
      mimeType: "application/octet-stream",
      url: "https://files.test/x",
    });
  });

  it("keeps a data URL file's bytes in pieces without storage and streams it as that data URL", async () => {
    const recorded = await storeToolFileData({
      conversationId: TEST_CONVERSATION_ID,
      fileStorageService: undefined,
      result: {fileData: CSV_DATA_URL, filename: "report.csv", mimeType: "text/csv"},
      userId: new mongoose.Types.ObjectId(),
    });

    expect(JSON.stringify(recorded)).not.toContain(Buffer.from(CSV).toString("base64"));
    const [file] = await signFrames({
      conversationId: TEST_CONVERSATION_ID,
      fileStorageService: undefined,
      frames: toolFinished(recorded),
      ownerId: undefined,
    });
    expect(file).toEqual({
      file: {
        filename: "report.csv",
        id: expect.stringMatching(/^kept-[0-9a-f]{24}$/),
        mimeType: "text/csv",
        toolCallId: "call_remote",
        url: CSV_DATA_URL,
      },
    });
  });

  it("keeps no file whose bytes hold the turn's API key, neither uploaded nor in pieces", async () => {
    const apiKey = "sk-tool-file-secret-77";
    const leaky = `data:text/plain;base64,${Buffer.from(`token=${apiKey}`).toString("base64")}`;
    const storage = fakeStorage();
    const conversationId = new mongoose.Types.ObjectId();

    const recorded = await Promise.all(
      [undefined, storage.service].map((fileStorageService) =>
        storeToolFileData({
          apiKey,
          conversationId,
          fileStorageService,
          result: {fileData: leaky, filename: "token.txt"},
          userId: new mongoose.Types.ObjectId(),
        })
      )
    );

    expect(recorded).toEqual([{filename: "token.txt"}, {filename: "token.txt"}]);
    expect(storage.uploads).toEqual([]);
    expect(await registerHarnessAttachmentPiece().countDocuments({conversationId})).toBe(0);
  });

  it("redacts the turn's API key from a file's name and type before it is uploaded or kept in pieces", async () => {
    const apiKey = "sk-tool-file-name-secret-88";
    const storage = fakeStorage();
    const conversationId = new mongoose.Types.ObjectId();
    const result = {
      fileData: CSV_DATA_URL,
      filename: `report-${apiKey}.csv`,
      mimeType: `text/csv; key=${apiKey}`,
    };

    const recorded = await Promise.all(
      [undefined, storage.service].map((fileStorageService) =>
        storeToolFileData({
          apiKey,
          conversationId,
          fileStorageService,
          result,
          userId: new mongoose.Types.ObjectId(),
        })
      )
    );

    expect(storage.uploads).toHaveLength(1);
    expect(JSON.stringify(storage.uploads)).not.toContain(apiKey);
    const pieces = await registerHarnessAttachmentPiece().find({conversationId}).lean();
    expect(pieces.length).toBeGreaterThan(0);
    expect(JSON.stringify(pieces)).not.toContain(apiKey);
    for (const stored of recorded) {
      expect(JSON.stringify(storedFileOf(stored))).not.toContain(apiKey);
    }
  });

  describe("for a chat a delete has closed", () => {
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

    const storeCsv = (
      conversationId: mongoose.Types.ObjectId,
      fileStorageService?: GptRouteOptions["fileStorageService"]
    ): Promise<unknown> =>
      storeToolFileData({
        conversationId,
        fileStorageService,
        result: {fileData: CSV_DATA_URL, filename: "report.csv", mimeType: "text/csv", rows: 1},
        userId: new mongoose.Types.ObjectId(),
      });

    it("keeps no file bytes for a chat that is closed or deleted, and returns the result without the file", async () => {
      for (const state of [{closed: true}, {closed: true, deleted: true}]) {
        const conversationId = await conversationIn(state);
        const storage = fakeStorage();

        const kept = await storeCsv(conversationId);
        const uploaded = await storeCsv(conversationId, storage.service);

        for (const recorded of [kept, uploaded]) {
          expect(recorded).toEqual({filename: "report.csv", mimeType: "text/csv", rows: 1});
        }
        expect(storage.uploads).toEqual([]);
        expect(await registerHarnessAttachmentPiece().countDocuments({conversationId})).toBe(0);
      }
    });

    it("drops the pieces it kept when a delete closes the chat while they are written", async () => {
      const conversationId = await conversationIn();
      const pieces = registerHarnessAttachmentPiece();
      const create = pieces.create.bind(pieces);
      // The delete closes the chat and drops its pieces just before this tool's piece lands.
      const racing = spyOn(pieces, "create").mockImplementation((async (doc: never) => {
        await registerHarnessConversation().updateOne(
          {_id: conversationId},
          {$set: {closed: true}}
        );
        await pieces.deleteMany({conversationId});
        return create(doc);
      }) as never);
      try {
        const recorded = await storeCsv(conversationId);

        expect(storedFileOf(recorded)).toBeUndefined();
        expect(await pieces.countDocuments({conversationId})).toBe(0);
      } finally {
        racing.mockRestore();
      }
    });

    it("keeps the file of a chat that is open", async () => {
      const conversationId = await conversationIn();

      const recorded = await storeCsv(conversationId);

      expect(storedFileOf(recorded)?.filename).toBe("report.csv");
      expect(
        await registerHarnessAttachmentPiece().countDocuments({conversationId})
      ).toBeGreaterThan(0);
    });
  });

  it("keeps the type a data URL file names when the tool names none, kept in pieces or uploaded", async () => {
    const pdfUrl = `data:application/pdf;base64,${Buffer.from("%PDF-1.4").toString("base64")}`;
    const kept = await storeToolFileData({
      conversationId: TEST_CONVERSATION_ID,
      fileStorageService: undefined,
      result: {fileData: pdfUrl, filename: "report.pdf"},
      userId: new mongoose.Types.ObjectId(),
    });
    const [file] = await signFrames({
      conversationId: TEST_CONVERSATION_ID,
      fileStorageService: undefined,
      frames: toolFinished(kept),
      ownerId: undefined,
    });
    expect(file).toMatchObject({file: {mimeType: "application/pdf", url: pdfUrl}});

    const storage = fakeStorage();
    await storeToolFileData({
      conversationId: TEST_CONVERSATION_ID,
      fileStorageService: storage.service,
      result: {fileData: pdfUrl, filename: "report.pdf"},
      userId: new mongoose.Types.ObjectId(),
    });
    expect(storage.uploads[0]?.mimeType).toBe("application/pdf");
  });

  it("sends a kept file whose pieces expired in place, marked expired, under the id its live frame had", async () => {
    const recorded = await storeToolFileData({
      conversationId: TEST_CONVERSATION_ID,
      fileStorageService: undefined,
      result: {fileData: CSV_DATA_URL, filename: "report.csv", mimeType: "text/csv"},
      userId: new mongoose.Types.ObjectId(),
    });
    const frames = toolFinished(recorded);
    const [live] = await signFrames({
      conversationId: TEST_CONVERSATION_ID,
      fileStorageService: undefined,
      frames,
      ownerId: undefined,
    });
    await registerHarnessAttachmentPiece().deleteMany({});

    const replayed = await signFrames({
      conversationId: TEST_CONVERSATION_ID,
      fileStorageService: undefined,
      frames,
      ownerId: undefined,
    });

    expect(replayed).toHaveLength(frames.length);
    expect(replayed[0]).toEqual({
      file: {
        expired: true,
        filename: "report.csv",
        id: (live as {file: {id: string}}).file.id,
        mimeType: "text/csv",
        toolCallId: "call_remote",
        url: "",
      },
    });
    expect(replayed[1]).toEqual(frames[1]);
  });

  it("sends the file before the result, with a signed URL and no storage key", async () => {
    const storage = fakeStorage();
    const ownerId = new mongoose.Types.ObjectId();
    await recordUpload("generated/u/report.csv", ownerId);
    const recorded = await storeToolFileData({
      conversationId: TEST_CONVERSATION_ID,
      fileStorageService: storage.service,
      result: {fileData: CSV_DATA_URL, filename: "report.csv", mimeType: "text/csv"},
      userId: ownerId,
    });
    const frames = framesOfEvent({
      event: {
        payload: {
          outcome: {result: {value: recorded}, status: "completed"},
          toolCallId: "call_export",
          toolName: "exportReport",
        },
        seq: 4,
        type: "tool.finished",
      },
      state: {isHoldingText: false, sentText: ""},
    });

    expect(
      await signFrames({
        conversationId: TEST_CONVERSATION_ID,
        fileStorageService: storage.service,
        frames,
        ownerId,
      })
    ).toEqual([
      {
        file: {
          filename: "report.csv",
          mimeType: "text/csv",
          toolCallId: "call_export",
          url: "https://signed.test/generated/u/report.csv",
        },
      },
      {
        toolResult: {
          result: {filename: "report.csv", mimeType: "text/csv"},
          toolCallId: "call_export",
          toolName: "exportReport",
        },
      },
    ]);
  });

  it("never signs a storage key a tool result names when the chat's owner did not upload it", async () => {
    const storage = fakeStorage();
    const ownerId = new mongoose.Types.ObjectId();
    const otherUser = new mongoose.Types.ObjectId();
    await recordUpload("uploads/other/private.pdf", otherUser);
    await recordUpload("generated/other/photo.png", otherUser);
    // A remote (MCP) or host tool controls its whole result, stored-media fields included.
    const frames = toolFinished({
      storedFile: {
        filename: "private.pdf",
        gcsKey: "uploads/other/private.pdf",
        mimeType: "application/pdf",
        url: "https://storage.test/uploads/other/private.pdf",
      },
      storedImage: {
        gcsKey: "generated/other/photo.png",
        mimeType: "image/png",
        url: "https://storage.test/generated/other/photo.png",
      },
    });

    const signed = await signFrames({
      conversationId: TEST_CONVERSATION_ID,
      fileStorageService: storage.service,
      frames,
      ownerId,
    });

    expect(JSON.stringify(signed)).not.toContain("https://signed.test/");
    expect(signed.slice(0, 2)).toEqual([
      {
        image: {
          mimeType: "image/png",
          toolCallId: "call_remote",
          url: "https://storage.test/generated/other/photo.png",
        },
      },
      {
        file: {
          filename: "private.pdf",
          mimeType: "application/pdf",
          toolCallId: "call_remote",
          url: "https://storage.test/uploads/other/private.pdf",
        },
      },
    ]);
  });

  it("signs nothing for a chat without an owner", async () => {
    const storage = fakeStorage();
    await recordUpload("generated/u/report.csv", new mongoose.Types.ObjectId());
    const frames = toolFinished({
      storedFile: {
        filename: "report.csv",
        gcsKey: "generated/u/report.csv",
        mimeType: "text/csv",
        url: "https://storage.test/report",
      },
    });

    const [file] = await signFrames({
      conversationId: TEST_CONVERSATION_ID,
      fileStorageService: storage.service,
      frames,
      ownerId: undefined,
    });

    expect(file).toEqual({
      file: {
        filename: "report.csv",
        mimeType: "text/csv",
        toolCallId: "call_remote",
        url: "https://storage.test/report",
      },
    });
  });
});
