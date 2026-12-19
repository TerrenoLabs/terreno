import {describe, expect, it} from "bun:test";

import {storageAdapterContractCases} from "./adapterContract";
import {MemoryStorageAdapter} from "./memoryAdapter";
import {StorageExistsError, StorageNotFoundError} from "./types";

const collect = async (stream: NodeJS.ReadableStream): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk as Buffer));
  }
  return Buffer.concat(chunks);
};

describe("MemoryStorageAdapter", () => {
  it("has id memory", () => {
    expect(new MemoryStorageAdapter().id).toBe("memory");
  });

  it("putCreateOnly refuses a taken key and keeps the first bytes", async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.putCreateOnly({body: Buffer.from("one"), key: "a.txt"});
    await expect(adapter.putCreateOnly({body: Buffer.from("two"), key: "a.txt"})).rejects.toThrow(
      StorageExistsError
    );
    expect((await adapter.get({key: "a.txt"})).toString()).toBe("one");
  });

  it("returns stored bytes from get", async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.put({body: Buffer.from("hi"), contentType: "text/plain", key: "a/b.txt"});
    expect((await adapter.get({key: "a/b.txt"})).toString()).toBe("hi");
  });

  it("head returns size, content type and an ISO updated time", async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.put({body: Buffer.from("hi"), contentType: "text/plain", key: "a/b.txt"});
    const head = await adapter.head({key: "a/b.txt"});
    expect(head?.key).toBe("a/b.txt");
    expect(head?.size).toBe(2);
    expect(head?.contentType).toBe("text/plain");
    expect(new Date(head?.updated as string).toISOString()).toBe(head?.updated as string);
  });

  it("head of a missing key is null", async () => {
    expect(await new MemoryStorageAdapter().head({key: "nope"})).toBeNull();
  });

  it("get of a missing key rejects StorageNotFoundError", async () => {
    const error = await new MemoryStorageAdapter().get({key: "nope"}).catch((e: Error) => e);
    expect(error).toBeInstanceOf(StorageNotFoundError);
    expect((error as Error).name).toBe("StorageNotFoundError");
  });

  it("createReadStream of a missing key emits StorageNotFoundError", async () => {
    const stream = new MemoryStorageAdapter().createReadStream({key: "nope"});
    const error = await collect(stream).catch((e: Error) => e);
    expect(error).toBeInstanceOf(StorageNotFoundError);
  });

  it("createReadStream returns the stored bytes", async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.put({body: Buffer.from("hi"), key: "a/b.txt"});
    expect((await collect(adapter.createReadStream({key: "a/b.txt"}))).toString()).toBe("hi");
  });

  it("second put to a key wins", async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.put({body: Buffer.from("one"), key: "k"});
    await adapter.put({body: Buffer.from("two"), key: "k"});
    expect((await adapter.get({key: "k"})).toString()).toBe("two");
  });

  it("delete removes the object and tolerates a missing key", async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.put({body: Buffer.from("hi"), key: "k"});
    await adapter.delete({key: "k"});
    expect(await adapter.head({key: "k"})).toBeNull();
    await expect(adapter.delete({key: "k"})).resolves.toBeUndefined();
  });

  it("lists with prefix and delimiter, and with no arguments", async () => {
    const adapter = new MemoryStorageAdapter();
    for (const key of ["a/b.txt", "a/c/d.txt", "e.txt"]) {
      await adapter.put({body: Buffer.from("x"), key});
    }
    const shallow = await adapter.list({delimiter: "/", prefix: "a/"});
    expect(shallow.objects.map((o) => o.key)).toEqual(["a/b.txt"]);
    expect(shallow.prefixes).toEqual(["a/c/"]);

    const all = await adapter.list({});
    expect(all.objects.map((o) => o.key).sort()).toEqual(["a/b.txt", "a/c/d.txt", "e.txt"]);
    expect(all.prefixes).toEqual([]);
  });

  it("lists a folder marker as a prefix, not an object", async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.put({body: Buffer.alloc(0), key: "a/empty/"});
    const result = await adapter.list({delimiter: "/", prefix: "a/"});
    expect(result.prefixes).toContain("a/empty/");
    expect(result.objects.find((o) => o.key === "a/empty/")).toBeUndefined();
  });

  it("returns a signed url and an object url containing the key", async () => {
    const adapter = new MemoryStorageAdapter();
    const signed = await adapter.getSignedUrl({
      action: "read",
      expiresInSeconds: 60,
      key: "a/b.txt",
    });
    expect(signed.length).toBeGreaterThan(0);
    const objectUrl = adapter.objectUrl({key: "a/b.txt"});
    expect(objectUrl.length).toBeGreaterThan(0);
    expect(objectUrl).toContain("a/b.txt");
  });

  it("rejects unsafe keys on put", async () => {
    await expect(
      new MemoryStorageAdapter().put({body: Buffer.from("x"), key: "a/../b"})
    ).rejects.toThrow("Invalid storage key");
  });
});

describe("storageAdapterContractCases", () => {
  it("returns named cases", () => {
    const cases = storageAdapterContractCases();
    expect(cases.length).toBeGreaterThanOrEqual(10);
    for (const testCase of cases) {
      expect(testCase.name.length).toBeGreaterThan(0);
    }
  });

  it("every case passes on a fresh MemoryStorageAdapter", async () => {
    for (const testCase of storageAdapterContractCases()) {
      await testCase.run(new MemoryStorageAdapter());
    }
  });
});
