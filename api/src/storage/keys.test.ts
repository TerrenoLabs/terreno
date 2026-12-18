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
    ["/etc/passwd", "/etc/passwd"],
    ["parent traversal with a backslash", "a\\..\\b"],
    ["a Windows drive path", "C:\\Windows\\win.ini"],
    ["a leading parent segment", "../a"],
    ["a trailing parent segment", "a/.."],
    ["an empty segment", "a//b"],
    ["a double trailing slash", "a//"],
    ["a dot segment", "a/./b"],
    ["a leading dot segment", "./a"],
    ["a lone dot", "."],
    ["a lone slash", "/"],
    ["a newline", "a\nb"],
    ["a carriage return", "a\rb"],
    ["a tab", "a\tb"],
    ["a C0 control character", "a\u0001b"],
    ["DEL", "a\u007fb"],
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

  // Keys are never URL-decoded or Unicode-normalized, so these are literal, contained names.
  const literalKeys: Array<[string, string]> = [
    ["percent-encoded traversal", "%2e%2e%2f"],
    ["fullwidth dots", "\uff0e\uff0e/x"],
    ["a two-dot leader", "\u2025/x"],
    ["a dot-prefixed name", "a/.hidden"],
    ["a name of three dots", "a/..."],
    ["a forward-slash drive letter", "C:/x"],
  ];

  for (const [name, key] of literalKeys) {
    it(`accepts ${name} as a literal name`, () => {
      expect(() => assertValidStorageKey(key)).not.toThrow();
    });
  }

  it("does not echo the key in its error", () => {
    expect(() => assertValidStorageKey("../secret-name")).toThrow(/^Invalid storage key$/);
  });

  it("accepts a 1,024 character key", () => {
    expect(() => assertValidStorageKey("a".repeat(1024))).not.toThrow();
  });
});
