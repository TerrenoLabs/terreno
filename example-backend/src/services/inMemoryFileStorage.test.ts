import {afterEach, describe, expect, it} from "bun:test";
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
    await expect(storage.download(gcsKey)).rejects.toThrow("No object stored");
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
