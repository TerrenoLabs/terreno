import {beforeEach, describe, expect, it} from "bun:test";
import {freezeTime, registerGcsMock} from "@terreno/test";
import {DateTime} from "luxon";

import {storageAdapterContractCases} from "./adapterContract";
import {GcsStorageAdapter} from "./gcsAdapter";
import {StorageExistsError, StorageNotFoundError} from "./types";

const gcs = registerGcsMock();
const INSTALL_HINT =
  "GcsStorageAdapter requires optional peer dependency @google-cloud/storage. Install it with: bun add @google-cloud/storage";

const expiresMillis = (expires: unknown): number => {
  if (expires instanceof Date) {
    return expires.getTime();
  }
  return Number(expires);
};

describe("GcsStorageAdapter", () => {
  beforeEach(() => {
    gcs.reset();
  });

  it("has id gcs", () => {
    expect(new GcsStorageAdapter({bucketName: "b", storage: gcs.storage}).id).toBe("gcs");
  });

  // The shared mock ignores preconditions. Real GCS refuses `ifGenerationMatch: 0` with a 412 once
  // the object exists, and decides it atomically, so the check runs before the first await.
  const honorCreateOnlyPreconditions = (): void => {
    const store = gcs.fileMocks.save.getMockImplementation();
    if (!store) {
      throw new Error("The GCS mock has no save implementation");
    }
    const taken = new Set<string>();
    gcs.fileMocks.save.mockImplementation(async function (this, data, options) {
      const preconditions = (options as {preconditionOpts?: {ifGenerationMatch?: number}})
        ?.preconditionOpts;
      if (preconditions?.ifGenerationMatch === 0 && taken.has(this.name)) {
        throw Object.assign(new Error("conditionNotMet"), {code: 412});
      }
      taken.add(this.name);
      return store.call(this, data, options);
    });
  };

  for (const contractCase of storageAdapterContractCases()) {
    it(`conformance: ${contractCase.name}`, async () => {
      honorCreateOnlyPreconditions();
      await contractCase.run(new GcsStorageAdapter({bucketName: "b", storage: gcs.storage}));
    });
  }

  it("putCreateOnly sends ifGenerationMatch 0 and maps a 412 to StorageExistsError", async () => {
    const adapter = new GcsStorageAdapter({bucketName: "b", storage: gcs.storage});
    await adapter.putCreateOnly({body: Buffer.from("one"), key: "a.txt"});
    const options = gcs.fileMocks.save.mock.calls[0][1] as Record<string, unknown>;
    expect(options.preconditionOpts).toEqual({ifGenerationMatch: 0});
    gcs.fileMocks.save.mockImplementationOnce(async () => {
      throw Object.assign(new Error("conditionNotMet"), {code: 412});
    });
    await expect(adapter.putCreateOnly({body: Buffer.from("two"), key: "a.txt"})).rejects.toThrow(
      StorageExistsError
    );
    gcs.fileMocks.save.mockImplementationOnce(async () => {
      throw new Error("boom");
    });
    await expect(adapter.putCreateOnly({body: Buffer.from("x"), key: "b.txt"})).rejects.toThrow(
      "boom"
    );
  });

  it("objectUrl matches the URL FileStorageService stores", () => {
    const adapter = new GcsStorageAdapter({bucketName: "b", storage: gcs.storage});
    expect(adapter.objectUrl({key: "uploads/u1/1-a.png"})).toBe(
      "https://storage.googleapis.com/b/uploads/u1/1-a.png"
    );
  });

  it("getSignedUrl read passes a v4 read config expiring in 3600 seconds", async () => {
    const now = DateTime.fromISO("2026-12-17T12:00:00Z");
    freezeTime(now);
    const adapter = new GcsStorageAdapter({bucketName: "b", storage: gcs.storage});
    await adapter.put({body: Buffer.from("x"), key: "k.png"});
    const url = await adapter.getSignedUrl({action: "read", expiresInSeconds: 3600, key: "k.png"});
    expect(url.length).toBeGreaterThan(0);
    const config = gcs.fileMocks.getSignedUrl.mock.calls[0][0] as Record<string, unknown>;
    expect(config.action).toBe("read");
    expect(config.version).toBe("v4");
    expect(expiresMillis(config.expires)).toBe(now.plus({seconds: 3600}).toMillis());
    expect(gcs.fileMocks.getSignedUrl.mock.contexts[0].name).toBe("k.png");
  });

  it("getSignedUrl write passes the content type", async () => {
    const now = DateTime.fromISO("2026-12-17T12:00:00Z");
    freezeTime(now);
    const adapter = new GcsStorageAdapter({bucketName: "b", storage: gcs.storage});
    await adapter.getSignedUrl({
      action: "write",
      contentType: "image/png",
      expiresInSeconds: 900,
      key: "k.png",
    });
    const config = gcs.fileMocks.getSignedUrl.mock.calls[0][0] as Record<string, unknown>;
    expect(config.action).toBe("write");
    expect(config.contentType).toBe("image/png");
    expect(config.version).toBe("v4");
    expect(expiresMillis(config.expires)).toBe(now.plus({seconds: 900}).toMillis());
  });

  it("delete passes ignoreNotFound", async () => {
    const adapter = new GcsStorageAdapter({bucketName: "b", storage: gcs.storage});
    await adapter.put({body: Buffer.from("x"), key: "k.png"});
    await adapter.delete({key: "k.png"});
    expect(gcs.fileMocks.delete.mock.calls[0][0]).toEqual({ignoreNotFound: true});
  });

  it("list rejects StorageNotFoundError when the bucket answers 404 notFound", async () => {
    gcs.getFiles.mockRejectedValueOnce(
      Object.assign(new Error("bucket missing"), {code: 404, errors: [{reason: "notFound"}]})
    );
    const adapter = new GcsStorageAdapter({bucketName: "b", storage: gcs.storage});
    await expect(adapter.list({prefix: "a/"})).rejects.toBeInstanceOf(StorageNotFoundError);
  });

  it("list walks every page and keeps the folder prefixes the SDK reports per page", async () => {
    const file = (name: string): {metadata: Record<string, unknown>; name: string} => ({
      metadata: {size: "1", updated: "2026-12-17T12:00:00Z"},
      name,
    });
    // The shared mock types getFiles as the single-page shape; the SDK's paginated shape is wider.
    type Page = Awaited<ReturnType<typeof gcs.getFiles>>;
    const page = (files: string[], next: unknown, prefixes: string[]): Page =>
      [files.map(file), next, {prefixes}] as unknown as Page;
    gcs.getFiles
      .mockResolvedValueOnce(page(["r/a.txt"], {pageToken: "p2"}, ["r/one/"]))
      .mockResolvedValueOnce(page(["r/b.txt"], null, ["r/two/", "r/one/"]));
    const adapter = new GcsStorageAdapter({bucketName: "b", storage: gcs.storage});
    const listed = await adapter.list({delimiter: "/", prefix: "r/"});
    expect(listed.objects.map((object) => object.key)).toEqual(["r/a.txt", "r/b.txt"]);
    expect([...listed.prefixes].sort()).toEqual(["r/one/", "r/two/"]);
    expect(gcs.getFiles.mock.calls[0][0]).toMatchObject({autoPaginate: false, delimiter: "/"});
  });

  it("get rejects StorageNotFoundError when the file answers 404", async () => {
    const adapter = new GcsStorageAdapter({bucketName: "b", storage: gcs.storage});
    await expect(adapter.get({key: "missing.png"})).rejects.toBeInstanceOf(StorageNotFoundError);
  });

  it("throws the install hint when the module cannot be loaded", () => {
    const loadModule = (): never => {
      throw new Error("Cannot find module '@google-cloud/storage'");
    };
    expect(() => new GcsStorageAdapter({bucketName: "b", loadModule})).toThrow(INSTALL_HINT);
  });

  it("keeps storageOptions credentials out of the install hint error", () => {
    const loadModule = (): never => {
      throw new Error("Cannot find module '@google-cloud/storage'");
    };
    let error: unknown;
    try {
      new GcsStorageAdapter({
        bucketName: "private-bucket-name",
        loadModule,
        storageOptions: {
          credentials: {client_email: "sa@example.test", private_key: "FAKE-PRIVATE-KEY"},
        },
      });
    } catch (caught) {
      error = caught;
    }
    const text = `${(error as Error).message} ${JSON.stringify(error)}`;
    for (const secret of ["FAKE-PRIVATE-KEY", "sa@example.test", "private-bucket-name"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("refuses an unsafe key before any SDK call", async () => {
    const adapter = new GcsStorageAdapter({bucketName: "b", storage: gcs.storage});
    const key = "a/../b";
    await expect(adapter.get({key})).rejects.toThrow("Invalid storage key");
    await expect(adapter.head({key})).rejects.toThrow("Invalid storage key");
    await expect(adapter.delete({key})).rejects.toThrow("Invalid storage key");
    await expect(adapter.put({body: Buffer.from("x"), key})).rejects.toThrow("Invalid storage key");
    await expect(adapter.putCreateOnly({body: Buffer.from("x"), key})).rejects.toThrow(
      "Invalid storage key"
    );
    await expect(
      adapter.getSignedUrl({action: "write", contentType: "text/html", expiresInSeconds: 60, key})
    ).rejects.toThrow("Invalid storage key");
    expect(() => adapter.createReadStream({key})).toThrow("Invalid storage key");
    expect(gcs.file).not.toHaveBeenCalled();
    expect(gcs.fileMocks.save).not.toHaveBeenCalled();
    expect(gcs.fileMocks.getSignedUrl).not.toHaveBeenCalled();
  });

  it("builds a client from the loaded module with storageOptions", () => {
    const received: Array<Record<string, unknown> | undefined> = [];
    class FakeStorage {
      bucket = gcs.storage.bucket;
      constructor(options?: Record<string, unknown>) {
        received.push(options);
      }
    }
    const adapter = new GcsStorageAdapter({
      bucketName: "b",
      loadModule: () => ({Storage: FakeStorage}),
      storageOptions: {projectId: "p1"},
    });
    expect(adapter.id).toBe("gcs");
    expect(received).toEqual([{projectId: "p1"}]);
  });
  it("loads @google-cloud/storage when no client or loader is given", () => {
    // Constructing the client is offline; no request is sent.
    const adapter = new GcsStorageAdapter({bucketName: "bucket-name"});
    expect(adapter.id).toBe("gcs");
    expect(adapter.objectUrl({key: "a.txt"})).toBe(
      "https://storage.googleapis.com/bucket-name/a.txt"
    );
  });

  it("put sends custom metadata nested under metadata", async () => {
    const adapter = new GcsStorageAdapter({bucketName: "b", storage: gcs.storage});
    await adapter.put({body: Buffer.from("x"), key: "m.txt", metadata: {owner: "u1"}});
    const options = gcs.fileMocks.save.mock.calls[0][1] as Record<string, unknown>;
    expect(options.metadata).toEqual({metadata: {owner: "u1"}});
    expect(options.contentType).toBeUndefined();
  });

  it("head reports the current time when the stored updated time is not a valid ISO date", async () => {
    const now = DateTime.fromISO("2026-12-17T12:00:00Z");
    freezeTime(now);
    gcs.fileMocks.getMetadata.mockImplementationOnce(async () => [
      {size: "3", updated: "not-a-date"},
    ]);
    const adapter = new GcsStorageAdapter({bucketName: "b", storage: gcs.storage});
    const head = await adapter.head({key: "odd.txt"});
    expect(head?.updated).toBe(now.toUTC().toISO() ?? "");
    expect(head?.size).toBe(3);
  });

  it("head rethrows errors that are not a 404", async () => {
    gcs.fileMocks.getMetadata.mockImplementationOnce(async () => {
      throw Object.assign(new Error("forbidden"), {code: 403});
    });
    const adapter = new GcsStorageAdapter({bucketName: "b", storage: gcs.storage});
    await expect(adapter.head({key: "secret.txt"})).rejects.toThrow("forbidden");
  });
});
