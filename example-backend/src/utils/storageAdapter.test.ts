import {describe, expect, it} from "bun:test";
import {LocalDiskStorageAdapter} from "@terreno/api";

import {storageAdapterFromEnv} from "./storageAdapter";

describe("storageAdapterFromEnv", () => {
  it("uses local disk storage in development when no bucket is set", () => {
    expect(storageAdapterFromEnv({})).toBeInstanceOf(LocalDiskStorageAdapter);
  });

  it("uses local disk storage under NODE_ENV=test with no bucket", () => {
    expect(storageAdapterFromEnv({NODE_ENV: "test"})).toBeInstanceOf(LocalDiskStorageAdapter);
  });

  it("returns undefined when GCS_BUCKET is set so the lazy GCS rule applies", () => {
    expect(storageAdapterFromEnv({GCS_BUCKET: "b"})).toBeUndefined();
  });

  it("returns undefined in production", () => {
    expect(storageAdapterFromEnv({NODE_ENV: "production"})).toBeUndefined();
  });

  it("returns undefined in production even when a bucket is set", () => {
    expect(storageAdapterFromEnv({GCS_BUCKET: "b", NODE_ENV: "production"})).toBeUndefined();
  });
});
