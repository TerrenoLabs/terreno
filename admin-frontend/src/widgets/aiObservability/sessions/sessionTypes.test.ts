import {describe, expect, it} from "bun:test";
import {
  formatSessionCost,
  formatSessionDuration,
  formatSessionStarted,
  formatSessionTokens,
  unwrapSessionList,
} from "./sessionTypes";

describe("sessionTypes", () => {
  it("unwraps a paged envelope, a nested envelope and junk", () => {
    const page = {data: [{id: "a"}], limit: 5, more: true, page: 2, total: 11};
    expect(unwrapSessionList(page)).toEqual(page as never);
    expect(unwrapSessionList({data: page}).total).toBe(11);
    expect(unwrapSessionList(undefined).data).toEqual([]);
    expect(unwrapSessionList({data: [{id: "a"}]}).total).toBe(1);
  });

  it("formats durations", () => {
    expect(formatSessionDuration(5000)).toBe("5s");
    expect(formatSessionDuration(90_000)).toBe("1m 30s");
    expect(formatSessionDuration(3_900_000)).toBe("1h 5m");
  });

  it("never renders a null cost as $0", () => {
    expect(formatSessionCost(null)).toBe("tokens only");
    expect(formatSessionCost(1.5)).toBe("$1.50");
  });

  it("formats tokens and start times", () => {
    expect(formatSessionTokens(1234)).toBe("1,234");
    expect(formatSessionStarted("nope")).toBe("—");
    expect(formatSessionStarted("2026-09-01T12:00:00.000Z")).not.toBe("—");
  });
});
