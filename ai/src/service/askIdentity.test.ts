import {describe, expect, it} from "bun:test";

import {askIdentityFrame, askIdentityOf, isSameAsk} from "./askIdentity";

describe("askIdentity", () => {
  it("writes the asking turn on the wire only when the server knows it", () => {
    expect(askIdentityFrame({historyId: "h", toolCallId: "c", turnTaskId: "t"})).toEqual({
      toolCallId: "c",
      turnTaskId: "t",
    });
    expect(askIdentityFrame({historyId: "h", toolCallId: "c", turnTaskId: undefined})).toEqual({
      toolCallId: "c",
    });
    expect(askIdentityOf({historyId: "h", toolCallId: "c", turnTaskId: null})).toEqual({
      historyId: "h",
      toolCallId: "c",
      turnTaskId: undefined,
    });
  });

  it("matches the same call, and the same turn whenever both sides name one", () => {
    expect(
      isSameAsk({toolCallId: "c", turnTaskId: "t1"}, {toolCallId: "c", turnTaskId: "t1"})
    ).toBe(true);
    expect(isSameAsk({toolCallId: "c", turnTaskId: "t1"}, {toolCallId: "c"})).toBe(true);
    expect(isSameAsk({toolCallId: "c"}, {toolCallId: "c", turnTaskId: "t2"})).toBe(true);
    expect(
      isSameAsk({toolCallId: "c", turnTaskId: "t1"}, {toolCallId: "c", turnTaskId: "t2"})
    ).toBe(false);
    expect(
      isSameAsk({toolCallId: "c", turnTaskId: "t1"}, {toolCallId: "d", turnTaskId: "t1"})
    ).toBe(false);
  });
});
