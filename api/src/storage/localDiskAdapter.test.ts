import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {createHmac} from "node:crypto";
import {mkdir, mkdtemp, readdir, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";

import {freezeTime} from "@terreno/test";

import {storageAdapterContractCases} from "./adapterContract";
import {LocalDiskStorageAdapter} from "./localDiskAdapter";

const SECRET = "test-signing-secret";
const BASE_URL = "https://api.example.com";

describe("LocalDiskStorageAdapter", () => {
  let rootDir: string;

  const build = (extra: Partial<ConstructorParameters<typeof LocalDiskStorageAdapter>[0]> = {}) =>
    new LocalDiskStorageAdapter({
      publicBaseUrl: BASE_URL,
      rootDir,
      signingSecret: SECRET,
      ...extra,
    });

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), "terreno-local-storage-"));
  });

  afterEach(async () => {
    await rm(rootDir, {force: true, recursive: true});
  });

  it("has id local", () => {
    expect(build().id).toBe("local");
  });

  it("throws when the signing secret is empty", () => {
    expect(() => build({signingSecret: ""})).toThrow(
      "LocalDiskStorageAdapter requires signingSecret"
    );
  });

  describe("conformance", () => {
    for (const testCase of storageAdapterContractCases()) {
      it(testCase.name, async () => {
        await testCase.run(build());
      });
    }
  });

  it("a second adapter on the same rootDir reads what the first wrote, with its content type", async () => {
    await build().put({body: Buffer.from("hello"), contentType: "text/plain", key: "a/b.txt"});
    const second = build();
    expect((await second.get({key: "a/b.txt"})).toString()).toBe("hello");
    expect((await second.head({key: "a/b.txt"}))?.contentType).toBe("text/plain");
  });

  it("persists files under rootDir", async () => {
    await build().put({body: Buffer.from("hello"), key: "a/b.txt"});
    expect(await Bun.file(path.join(rootDir, "a", "b.txt")).text()).toBe("hello");
  });

  it("rejects a key that escapes rootDir", async () => {
    await expect(build().put({body: Buffer.from("x"), key: "../escape.txt"})).rejects.toThrow();
    expect(await Bun.file(path.join(rootDir, "..", "escape.txt")).exists()).toBe(false);
  });

  it("a direct put replaces the object even with overwrite:false", async () => {
    const strict = build({overwrite: false});
    await strict.put({body: Buffer.from("one"), key: "a.txt"});
    await strict.put({body: Buffer.from("two"), key: "a.txt"});
    expect((await strict.get({key: "a.txt"})).toString()).toBe("two");
    await expect(
      strict.putCreateOnly({body: Buffer.from("three"), key: "a.txt"})
    ).rejects.toMatchObject({code: "EEXIST"});
  });

  it("keeps the content type of keys that used to collide in the sidecar tree", async () => {
    const adapter = build();
    await adapter.put({body: Buffer.from("1"), contentType: "text/plain", key: "a"});
    await adapter.put({body: Buffer.from("2"), contentType: "image/png", key: "a.json/x"});
    expect((await adapter.head({key: "a"}))?.contentType).toBe("text/plain");
    expect((await adapter.head({key: "a.json/x"}))?.contentType).toBe("image/png");
    await adapter.delete({key: "a"});
    expect((await adapter.head({key: "a.json/x"}))?.contentType).toBe("image/png");
  });

  it("leaves no object visible when its metadata cannot be written", async () => {
    // A plain file where the metadata directory belongs makes every sidecar write fail.
    await writeFile(path.join(rootDir, ".terreno-meta"), "not a directory");
    const adapter = build();
    await expect(
      adapter.put({body: Buffer.from("x"), contentType: "text/plain", key: "a.txt"})
    ).rejects.toThrow();
    expect(await adapter.head({key: "a.txt"})).toBeNull();
    await expect(
      adapter.putCreateOnly({body: Buffer.from("x"), contentType: "text/plain", key: "b.txt"})
    ).rejects.toThrow();
    expect(await adapter.head({key: "b.txt"})).toBeNull();
  });

  it("keeps the previous bytes when a replacement's metadata cannot be written", async () => {
    const adapter = build();
    await adapter.put({body: Buffer.from("old"), contentType: "text/plain", key: "a.txt"});
    // A non-empty directory where the sidecar file belongs makes swapping in a new sidecar fail.
    const metaRoot = path.join(rootDir, ".terreno-meta");
    const [sidecarName] = await readdir(metaRoot);
    const sidecarPath = path.join(metaRoot, sidecarName);
    await rm(sidecarPath, {force: true});
    await mkdir(path.join(sidecarPath, "blocker"), {recursive: true});
    await expect(
      adapter.put({body: Buffer.from("new"), contentType: "text/html", key: "a.txt"})
    ).rejects.toThrow();
    expect(await adapter.head({key: "a.txt"})).not.toBeNull();
    expect((await adapter.get({key: "a.txt"})).toString()).toBe("old");
  });

  it("rejects non-canonical keys and the reserved metadata directory", async () => {
    for (const key of ["a/./b.txt", "a//b.txt", "./x.txt", "a/b/./", ".terreno-meta/x", "a/../x"]) {
      await expect(build().put({body: Buffer.from("x"), key})).rejects.toThrow();
    }
  });

  describe("signed urls", () => {
    it("uses basePath /storage/local by default and the documented query shape", async () => {
      freezeTime("2030-01-01T00:00:00Z");
      const url = await build().getSignedUrl({
        action: "read",
        expiresInSeconds: 60,
        key: "a/b.txt",
      });
      const parsed = new URL(url);
      expect(`${parsed.origin}${parsed.pathname}`).toBe(`${BASE_URL}/storage/local/a/b.txt`);
      expect(parsed.searchParams.get("action")).toBe("read");
      expect(parsed.searchParams.get("expires")).toBe("1893456060");
      expect(parsed.searchParams.get("sig")).toMatch(/^[0-9a-f]{64}$/);
    });

    it("honors a custom basePath", async () => {
      const url = await build({basePath: "/files"}).getSignedUrl({
        action: "write",
        expiresInSeconds: 60,
        key: "k.txt",
      });
      expect(url.startsWith(`${BASE_URL}/files/k.txt?`)).toBe(true);
    });

    it("trims every trailing slash from basePath and publicBaseUrl", async () => {
      const url = await build({
        basePath: `/files${"/".repeat(5000)}`,
        publicBaseUrl: `${BASE_URL}${"/".repeat(5000)}`,
      }).getSignedUrl({action: "read", expiresInSeconds: 60, key: "k.txt"});
      expect(url.startsWith(`${BASE_URL}/files/k.txt?`)).toBe(true);
    });

    it("signs action, key, expires and contentType joined by newlines with HMAC-SHA256", async () => {
      freezeTime("2030-01-01T00:00:00Z");
      const url = await build().getSignedUrl({
        action: "write",
        contentType: "text/plain",
        expiresInSeconds: 60,
        key: "a/b.txt",
      });
      const expected = createHmac("sha256", SECRET)
        .update(["write", "a/b.txt", "1893456060", "text/plain"].join("\n"))
        .digest("hex");
      expect(new URL(url).searchParams.get("sig")).toBe(expected);
    });

    it("signs an empty contentType when none is given", async () => {
      freezeTime("2030-01-01T00:00:00Z");
      const url = await build().getSignedUrl({action: "read", expiresInSeconds: 60, key: "k"});
      const expected = createHmac("sha256", SECRET)
        .update(["read", "k", "1893456060", ""].join("\n"))
        .digest("hex");
      expect(new URL(url).searchParams.get("sig")).toBe(expected);
    });

    it("objectUrl is unsigned and holds the key", () => {
      const url = build().objectUrl({key: "a/b.txt"});
      expect(url).toContain("a/b.txt");
      expect(url).not.toContain("sig=");
    });
  });
  describe("verifySignedUrl", () => {
    const parts = async (
      adapter: LocalDiskStorageAdapter
    ): Promise<{expires: string; sig: string}> => {
      const url = new URL(
        await adapter.getSignedUrl({action: "read", expiresInSeconds: 60, key: "a.txt"})
      );
      return {
        expires: url.searchParams.get("expires") ?? "",
        sig: url.searchParams.get("sig") ?? "",
      };
    };

    it("accepts the signature it issued", async () => {
      freezeTime("2030-01-01T00:00:00Z");
      const adapter = build();
      const {expires, sig} = await parts(adapter);
      expect(adapter.verifySignedUrl({action: "read", expires, key: "a.txt", sig})).toBe(true);
    });

    it("refuses a signature that is not 64 hex characters", async () => {
      freezeTime("2030-01-01T00:00:00Z");
      const adapter = build();
      const {expires} = await parts(adapter);
      expect(adapter.verifySignedUrl({action: "read", expires, key: "a.txt", sig: "not-hex"})).toBe(
        false
      );
    });

    it("refuses an expires that is not a number", () => {
      expect(
        build().verifySignedUrl({
          action: "read",
          expires: "soon",
          key: "a.txt",
          sig: "0".repeat(64),
        })
      ).toBe(false);
    });
  });

  it("list skips the metadata directory and reports stored content types", async () => {
    const adapter = build();
    await adapter.put({body: Buffer.from("x"), contentType: "text/plain", key: "top.txt"});
    const listed = await adapter.list({});
    expect(listed.objects.map((object) => object.key)).toEqual(["top.txt"]);
    expect(listed.objects[0]?.contentType).toBe("text/plain");
  });

  it("createReadStream fails the stream for an invalid key", async () => {
    const stream = build().createReadStream({key: "a//b.txt"});
    const error = await new Promise<unknown>((resolve) => {
      stream.on("error", resolve);
      stream.resume();
    });
    expect(String(error)).toContain("Invalid storage key");
  });

  it("deleting a folder marker that does not exist is a no-op", async () => {
    const adapter = build();
    await adapter.delete({key: "missing/"});
    expect((await adapter.list({})).objects).toEqual([]);
  });

  it("head answers null for a folder key and for a directory path", async () => {
    const adapter = build();
    await adapter.put({body: Buffer.alloc(0), key: "folder/"});
    expect(await adapter.head({key: "folder/"})).toBeNull();
    expect(await adapter.head({key: "folder"})).toBeNull();
  });

  it("get on a directory path rejects as not found", async () => {
    const adapter = build();
    await adapter.put({body: Buffer.alloc(0), key: "folder/"});
    await expect(adapter.get({key: "folder"})).rejects.toThrow("Storage object not found");
  });

  it("putCreateOnly without a content type stores the bytes and no metadata", async () => {
    const adapter = build();
    await adapter.putCreateOnly({body: Buffer.from("raw"), key: "plain.bin"});
    expect((await adapter.get({key: "plain.bin"})).toString()).toBe("raw");
    expect((await adapter.head({key: "plain.bin"}))?.contentType).toBeUndefined();
  });

  it("pruneEmptyDirectories removes empty folders but keeps folders that still hold files", async () => {
    const adapter = build();
    await adapter.put({body: Buffer.alloc(0), key: "tree/empty/deeper/"});
    await adapter.put({body: Buffer.from("x"), key: "tree/kept/file.txt"});
    await adapter.pruneEmptyDirectories({prefix: "tree"});
    expect(await readdir(path.join(rootDir, "tree"))).toEqual(["kept"]);
    await adapter.delete({key: "tree/kept/file.txt"});
    await adapter.pruneEmptyDirectories({prefix: "tree/"});
    expect(await readdir(rootDir)).not.toContain("tree");
  });
});
