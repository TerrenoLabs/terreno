import {describe, expect, it} from "bun:test";
import mongoose from "mongoose";

import {isImageOutputModel, saveImage} from "./generateImageTool";

describe("isImageOutputModel", () => {
  it("treats ids with image in them as image-output models", () => {
    expect(isImageOutputModel("gemini-3-pro-image")).toBe(true);
    expect(isImageOutputModel("gemini-2.5-flash-image")).toBe(true);
  });

  it("treats Nano Banana ids as image-output models", () => {
    expect(isImageOutputModel("gemini-nano-banana-2.1")).toBe(true);
  });

  it("treats chat models and a missing id as tool-capable", () => {
    expect(isImageOutputModel("gemini-4-neon")).toBe(false);
    expect(isImageOutputModel("gemini-3.8-flash")).toBe(false);
    expect(isImageOutputModel(undefined)).toBe(false);
    expect(isImageOutputModel("")).toBe(false);
  });
});

describe("saveImage", () => {
  it("refuses with fixed text and an errorRef when storage fails, never the storage's text", async () => {
    const fileStorageService = {
      getSignedUrl: async (): Promise<string> => "",
      upload: async (): Promise<never> => {
        throw new Error("Access denied for gs://phi-bucket/uploads/Jane-Doe-chart.pdf");
      },
    } as unknown as Parameters<typeof saveImage>[0]["fileStorageService"];

    const failure = await saveImage({
      base64: "aGk=",
      fileStorageService,
      mimeType: "image/png",
      userId: new mongoose.Types.ObjectId(),
    }).catch((error: unknown) => error);

    expect((failure as Error).message).not.toContain("phi-bucket");
    expect((failure as {detail?: string}).detail).toBe("upload-failed");
    expect(typeof (failure as {meta?: {errorRef?: string}}).meta?.errorRef).toBe("string");
  });
});
