import {describe, expect, it} from "bun:test";

import {assertValidStorageKey} from "./keys";

describe("assertValidStorageKey", () => {
  const invalidKeys: Array<[string, string]> = [
    ["empty", ""],
    ["absolute", "/abs"],
    ["parent traversal", "a/../b"],
    ["backslash", "a\\b"],
    ["NUL byte", "a\u0000b"],
    ["1,025 characters", "a".repeat(1025)],
  ];

  for (const [name, key] of invalidKeys) {
    it(`rejects ${name}`, () => {
      expect(() => assertValidStorageKey(key)).toThrow("Invalid storage key");
    });
  }

  it("accepts a nested key", () => {
    expect(() => assertValidStorageKey("uploads/u1/f1")).not.toThrow();
  });

  it("accepts a folder marker key", () => {
    expect(() => assertValidStorageKey("a/empty/")).not.toThrow();
  });

  it("accepts a 1,024 character key", () => {
    expect(() => assertValidStorageKey("a".repeat(1024))).not.toThrow();
  });
});
