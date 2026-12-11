import {describe, expect, it} from "bun:test";

import {APIError} from "../errors";
import {syncErrorKind, syncLogId} from "./syncLog";

describe("syncErrorKind", () => {
  it("names a built-in kind and never the error's text", () => {
    expect(syncErrorKind(new TypeError("Patient Jane Doe"))).toBe("TypeError");
  });

  it("logs a custom name as Error, since a host can set a name to any text", () => {
    const named = new Error("denied");
    named.name = "JaneDoeLookupError";
    expect(syncErrorKind(named)).toBe("Error");
  });

  it("logs an APIError by its status, not its title", () => {
    expect(syncErrorKind(new APIError({status: 409, title: "Jane Doe conflict"}))).toBe(
      "APIError:409"
    );
  });

  it("logs a thrown non-error by its type", () => {
    expect(syncErrorKind("Jane Doe")).toBe("string");
  });
});

describe("syncLogId", () => {
  it("keeps an id-shaped mutation id", () => {
    expect(syncLogId("m-123_abc")).toBe("m-123_abc");
  });

  it("replaces free text a client sent as an id", () => {
    expect(syncLogId("Jane Doe has depression")).toBe("[not-an-id]");
    expect(syncLogId(42)).toBe("[not-an-id]");
  });
});
