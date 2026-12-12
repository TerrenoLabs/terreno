import {describe, expect, it} from "bun:test";
import mongoose from "mongoose";

import {APIError} from "../errors";
import {syncErrorFields, syncLogId, syncUnexpectedErrorFields, withErrorRef} from "./syncLog";

/** The kind `syncErrorFields` logs for `error`. */
const syncErrorKind = (error: unknown): string => syncErrorFields(error).errorKind;

/** An id-shaped string that is personal and clinical text. */
const ID_SHAPED_PHI = "jane-doe_dob-1990-01-02_mdd";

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

describe("syncErrorFields", () => {
  it("adds a Mongo error's numeric code and its allowlisted code name, never its text", () => {
    const error = new mongoose.mongo.MongoServerError({
      code: 112,
      codeName: "WriteConflict",
      errmsg: `Write conflict on ${ID_SHAPED_PHI}`,
    });
    const fields = syncErrorFields(error);
    expect(fields).toEqual({code: 112, codeName: "WriteConflict", errorKind: "MongoServerError"});
    expect(JSON.stringify(fields)).not.toContain(ID_SHAPED_PHI);
  });

  it("drops a code name outside the allowlist and a code that is not a number", () => {
    const unlisted = new mongoose.mongo.MongoServerError({
      code: 2,
      codeName: ID_SHAPED_PHI,
      errmsg: "bad",
    });
    expect(syncErrorFields(unlisted)).toEqual({code: 2, errorKind: "MongoServerError"});
    const textCode = Object.assign(new Error("x"), {code: ID_SHAPED_PHI});
    expect(syncErrorFields(textCode)).toEqual({errorKind: "Error"});
  });

  it("reads the code of the Mongo error an APIError wraps, keeping the APIError's kind", () => {
    const wrapped = new APIError({
      cause: new mongoose.mongo.MongoServerError({
        code: 10107,
        codeName: "NotWritablePrimary",
        errmsg: ID_SHAPED_PHI,
      }),
      status: 500,
      title: ID_SHAPED_PHI,
    });
    expect(syncErrorFields(wrapped)).toEqual({
      code: 10107,
      codeName: "NotWritablePrimary",
      errorKind: "APIError:500",
    });
  });

  it("is the bare kind for an error without a code", () => {
    expect(syncErrorFields(new TypeError("Jane Doe"))).toEqual({errorKind: "TypeError"});
  });
});

describe("syncLogId", () => {
  it("keeps a client id that is an ObjectId or a UUID", () => {
    expect(syncLogId("6b17988f1c78fe8e58d0b0d7")).toBe("6b17988f1c78fe8e58d0b0d7");
    expect(syncLogId("0f8fad5b-d9cb-469f-a165-70867728950e")).toBe(
      "0f8fad5b-d9cb-469f-a165-70867728950e"
    );
  });

  it("logs any other client id as a stable keyed hash, so id-shaped text never reaches a log", () => {
    const logged = syncLogId(ID_SHAPED_PHI);
    expect(logged).toMatch(/^h:[0-9a-f]{12}$/);
    expect(logged).toBe(syncLogId(ID_SHAPED_PHI));
    expect(logged).not.toBe(syncLogId(`${ID_SHAPED_PHI}x`));
    expect(syncLogId("m-123_abc")).toMatch(/^h:[0-9a-f]{12}$/);
  });

  it("replaces free text a client sent as an id", () => {
    expect(syncLogId("Jane Doe has depression")).toMatch(/^h:[0-9a-f]{12}$/);
    expect(syncLogId(42)).toBe("[not-an-id]");
  });
});

describe("syncUnexpectedErrorFields", () => {
  it("adds a fresh UUID errorRef to the failure's log fields, never its text", () => {
    const error = new mongoose.mongo.MongoServerError({
      code: 11000,
      codeName: "DuplicateKey",
      errmsg: ID_SHAPED_PHI,
    });
    const first = syncUnexpectedErrorFields(error);
    const second = syncUnexpectedErrorFields(error);
    expect(first).toEqual({
      code: 11000,
      codeName: "DuplicateKey",
      errorKind: "MongoServerError",
      errorRef: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      ),
    });
    expect(second.errorRef).not.toBe(first.errorRef);
    expect(JSON.stringify(first)).not.toContain(ID_SHAPED_PHI);
  });

  it("carries only the kind and a ref for a thrown non-error", () => {
    const fields = syncUnexpectedErrorFields("Jane Doe");
    expect(Object.keys(fields).sort()).toEqual(["errorKind", "errorRef"]);
    expect(fields.errorKind).toBe("string");
  });
});

describe("withErrorRef", () => {
  it("appends the failure's log ref to a nack message", () => {
    expect(withErrorRef("Mutation failed", "abc-123")).toBe("Mutation failed (ref abc-123)");
  });
});
