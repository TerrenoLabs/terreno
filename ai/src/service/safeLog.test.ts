import {describe, expect, it, spyOn} from "bun:test";

import {APIError, logger} from "@terreno/api";

import {aiLog, fileLogRef, logFailureRef} from "./safeLog";

/** The `errorName` `logFailureRef` logs for `error`. */
const safeErrorName = (error: unknown): unknown => {
  const warn = spyOn(logger, "warn");
  try {
    logFailureRef({error, level: "warn", message: "probe"});
    return (warn.mock.calls[0]?.[1] as {errorName?: unknown} | undefined)?.errorName;
  } finally {
    warn.mockRestore();
  }
};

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

  it("never lets an error name carry text", () => {
    const named = new Error("x");
    named.name = "Patient Jane Doe panic attacks";
    expect(safeErrorName(named)).toBe("Error");
  });

  it("names an APIError by its class, never by a code or title a host chose", () => {
    expect(safeErrorName(new APIError({status: 400, title: "Patient Jane Doe"}))).toBe("APIError");
  });

  it("refuses an error object or a content key in a log context at compile time", () => {
    const error = new Error("Patient Jane Doe");
    // @ts-expect-error An error object is not a log value.
    aiLog.debug("probe", {failure: error});
    // @ts-expect-error `error` names an error, whatever its value.
    aiLog.debug("probe", {error: "TypeError"});
    // @ts-expect-error `prompt` names content.
    aiLog.debug("probe", {prompt: "hi"});
    aiLog.debug("probe", {count: 1, historyId: "h1"});
    expect(true).toBe(true);
  });
});
