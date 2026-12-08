import {describe, expect, it} from "bun:test";

import {fileLogRef, safeErrorName} from "./safeLog";

describe("safeLog", () => {
  it("names a stored file by a stable reference that holds neither the key nor the filename", () => {
    const key = "uploads/6b17988f1c78fe8e58d0b0d7/1700000000-panic-attacks.pdf";
    const ref = fileLogRef(key);
    expect(ref).toMatch(/^[0-9a-f]{12}$/);
    expect(ref).toBe(fileLogRef(key));
    expect(ref).not.toBe(fileLogRef(`${key}x`));
  });

  it("keeps only the kind of a failure", () => {
    expect(safeErrorName(new TypeError("No such object: uploads/u/name.pdf"))).toBe("TypeError");
    expect(safeErrorName("uploads/u/name.pdf")).toBe("string");
  });
});
