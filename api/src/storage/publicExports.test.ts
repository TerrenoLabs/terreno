import {describe, expect, it} from "bun:test";
import {readFileSync} from "node:fs";
import path from "node:path";

import * as api from "../index";
import * as testing from "../tests";

const packageJson = JSON.parse(
  readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8")
) as {
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, {optional?: boolean}>;
};

const VENDOR_SDKS = [
  "@google-cloud/storage",
  "@aws-sdk/client-s3",
  "@aws-sdk/s3-request-presigner",
];

describe("storage exports from @terreno/api", () => {
  it("exports the storage runtime values", () => {
    for (const name of [
      "MemoryStorageAdapter",
      "LocalDiskStorageAdapter",
      "LocalStorageApp",
      "GcsStorageAdapter",
      "S3StorageAdapter",
      "StorageNotFoundError",
      "assertValidStorageKey",
    ]) {
      expect(typeof (api as Record<string, unknown>)[name]).toBe("function");
    }
  });

  it("exports a StorageNotFoundError that names the key", () => {
    const error = new api.StorageNotFoundError("a/b.txt");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("StorageNotFoundError");
    expect(error.message).toContain("a/b.txt");
  });

  it("exports an assertValidStorageKey that rejects path traversal", () => {
    expect(() => api.assertValidStorageKey("a/../b")).toThrow();
    expect(() => api.assertValidStorageKey("a/b.txt")).not.toThrow();
  });

  it("exports a MemoryStorageAdapter that round-trips bytes", async () => {
    const adapter = new api.MemoryStorageAdapter();
    await adapter.put({body: Buffer.from("hi"), key: "x.txt"});
    expect((await adapter.get({key: "x.txt"})).toString()).toBe("hi");
  });
});

describe("storageAdapterContractCases from @terreno/api/testing", () => {
  it("exports at least nine contract cases", () => {
    const cases = (testing as Record<string, unknown>).storageAdapterContractCases;
    expect(typeof cases).toBe("function");
    expect((cases as () => unknown[])().length).toBeGreaterThanOrEqual(9);
  });
});

describe("api/package.json storage peers", () => {
  it("lists each vendor SDK as an optional peer dependency", () => {
    for (const sdk of VENDOR_SDKS) {
      expect(packageJson.peerDependencies?.[sdk]).toBeDefined();
      expect(packageJson.peerDependenciesMeta?.[sdk]?.optional).toBe(true);
    }
  });
});
