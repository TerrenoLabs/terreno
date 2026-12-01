import {describe, expect, it} from "bun:test";
import {act, renderHook, waitFor} from "@testing-library/react-native";
import type {AdminRequestArgs} from "../../adminRequest";
import {runId, useHarnessRuns} from "./useHarnessRuns";

const makeRequest = (data: unknown) => {
  const calls: AdminRequestArgs[] = [];
  const request = async (args: AdminRequestArgs): Promise<unknown> => {
    calls.push(args);
    return args.method === "GET" ? data : {_id: "t1", status: "pending"};
  };
  return {calls, request};
};

describe("useHarnessRuns", () => {
  it("reads a bare array response and reports no more pages", async () => {
    const {request} = makeRequest([{_id: "t1", name: "a", status: "running"}]);
    const {result} = renderHook(() => useHarnessRuns({baseUrl: "/harness", request}));
    await waitFor(() => {
      expect(result.current.runs).toHaveLength(1);
    });
    expect(result.current.hasMore).toBe(false);
  });

  it("sends a result only when completing, never with retry or abort", async () => {
    const {calls, request} = makeRequest({data: [], more: true});
    const {result} = renderHook(() =>
      useHarnessRuns({baseUrl: "/harness/", request, status: "interrupted"})
    );
    await waitFor(() => {
      expect(result.current.hasMore).toBe(true);
    });
    expect(calls[0]?.url).toBe("/harness/tasks?limit=100&sort=-created&status=interrupted");

    await act(async () => {
      await result.current.resolve({action: "retry", id: "t1", reason: "r", result: {x: 1}});
      await result.current.resolve({action: "complete", id: "t1", reason: "r", result: {x: 1}});
    });
    const posts = calls.filter(({method}) => method === "POST");
    expect(posts.map(({body}) => body)).toEqual([
      {action: "retry", reason: "r"},
      {action: "complete", reason: "r", result: {x: 1}},
    ]);
  });

  it("prefers id over _id and falls back to an empty string", () => {
    expect(runId({_id: "a", id: "b", name: "n", status: "s"})).toBe("b");
    expect(runId({_id: "a", name: "n", status: "s"})).toBe("a");
    expect(runId({name: "n", status: "s"})).toBe("");
  });
});
