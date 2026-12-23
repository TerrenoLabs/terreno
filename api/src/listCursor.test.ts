import {describe, expect, it} from "bun:test";
import mongoose from "mongoose";

import {
  buildCursorFilter,
  cursorSortValue,
  decodeListCursor,
  encodeListCursor,
  parseCursorSort,
} from "./listCursor";

const toCursor = (value: unknown): string =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

const expectInvalidCursor = (text: string): void => {
  let thrown: unknown;
  try {
    decodeListCursor(text);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeDefined();
  const apiError = thrown as {status: number; code: string};
  expect(apiError.status).toBe(400);
  expect(apiError.code).toBe("invalid-cursor");
};

describe("encodeListCursor / decodeListCursor", () => {
  it("round-trips an id", () => {
    const id = "507f1f77bcf86cd799439011";
    expect(decodeListCursor(encodeListCursor({id}))).toEqual({id});
  });

  it("encodes base64url JSON with exactly the keys v and id", () => {
    const cursor = encodeListCursor({id: "i3"});
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))).toEqual({
      id: "i3",
      v: 1,
    });
  });

  it("rejects text that is not base64url JSON", () => {
    expectInvalidCursor("not-base64");
  });

  it("rejects the empty string", () => {
    expectInvalidCursor("");
  });

  it("rejects base64url of non-JSON text", () => {
    expectInvalidCursor(toCursor("hello world"));
  });

  it("rejects an id that is not a string", () => {
    expectInvalidCursor(toCursor({id: {$ne: null}, v: 1}));
    expectInvalidCursor(toCursor({id: 5, v: 1}));
  });

  it("rejects a missing id", () => {
    expectInvalidCursor(toCursor({v: 1}));
  });

  it("rejects an unknown version", () => {
    expectInvalidCursor(toCursor({id: "i3", v: 2}));
  });

  it("rejects a missing version", () => {
    expectInvalidCursor(toCursor({id: "i3"}));
  });

  it("rejects any extra key", () => {
    expectInvalidCursor(toCursor({id: "i3", s: 5, v: 1}));
  });

  it("rejects JSON that is not an object", () => {
    expectInvalidCursor(toCursor([1, "i3"]));
    expectInvalidCursor(toCursor("null"));
  });
});

describe("buildCursorFilter", () => {
  it("builds the ascending range with an _id tie-break", () => {
    expect(
      buildCursorFilter({anchorId: "i3", anchorSortValue: 100, direction: 1, sortField: "calories"})
    ).toEqual({$or: [{calories: {$gt: 100}}, {_id: {$gt: "i3"}, calories: 100}]});
  });

  it("builds the descending range with an _id tie-break", () => {
    expect(
      buildCursorFilter({
        anchorId: "i3",
        anchorSortValue: 100,
        direction: -1,
        sortField: "calories",
      })
    ).toEqual({
      // Missing and null values sort lowest, so a descending walk reaches them last.
      $or: [{calories: {$lt: 100}}, {_id: {$lt: "i3"}, calories: 100}, {calories: null}],
    });
  });
});

describe("buildCursorFilter edge cases", () => {
  it("uses a plain _id range when the sort field is _id", () => {
    expect(
      buildCursorFilter({anchorId: "i3", anchorSortValue: "i3", direction: -1, sortField: "_id"})
    ).toEqual({_id: {$lt: "i3"}});
  });

  it("ascending from a null anchor: later nulls by _id, then every non-null value", () => {
    expect(
      buildCursorFilter({anchorId: "i3", anchorSortValue: null, direction: 1, sortField: "c"})
    ).toEqual({$or: [{c: {$ne: null}}, {_id: {$gt: "i3"}, c: null}]});
  });

  it("descending from a null anchor: only later nulls by _id", () => {
    expect(
      buildCursorFilter({anchorId: "i3", anchorSortValue: null, direction: -1, sortField: "c"})
    ).toEqual({_id: {$lt: "i3"}, c: null});
  });
});

describe("parseCursorSort", () => {
  it("defaults to _id ascending", () => {
    expect(parseCursorSort(undefined)).toEqual({direction: 1, field: "_id"});
  });

  it("reads a -field string as descending", () => {
    expect(parseCursorSort("-calories")).toEqual({direction: -1, field: "calories"});
  });

  it("reads a one-key object sort", () => {
    expect(parseCursorSort({created: "descending"})).toEqual({direction: -1, field: "created"});
  });

  it("treats a whitespace-only sort as _id ascending", () => {
    expect(parseCursorSort("   ")).toEqual({direction: 1, field: "_id"});
  });

  it("rejects an object sort with an unknown direction", () => {
    expect(() => parseCursorSort({created: "sideways"})).toThrow(
      expect.objectContaining({code: "cursor-sort-unsupported"})
    );
  });

  it("rejects a sort that is neither a string nor an object", () => {
    expect(() => parseCursorSort(5)).toThrow(
      expect.objectContaining({code: "cursor-sort-unsupported"})
    );
    expect(() => parseCursorSort(["calories"])).toThrow(
      expect.objectContaining({code: "cursor-sort-unsupported"})
    );
  });

  it("rejects two fields with cursor-sort-unsupported", () => {
    expect(() => parseCursorSort("name -calories")).toThrow(
      expect.objectContaining({code: "cursor-sort-unsupported"})
    );
  });
});

describe("cursorSortValue", () => {
  it("maps missing values to null and keeps a Date", () => {
    const date = new Date("2026-01-01T00:00:00.000Z");
    expect(cursorSortValue(undefined, "c")).toBeNull();
    expect(cursorSortValue(date, "c")).toBe(date);
  });

  it("keeps a Decimal128 value", () => {
    const decimal = mongoose.Types.Decimal128.fromString("1.5");
    expect(cursorSortValue(decimal, "c")).toBe(decimal);
  });

  it("rejects an object value with cursor-sort-unsupported", () => {
    expect(() => cursorSortValue({a: 1}, "c")).toThrow(
      expect.objectContaining({code: "cursor-sort-unsupported"})
    );
  });
});
