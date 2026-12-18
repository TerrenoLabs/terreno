// Runs in its own process: it wraps `node:crypto` with `mock.module`, which would leak into the
// shared storage suites.
import {afterAll, beforeAll, beforeEach, describe, expect, it, mock} from "bun:test";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";

import type {LocalDiskStorageAdapter as LocalDiskStorageAdapterType} from "../storage/localDiskAdapter";

describe("LocalDiskStorageAdapter signature comparison", () => {
  const actualCrypto = require("node:crypto") as typeof import("node:crypto");
  const timingSafeEqual = mock(actualCrypto.timingSafeEqual);
  let LocalDiskStorageAdapter: typeof LocalDiskStorageAdapterType;
  let rootDir: string;

  beforeAll(async () => {
    mock.module("node:crypto", () => ({...actualCrypto, timingSafeEqual}));
    ({LocalDiskStorageAdapter} = await import("../storage/localDiskAdapter.js"));
    rootDir = await mkdtemp(path.join(tmpdir(), "terreno-timing-safe-"));
  });

  afterAll(async () => {
    await rm(rootDir, {force: true, recursive: true});
  });

  beforeEach(() => {
    timingSafeEqual.mockClear();
  });

  const signedParams = async (): Promise<{expires: string; sig: string}> => {
    const adapter = new LocalDiskStorageAdapter({
      publicBaseUrl: "https://api.example.test",
      rootDir,
      signingSecret: "test-signing-secret",
    });
    const url = new URL(
      await adapter.getSignedUrl({action: "read", expiresInSeconds: 60, key: "k.txt"})
    );
    return {
      expires: url.searchParams.get("expires") as string,
      sig: url.searchParams.get("sig") as string,
    };
  };

  const verify = (sig: string, expires: string): boolean =>
    new LocalDiskStorageAdapter({
      publicBaseUrl: "https://api.example.test",
      rootDir,
      signingSecret: "test-signing-secret",
    }).verifySignedUrl({action: "read", expires, key: "k.txt", sig});

  it("compares a valid signature with timingSafeEqual", async () => {
    const {expires, sig} = await signedParams();
    expect(verify(sig, expires)).toBe(true);
    expect(timingSafeEqual).toHaveBeenCalledTimes(1);
  });

  it("compares a wrong signature of the same length with timingSafeEqual", async () => {
    const {expires, sig} = await signedParams();
    const wrong = `${sig.slice(0, -1)}${sig.endsWith("0") ? "1" : "0"}`;
    expect(verify(wrong, expires)).toBe(false);
    expect(timingSafeEqual).toHaveBeenCalledTimes(1);
  });

  it("refuses a malformed signature before any comparison", async () => {
    const {expires} = await signedParams();
    expect(verify("not-hex", expires)).toBe(false);
    expect(timingSafeEqual).not.toHaveBeenCalled();
  });
});
