import {describe, expect, it} from "bun:test";

import {parseDuration} from "../duration";

describe("parseDuration", () => {
  it("parses each unit to milliseconds", (): void => {
    expect(parseDuration("250ms")).toBe(250);
    expect(parseDuration("10s")).toBe(10_000);
    expect(parseDuration("1m")).toBe(60_000);
    expect(parseDuration("2h")).toBe(7_200_000);
    expect(parseDuration("1d")).toBe(86_400_000);
  });

  it("passes a number through as milliseconds", (): void => {
    expect(parseDuration(500)).toBe(500);
  });

  it("rejects an unknown unit", (): void => {
    expect(() => parseDuration("10x" as never)).toThrow("Invalid duration");
  });

  it("rejects an empty string", (): void => {
    expect(() => parseDuration("" as never)).toThrow("Invalid duration");
  });

  it("rejects a negative number", (): void => {
    expect(() => parseDuration(-1)).toThrow("Invalid duration");
  });

  it("rejects a string without a unit or with a sign", (): void => {
    expect(() => parseDuration("10" as never)).toThrow("Invalid duration");
    expect(() => parseDuration("-5s" as never)).toThrow("Invalid duration");
  });
});
