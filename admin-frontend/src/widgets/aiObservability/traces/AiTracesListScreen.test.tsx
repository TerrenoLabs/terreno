import {afterEach, beforeEach, describe, expect, it, type Mock, spyOn} from "bun:test";
import * as expoRouter from "expo-router";
import React from "react";
import {renderWithTheme} from "../../../../../ui/src/test-utils";
import {
  type CapturedObservabilityRequest,
  flushObservabilityRequests,
  ObservabilityTestProvider,
  stubObservabilityFetch,
} from "../../../testing/observabilityTestUtils";
import type {AdminConfigResponse} from "../../../types";
import {AiTracesScreenWidget} from "./AiTracesListScreen";

const TRACES_PATH = "/ai/observability/traces";
const emptyConfig: AdminConfigResponse = {customScreens: [], models: [], scripts: []};
let searchParams: Mock<() => Record<string, string | string[]>>;
let restoreFetch: () => void = () => undefined;
let calls: CapturedObservabilityRequest[] = [];

const listCalls = (): CapturedObservabilityRequest[] =>
  calls.filter((call) => (call.url.split("?")[0] ?? "").endsWith(TRACES_PATH));

const renderScreen = async (
  params: Record<string, string | string[]>
): Promise<ReturnType<typeof renderWithTheme>> => {
  searchParams = spyOn(expoRouter, "useLocalSearchParams").mockImplementation(
    () => params
  ) as unknown as Mock<() => Record<string, string | string[]>>;
  const stub = stubObservabilityFetch((request) => {
    if ((request.url.split("?")[0] ?? "").endsWith(TRACES_PATH)) {
      return {body: {data: [], limit: 20, more: false, page: 1, total: 0}};
    }
    return {body: {data: []}};
  });
  calls = stub.calls;
  restoreFetch = stub.restore;
  const view = renderWithTheme(
    <ObservabilityTestProvider>
      <AiTracesScreenWidget config={emptyConfig} routeBase="/admin" screenName="ai-traces" />
    </ObservabilityTestProvider>
  );
  await flushObservabilityRequests();
  return view;
};

describe("AiTracesScreenWidget sessionId param", () => {
  beforeEach(() => {
    calls = [];
  });

  afterEach(() => {
    restoreFetch();
    searchParams.mockRestore();
  });

  it("requests the traces list with the sessionId from the screen param", async () => {
    await renderScreen({sessionId: "s1"});
    const first = listCalls()[0];
    expect(first).toBeDefined();
    expect(new URLSearchParams(first?.url.split("?")[1] ?? "").get("sessionId")).toBe("s1");
    for (const call of listCalls()) {
      expect(new URLSearchParams(call.url.split("?")[1] ?? "").get("sessionId")).toBe("s1");
    }
  });

  it("shows the param session id in the filter", async () => {
    const view = await renderScreen({sessionId: "s1"});
    expect(view.getAllByDisplayValue("s1").length).toBeGreaterThan(0);
  });

  it("sends no sessionId filter when the param is absent", async () => {
    await renderScreen({});
    expect(listCalls().length).toBeGreaterThan(0);
    for (const call of listCalls()) {
      expect(new URLSearchParams(call.url.split("?")[1] ?? "").has("sessionId")).toBe(false);
    }
  });
});
