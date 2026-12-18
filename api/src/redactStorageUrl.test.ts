import {describe, expect, it} from "bun:test";

import {redactSensitiveRequestUrl} from "./expressServer";

describe("redactSensitiveRequestUrl signed storage and outbox params", () => {
  it("redacts sig and to", () => {
    const out = redactSensitiveRequestUrl(
      "/storage/a/b?action=read&expires=1&sig=abc123&to=x@y.test"
    );
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("x@y.test");
    expect(out).toContain("action=read");
  });
});
