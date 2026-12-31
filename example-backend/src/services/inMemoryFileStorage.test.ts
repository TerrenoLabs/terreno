import {afterEach, describe, expect, it} from "bun:test";
import mongoose from "mongoose";
import {
  E2E_IN_MEMORY_FILE_STORAGE_ENV,
  e2eInMemoryFileStorage,
  InMemoryFileStorageService,
} from "./inMemoryFileStorage";

describe("InMemoryFileStorageService", () => {
  it("stores bytes under the exact key and signs them as a data URL", async () => {
    const storage = new InMemoryFileStorageService();
    const {gcsKey} = await storage.storeObject({
      buffer: Buffer.from("<svg/>"),
      filename: "v1.svg",
      gcsKey: "artifacts/a1/v1.svg",
      mimeType: "image/svg+xml",
    });
    expect(gcsKey).toBe("artifacts/a1/v1.svg");
    expect((await storage.download(gcsKey)).toString()).toBe("<svg/>");
    expect(await storage.getSignedUrl(gcsKey)).toBe(
      `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`
    );
  });

  it("forgets deleted objects", async () => {
    const storage = new InMemoryFileStorageService();
    const {gcsKey} = await storage.storeObject({
      buffer: Buffer.from("x"),
      filename: "a b.png",
      mimeType: "image/png",
    });
    expect(gcsKey).toMatch(/^uploads\/\d+-a_b\.png$/);
    await storage.delete(gcsKey);
    await expect(storage.download(gcsKey)).rejects.toThrow("File not found");
  });

  it("refuses to sign a key it never stored", async () => {
    const storage = new InMemoryFileStorageService();
    await expect(storage.getSignedUrl("artifacts/missing.png")).rejects.toThrow("File not found");
  });

  it("uploads under the owner's folder and returns the file's metadata and data URL", async () => {
    const storage = new InMemoryFileStorageService();
    const result = await storage.upload({
      buffer: Buffer.from("png"),
      filename: "poster.png",
      keyPrefix: "artifacts",
      mimeType: "image/png",
      userId: new mongoose.Types.ObjectId("64b7f0c2a1d3e4f5a6b7c8d9"),
    });
    expect(result.gcsKey).toMatch(/^artifacts\/64b7f0c2a1d3e4f5a6b7c8d9\/\d+-poster\.png$/);
    expect(result.filename).toBe("poster.png");
    expect(result.mimeType).toBe("image/png");
    expect(result.size).toBe(3);
    expect(result.id).toMatch(/^[0-9a-f]{24}$/);
    expect(result.url).toBe(`data:image/png;base64,${Buffer.from("png").toString("base64")}`);
  });
});

describe("e2eInMemoryFileStorage", () => {
  const previous = process.env[E2E_IN_MEMORY_FILE_STORAGE_ENV];

  afterEach(() => {
    if (previous === undefined) {
      delete process.env[E2E_IN_MEMORY_FILE_STORAGE_ENV];
    } else {
      process.env[E2E_IN_MEMORY_FILE_STORAGE_ENV] = previous;
    }
  });

  it("is off unless the e2e flag is set", () => {
    delete process.env[E2E_IN_MEMORY_FILE_STORAGE_ENV];
    expect(e2eInMemoryFileStorage()).toBeUndefined();
  });

  it("returns one shared instance when the flag is set", () => {
    process.env[E2E_IN_MEMORY_FILE_STORAGE_ENV] = "true";
    const first = e2eInMemoryFileStorage();
    expect(first).toBeInstanceOf(InMemoryFileStorageService);
    expect(e2eInMemoryFileStorage()).toBe(first);
  });
});
