import {afterEach, beforeEach, describe, expect, it, type Mock, spyOn} from "bun:test";
import {act, fireEvent} from "@testing-library/react-native";
import * as expoRouter from "expo-router";
import React from "react";
import {renderWithTheme} from "../../../../../ui/src/test-utils";
import {
  flushObservabilityRequests,
  ObservabilityTestProvider,
  stubObservabilityFetch,
} from "../../../testing/observabilityTestUtils";
import type {AdminConfigResponse} from "../../../types";
import {AiTraceDetailScreenWidget} from "./AiTraceDetailScreen";

const TRACE_ID = "trace-1";
const emptyConfig: AdminConfigResponse = {customScreens: [], models: [], scripts: []};
let routerReplace: Mock<(href: unknown) => void>;
let searchParams: Mock<() => Record<string, string>>;
let restoreFetch: () => void = () => undefined;

const traceDetail = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  flaggedForDataset: false,
  id: TRACE_ID,
  name: "summarize",
  prompts: [],
  scoreCount: 0,
  scores: [],
  sensitive: false,
  spanCount: 0,
  spans: [],
  startedAt: "2026-09-01T12:00:00.000Z",
  status: "ok",
  ...overrides,
});

const renderScreen = async (
  detail: Record<string, unknown>
): Promise<ReturnType<typeof renderWithTheme>> => {
  restoreFetch = stubObservabilityFetch(() => ({body: {data: detail}})).restore;
  const view = renderWithTheme(
    <ObservabilityTestProvider>
      <AiTraceDetailScreenWidget
        config={emptyConfig}
        routeBase="/admin"
        screenName="ai-trace-detail"
      />
    </ObservabilityTestProvider>
  );
  await flushObservabilityRequests();
  return view;
};

describe("AiTraceDetailScreenWidget session link", () => {
  beforeEach(() => {
    // Sibling suites mock expo-router with a router lacking replace; spyOn needs the property.
    const routerShim = expoRouter.router as unknown as {replace?: unknown};
    if (typeof routerShim.replace !== "function") {
      routerShim.replace = (): void => undefined;
    }
    routerReplace = spyOn(expoRouter.router, "replace").mockImplementation(
      () => undefined
    ) as unknown as Mock<(href: unknown) => void>;
    searchParams = spyOn(expoRouter, "useLocalSearchParams").mockImplementation(() => ({
      id: TRACE_ID,
    })) as unknown as Mock<() => Record<string, string>>;
  });

  afterEach(() => {
    restoreFetch();
    routerReplace.mockRestore();
    searchParams.mockRestore();
  });

  it("links the session id to the session timeline", async () => {
    const view = await renderScreen(traceDetail({sessionId: "conv a/b"}));
    await act(async () => {
      fireEvent.press(view.getByTestId("ai-trace-detail-session-link"));
      await Promise.resolve();
    });
    expect(routerReplace).toHaveBeenCalledWith("/admin/ai-session-detail?id=conv%20a%2Fb");
  });

  it("shows the session id in the link", async () => {
    const view = await renderScreen(traceDetail({sessionId: "s1"}));
    expect(view.getByTestId("ai-trace-detail-session-link")).toHaveTextContent("s1", {
      exact: false,
    });
  });

  it("shows no link and no session label when the trace has no session", async () => {
    const view = await renderScreen(traceDetail());
    expect(view.queryByTestId("ai-trace-detail-session-link")).toBeNull();
    expect(view.queryByText(/session/i)).toBeNull();
  });
});
