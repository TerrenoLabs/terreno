import {describe, expect, it} from "bun:test";
import mongoose from "mongoose";

import type {GptRouteOptions} from "../types";
import {framesOfEvent, signFrames} from "./harnessTurnFrames";
import {storedFileOf, storeToolFileData, withoutStoredFile} from "./toolFiles";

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

describe("tool files", () => {
  it("passes a result without fileData through unchanged", async () => {
    const result = {rows: 2};
    expect(
      await storeToolFileData({fileStorageService: undefined, result, userId: undefined})
    ).toBe(result);
    expect(withoutStoredFile(result)).toBe(result);
    expect(storedFileOf(result)).toBeUndefined();
  });

  it("uploads a data URL file when storage can and keeps only its key beside the result", async () => {
    const storage = fakeStorage();
    const stored = await storeToolFileData({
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

  it("keeps a file as returned without storage, with the legacy default name and type", async () => {
    const stored = await storeToolFileData({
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

  it("sends the file before the result, with a signed URL and no storage key", async () => {
    const storage = fakeStorage();
    const recorded = await storeToolFileData({
      fileStorageService: storage.service,
      result: {fileData: CSV_DATA_URL, filename: "report.csv", mimeType: "text/csv"},
      userId: new mongoose.Types.ObjectId(),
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

    expect(await signFrames({fileStorageService: storage.service, frames})).toEqual([
      {
        file: {
          filename: "report.csv",
          mimeType: "text/csv",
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
});
