import {afterEach, beforeAll, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {MemoryStorageAdapter} from "@terreno/api";
import mongoose from "mongoose";

import {FileAttachment} from "../models/fileAttachment";

let FileStorageService: typeof import("./fileStorage.js").FileStorageService;
beforeAll(async () => {
  ({FileStorageService} = await import("./fileStorage.js"));
});

describe("FileStorageService with a storage adapter", () => {
  let adapter: MemoryStorageAdapter;

  beforeEach(async () => {
    adapter = new MemoryStorageAdapter();
    await FileAttachment.deleteMany({});
  });

  afterEach(async () => {
    await FileAttachment.deleteMany({});
  });

  describe("constructor", () => {
    it("throws when given neither an adapter nor a bucket name", () => {
      expect(() => new FileStorageService({} as never)).toThrow(
        "FileStorageService requires adapter or bucketName"
      );
    });
  });

  describe("upload", () => {
    it("stores the bytes in the adapter, uses its objectUrl, and creates an attachment", async () => {
      const service = new FileStorageService({adapter});
      const userId = new mongoose.Types.ObjectId();

      const result = await service.upload({
        buffer: Buffer.from("x"),
        filename: "My File!.png",
        mimeType: "image/png",
        userId,
      });

      expect(result.gcsKey).toMatch(new RegExp(`^uploads/${userId}/\\d+-My_File_\\.png$`));
      expect(result.size).toBe(1);
      expect(result.filename).toBe("My File!.png");
      expect(result.mimeType).toBe("image/png");
      expect(result.url).toBe(adapter.objectUrl({key: result.gcsKey}));
      expect((await adapter.get({key: result.gcsKey})).toString("utf8")).toBe("x");
      expect((await adapter.head({key: result.gcsKey}))?.contentType).toBe("image/png");

      const attachment = await FileAttachment.findOne({gcsKey: result.gcsKey});
      expect(attachment?._id.toString()).toBe(result.id);
      expect(attachment?.filename).toBe("My File!.png");
      expect(attachment?.mimeType).toBe("image/png");
      expect(attachment?.size).toBe(1);
      expect(attachment?.url).toBe(result.url);
      expect(attachment?.userId.toString()).toBe(userId.toString());
    });

    it("removes the stored object when creating its attachment fails", async () => {
      const service = new FileStorageService({adapter});
      const create = spyOn(FileAttachment, "create").mockRejectedValueOnce(
        new Error("attachment write failed") as never
      );
      try {
        await expect(
          service.upload({
            buffer: Buffer.from("x"),
            filename: "a.png",
            mimeType: "image/png",
            userId: new mongoose.Types.ObjectId(),
          })
        ).rejects.toThrow("attachment write failed");
      } finally {
        create.mockRestore();
      }
      expect((await adapter.list({prefix: "uploads/"})).objects).toEqual([]);
      expect(await FileAttachment.countDocuments({})).toBe(0);
    });
  });

  describe("storeObject", () => {
    it("saves under the key prefix with no FileAttachment", async () => {
      const service = new FileStorageService({adapter});
      const userId = new mongoose.Types.ObjectId();

      const result = await service.storeObject({
        buffer: Buffer.from("skill file"),
        filename: "ref one.png",
        keyPrefix: "skills/abc",
        mimeType: "image/png",
        userId,
      });

      expect(result.gcsKey).toMatch(new RegExp(`^skills/abc/${userId}/\\d+-ref_one\\.png$`));
      expect((await adapter.get({key: result.gcsKey})).toString("utf8")).toBe("skill file");
      expect(await FileAttachment.countDocuments({gcsKey: result.gcsKey})).toBe(0);
    });
  });

  describe("download", () => {
    it("returns the bytes the adapter holds", async () => {
      await adapter.put({body: Buffer.from("x"), key: "uploads/abc/file.txt"});
      const service = new FileStorageService({adapter});

      const bytes = await service.download("uploads/abc/file.txt");

      expect(bytes.toString("utf8")).toBe("x");
    });
  });

  describe("getSignedUrl", () => {
    it("asks the adapter for a one hour read url and returns it", async () => {
      const service = new FileStorageService({adapter});
      const getSignedUrl = spyOn(adapter, "getSignedUrl").mockResolvedValue(
        "https://signed.example.com/read"
      );

      const url = await service.getSignedUrl("uploads/abc/file.txt");

      expect(url).toBe("https://signed.example.com/read");
      expect(getSignedUrl).toHaveBeenCalledTimes(1);
      expect(getSignedUrl).toHaveBeenCalledWith({
        action: "read",
        expiresInSeconds: 3600,
        key: "uploads/abc/file.txt",
      });
    });
  });

  describe("delete", () => {
    it("removes the object and marks the attachment deleted", async () => {
      const service = new FileStorageService({adapter});
      const userId = new mongoose.Types.ObjectId();
      const result = await service.upload({
        buffer: Buffer.from("x"),
        filename: "a.png",
        mimeType: "image/png",
        userId,
      });

      await service.delete(result.gcsKey);

      expect(await adapter.head({key: result.gcsKey})).toBeNull();
      // The soft-delete plugin hides deleted rows unless the query names `deleted`.
      const attachment = await FileAttachment.findOne({deleted: true, gcsKey: result.gcsKey});
      expect(attachment?.deleted).toBe(true);
    });

    it("does not throw when the object is already gone", async () => {
      const service = new FileStorageService({adapter});
      await expect(service.delete("uploads/none/missing.txt")).resolves.toBeUndefined();
    });
  });

  describe("key safety", () => {
    for (const filename of [
      "../../etc/passwd",
      "..\\..\\win.ini",
      "..",
      "a/../../b.txt",
      "a\nb.txt",
    ]) {
      it(`keeps the filename ${JSON.stringify(filename)} in one segment under the caller's folder`, async () => {
        const service = new FileStorageService({adapter});
        const userId = new mongoose.Types.ObjectId();

        const {gcsKey} = await service.storeObject({
          buffer: Buffer.from("x"),
          filename,
          mimeType: "text/plain",
          userId,
        });

        expect(gcsKey).toMatch(new RegExp(`^uploads/${userId}/\\d+-[A-Za-z0-9._-]+$`));
        expect(gcsKey.split("/")).not.toContain("..");
        expect((await adapter.list({})).objects.map((object) => object.key)).toEqual([gcsKey]);
      });
    }

    it("refuses a keyPrefix that escapes the bucket root", async () => {
      const service = new FileStorageService({adapter});
      await expect(
        service.storeObject({
          buffer: Buffer.from("x"),
          filename: "a.txt",
          keyPrefix: "../outside",
          mimeType: "text/plain",
          userId: new mongoose.Types.ObjectId(),
        })
      ).rejects.toThrow("Invalid storage key");
      expect((await adapter.list({})).objects).toEqual([]);
    });

    it("refuses unsafe keys on download, getSignedUrl and delete", async () => {
      const service = new FileStorageService({adapter});
      for (const key of ["uploads/a/../b/file.txt", "/etc/passwd", "uploads//file.txt"]) {
        await expect(service.download(key)).rejects.toThrow("Invalid storage key");
        await expect(service.getSignedUrl(key)).rejects.toThrow("Invalid storage key");
        await expect(service.delete(key)).rejects.toThrow("Invalid storage key");
      }
    });

    it("does not mark another user's attachment deleted through a traversal key", async () => {
      const service = new FileStorageService({adapter});
      const owner = new mongoose.Types.ObjectId();
      const result = await service.upload({
        buffer: Buffer.from("x"),
        filename: "a.png",
        mimeType: "image/png",
        userId: owner,
      });
      const other = new mongoose.Types.ObjectId();
      const [, , name] = result.gcsKey.split("/");

      await expect(service.delete(`uploads/${other}/../${owner}/${name}`)).rejects.toThrow(
        "Invalid storage key"
      );

      expect(await adapter.head({key: result.gcsKey})).not.toBeNull();
      const attachment = await FileAttachment.findOne({gcsKey: result.gcsKey});
      expect(attachment?.deleted).toBe(false);
    });
  });
});
