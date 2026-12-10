import {describe, expect, it} from "bun:test";
import {toIoFields} from "./ioFields";

// Mirrors the limits in ioFields.ts.
const IO_FIELDS_MAX_DEPTH = 6;
const IO_FIELDS_MAX_NODES = 400;

describe("toIoFields", () => {
  it("turns an object into labelled value fields", () => {
    expect(toIoFields({count: 2, name: "Ada", ok: true, value: null})).toEqual({
      entries: [
        {key: "count", node: {kind: "value", text: "2"}},
        {key: "name", node: {kind: "value", text: "Ada"}},
        {key: "ok", node: {kind: "value", text: "true"}},
        {key: "value", node: {kind: "value", text: "null"}},
      ],
      kind: "object",
    });
  });

  it("keeps nesting for objects inside arrays inside objects", () => {
    expect(toIoFields({messages: [{content: "hi", role: "user"}], tags: []})).toEqual({
      entries: [
        {
          key: "messages",
          node: {
            items: [
              {
                entries: [
                  {key: "content", node: {kind: "value", text: "hi"}},
                  {key: "role", node: {kind: "value", text: "user"}},
                ],
                kind: "object",
              },
            ],
            kind: "array",
          },
        },
        {key: "tags", node: {items: [], kind: "array"}},
      ],
      kind: "object",
    });
  });

  it("parses a string that holds a JSON object or array", () => {
    expect(toIoFields(' {"a": "b"} ')).toEqual({
      entries: [{key: "a", node: {kind: "value", text: "b"}}],
      kind: "object",
    });
    expect(toIoFields("[1]")).toEqual({items: [{kind: "value", text: "1"}], kind: "array"});
  });

  it("marks an empty string value so it is not blank", () => {
    expect(toIoFields({note: ""})).toEqual({
      entries: [{key: "note", node: {kind: "value", text: '""'}}],
      kind: "object",
    });
  });

  it("falls back to JSON for plain text, primitives, empty values and invalid JSON", () => {
    expect(toIoFields("Summarize this")).toBeUndefined();
    expect(toIoFields("{not json}")).toBeUndefined();
    expect(toIoFields(42)).toBeUndefined();
    expect(toIoFields(undefined)).toBeUndefined();
    expect(toIoFields(null)).toBeUndefined();
    expect(toIoFields({})).toBeUndefined();
    expect(toIoFields([])).toBeUndefined();
  });

  it("falls back to JSON when the value is too deep", () => {
    let deep: unknown = "leaf";
    for (let level = 0; level <= IO_FIELDS_MAX_DEPTH; level += 1) {
      deep = {next: deep};
    }
    expect(toIoFields(deep)).toBeUndefined();
  });

  it("falls back to JSON when the value has too many nodes", () => {
    const many = Array.from({length: IO_FIELDS_MAX_NODES}, (_, index) => index);
    expect(toIoFields(many)).toBeUndefined();
    expect(toIoFields(many.slice(1))).toBeDefined();
  });

  it("falls back to JSON for values JSON cannot hold", () => {
    expect(toIoFields({big: BigInt(1)})).toBeUndefined();
    expect(toIoFields({fn: () => undefined})).toBeUndefined();
  });
});
