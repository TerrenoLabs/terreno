import {afterEach, describe, expect, it} from "bun:test";
import {
  createRequestId,
  type RequestFailure,
  reportRequestFailure,
  setRequestFailureReporter,
} from "./requestFailureReporter";

const failure: RequestFailure = {
  message: "HTTP 500",
  method: "GET",
  requestId: "r1",
  status: 500,
  url: "/todos",
};

describe("request failure reporter", () => {
  afterEach(() => setRequestFailureReporter(undefined));

  it("hands a failure to the registered listener", () => {
    const seen: RequestFailure[] = [];
    setRequestFailureReporter((next) => seen.push(next));
    reportRequestFailure(failure);
    expect(seen).toEqual([failure]);
  });

  it("does nothing once the listener is removed", () => {
    const seen: RequestFailure[] = [];
    setRequestFailureReporter((next) => seen.push(next));
    setRequestFailureReporter(undefined);
    reportRequestFailure(failure);
    expect(seen).toHaveLength(0);
  });

  it("never throws when the listener does", () => {
    setRequestFailureReporter(() => {
      throw new Error("bridge down");
    });
    expect(() => reportRequestFailure(failure)).not.toThrow();
  });
});

describe("createRequestId", () => {
  it("uses crypto.randomUUID when present", () => {
    expect(createRequestId()).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("falls back to a v4-shaped id without crypto.randomUUID", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Object.defineProperty(globalThis, "crypto", {configurable: true, value: {}});
    try {
      expect(createRequestId()).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
    } finally {
      if (original) {
        Object.defineProperty(globalThis, "crypto", original);
      }
    }
  });
});
