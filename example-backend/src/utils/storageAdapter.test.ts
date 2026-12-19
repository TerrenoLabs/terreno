import {describe, expect, it} from "bun:test";
import {createHmac} from "node:crypto";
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

  it("returns undefined in production even with local storage variables set", () => {
    expect(
      storageAdapterFromEnv({
        LOCAL_STORAGE_DIR: "/data/tmp/should-not-be-used",
        LOCAL_STORAGE_SIGNING_SECRET: "set-but-ignored",
        NODE_ENV: "production",
      })
    ).toBeUndefined();
  });

  it("returns undefined for a non-local NODE_ENV such as staging", () => {
    expect(storageAdapterFromEnv({NODE_ENV: "staging"})).toBeUndefined();
  });

  it("refuses the development secret when PUBLIC_API_URL is not a loopback address", () => {
    expect(() => storageAdapterFromEnv({PUBLIC_API_URL: "https://api.example.com"})).toThrow(
      "LOCAL_STORAGE_SIGNING_SECRET is required"
    );
  });

  it.each([
    "http://localhost:4000",
    "http://127.0.0.1:4000",
    "http://[::1]:4000",
    "http://api.localhost:4000",
  ])("allows the development secret on loopback %s", (url) => {
    expect(storageAdapterFromEnv({PUBLIC_API_URL: url})).toBeInstanceOf(LocalDiskStorageAdapter);
  });

  it("does not treat a lookalike host as loopback", () => {
    expect(() => storageAdapterFromEnv({PUBLIC_API_URL: "http://localhost.example.com"})).toThrow(
      "LOCAL_STORAGE_SIGNING_SECRET is required"
    );
  });

  it("signs local URLs with LOCAL_STORAGE_SIGNING_SECRET, not the built-in development secret", async () => {
    const adapter = storageAdapterFromEnv({
      LOCAL_STORAGE_DIR: "/data/tmp/terreno-example-storage-unused",
      LOCAL_STORAGE_SIGNING_SECRET: "configured-secret",
      PUBLIC_API_URL: "http://api.example.test",
    });
    const url = new URL(
      (await adapter?.getSignedUrl({action: "read", expiresInSeconds: 60, key: "k.txt"})) ?? ""
    );
    const expires = url.searchParams.get("expires") ?? "";
    const expected = createHmac("sha256", "configured-secret")
      .update(["read", "k.txt", expires, ""].join("\n"))
      .digest("hex");
    expect(url.origin).toBe("http://api.example.test");
    expect(url.searchParams.get("sig")).toBe(expected);
  });
});
