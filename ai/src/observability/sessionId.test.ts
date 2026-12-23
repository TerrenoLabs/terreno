import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {logger} from "@terreno/api";

import {normalizeSessionId} from "./sessionId";

describe("normalizeSessionId", () => {
  let warnSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn").mockImplementation(() => logger);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("trims surrounding whitespace", () => {
    expect(normalizeSessionId(" abc ")).toBe("abc");
  });

  it("keeps a 199-character id", () => {
    const id = "x".repeat(199);
    expect(normalizeSessionId(id)).toBe(id);
  });

  it("drops a 200-character id", () => {
    expect(normalizeSessionId("x".repeat(200))).toBeUndefined();
  });

  it("drops an empty or whitespace-only string", () => {
    expect(normalizeSessionId("")).toBeUndefined();
    expect(normalizeSessionId("   ")).toBeUndefined();
  });

  it("drops non-ASCII characters", () => {
    expect(normalizeSessionId("café")).toBeUndefined();
  });

  it("drops control characters inside the value", () => {
    expect(normalizeSessionId("a\nb")).toBeUndefined();
    expect(normalizeSessionId("a\tb")).toBeUndefined();
  });

  it("keeps printable ASCII including spaces, tilde and punctuation", () => {
    expect(normalizeSessionId("conv 1_~!-")).toBe("conv 1_~!-");
  });

  it("returns undefined for non-strings", () => {
    expect(normalizeSessionId(42)).toBeUndefined();
    expect(normalizeSessionId(null)).toBeUndefined();
    expect(normalizeSessionId(undefined)).toBeUndefined();
    expect(normalizeSessionId({})).toBeUndefined();
  });

  it("logs one warning for a dropped value without echoing it", () => {
    normalizeSessionId("secret-café");
    expect(warnSpy.mock.calls.length).toBe(1);
    expect(JSON.stringify(warnSpy.mock.calls[0])).not.toContain("secret-caf");
  });

  it("does not warn for a valid value", () => {
    normalizeSessionId("abc");
    expect(warnSpy.mock.calls.length).toBe(0);
  });
});
