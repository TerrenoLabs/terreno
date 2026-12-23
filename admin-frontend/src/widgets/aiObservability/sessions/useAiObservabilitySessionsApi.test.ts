import {afterEach, describe, expect, it} from "bun:test";
import {renderHook} from "@testing-library/react-native";
import {
  type CapturedObservabilityRequest,
  flushObservabilityRequests,
  ObservabilityTestProvider,
  stubObservabilityFetch,
} from "../../../testing/observabilityTestUtils";
import {useAiObservabilitySessionsApi} from "./useAiObservabilitySessionsApi";

let restoreFetch: () => void = () => undefined;

const stub = (): CapturedObservabilityRequest[] => {
  const {calls, restore} = stubObservabilityFetch(() => ({
    body: {data: [], limit: 20, more: false, page: 1, total: 0},
  }));
  restoreFetch = restore;
  return calls;
};

afterEach(() => {
  restoreFetch();
});

describe("useAiObservabilitySessionsApi", () => {
  it("requests the sessions route with every filter as a query parameter", async () => {
    const calls = stub();
    const {result} = renderHook(
      () =>
        useAiObservabilitySessionsApi().useListQuery({
          from: " 2026-01-01 ",
          page: 2,
          sessionId: " conv-1 ",
          sort: "-traceCount",
          to: "2026-01-02",
          userId: " user-1 ",
        }),
      {wrapper: ObservabilityTestProvider}
    );
    await flushObservabilityRequests();

    const url = new URL(calls[0]?.url ?? "", "http://localhost");
    expect(calls[0]?.method).toBe("GET");
    expect(url.pathname).toBe("/ai/observability/sessions");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      from: "2026-01-01",
      limit: "20",
      page: "2",
      q: "conv-1",
      sort: "-traceCount",
      to: "2026-01-02",
      userId: "user-1",
    });
    expect(result.current.data).toEqual({data: [], limit: 20, more: false, page: 1, total: 0});
  });

  it("omits blank filters and sends only paging by default", async () => {
    const calls = stub();
    renderHook(
      () =>
        useAiObservabilitySessionsApi().useListQuery({
          from: "",
          sessionId: "  ",
          to: "",
          userId: "",
        }),
      {wrapper: ObservabilityTestProvider}
    );
    await flushObservabilityRequests();

    const url = new URL(calls[0]?.url ?? "", "http://localhost");
    expect(Object.fromEntries(url.searchParams)).toEqual({limit: "20", page: "1"});
  });
});
