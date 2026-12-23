import {afterEach, beforeEach, describe, expect, it, type Mock} from "bun:test";
import {act, fireEvent} from "@testing-library/react-native";
import {router} from "expo-router";
import React from "react";
import {renderWithTheme} from "../../../../../ui/src/test-utils";
import {
  type CapturedObservabilityRequest,
  flushObservabilityRequests,
  ObservabilityTestProvider,
  stubObservabilityFetch,
} from "../../../testing/observabilityTestUtils";
import type {AdminConfigResponse} from "../../../types";
import {AiSessionsScreenWidget} from "./AiSessionsListScreen";

const SESSIONS_PATH = "/ai/observability/sessions";
const OPEN_ID = "conv a/b";
const emptyConfig: AdminConfigResponse = {customScreens: [], models: [], scripts: []};
const routerPush = router.push as unknown as Mock<(href: string) => void>;

const sessionRow = {
  durationMs: 90_000,
  errorCount: 0,
  firstTraceAt: "2026-09-01T12:00:00.000Z",
  id: OPEN_ID,
  lastTraceAt: "2026-09-01T12:01:30.000Z",
  scoreCount: 0,
  traceCount: 4,
  usage: {costUsd: 1.5, inputTokens: 1000, outputTokens: 234, totalTokens: 1234},
  userIds: ["user-1"],
};

const isSessionsRequest = (request: CapturedObservabilityRequest): boolean =>
  request.url.split("?")[0]?.endsWith(SESSIONS_PATH) ?? false;

const queryOf = (request: CapturedObservabilityRequest | undefined): URLSearchParams =>
  new URLSearchParams(request?.url.split("?")[1] ?? "");

interface SessionsStub {
  sessionCalls: () => CapturedObservabilityRequest[];
}

let restoreFetch: () => void = () => undefined;

const stubSessions = ({
  rows = [sessionRow],
  status = 200,
}: {
  rows?: unknown[];
  status?: number;
} = {}): SessionsStub => {
  const {calls, restore} = stubObservabilityFetch((request) => {
    if (!isSessionsRequest(request)) {
      return {body: {data: {}}};
    }
    if (status !== 200) {
      return {body: {title: "Server error"}, status};
    }
    return {body: {data: rows, limit: 20, more: false, page: 1, total: rows.length}};
  });
  restoreFetch = restore;
  return {sessionCalls: () => calls.filter(isSessionsRequest)};
};

const renderScreen = async (routeBase?: string): Promise<ReturnType<typeof renderWithTheme>> => {
  const view = renderWithTheme(
    <ObservabilityTestProvider>
      <AiSessionsScreenWidget config={emptyConfig} routeBase={routeBase} screenName="ai-sessions" />
    </ObservabilityTestProvider>
  );
  await flushObservabilityRequests();
  return view;
};

const typeAndSettle = async (
  view: ReturnType<typeof renderWithTheme>,
  testID: string,
  text: string
): Promise<void> => {
  await act(async () => {
    fireEvent.changeText(view.getByTestId(testID), text);
    await Promise.resolve();
  });
  await flushObservabilityRequests();
};

const pressAndSettle = async (
  view: ReturnType<typeof renderWithTheme>,
  testID: string
): Promise<void> => {
  await act(async () => {
    fireEvent.press(view.getByTestId(testID));
    await Promise.resolve();
  });
  await flushObservabilityRequests();
};

describe("AiSessionsScreenWidget", () => {
  beforeEach(() => {
    routerPush.mockClear();
  });

  afterEach(() => {
    restoreFetch();
  });

  it("lists sessions from the first page of the sessions route", async () => {
    const stub = stubSessions();
    const view = await renderScreen("/admin");
    const query = queryOf(stub.sessionCalls()[0]);
    expect(query.get("page")).toBe("1");
    expect(query.get("limit")).toBe("20");
    expect(view.getByTestId(`ai-sessions-row-${OPEN_ID}`)).toBeTruthy();
    expect(view.getByText("$1.50")).toBeTruthy();
    expect(view.getByTestId("ai-sessions-pagination")).toHaveTextContent("1 session");
  });

  it("shows the empty state when the route returns no sessions", async () => {
    stubSessions({rows: []});
    const view = await renderScreen("/admin");
    expect(view.getByText("No sessions in this time range")).toBeTruthy();
  });

  it("shows the error state when the route fails", async () => {
    stubSessions({status: 500});
    const view = await renderScreen("/admin");
    expect(view.getByTestId("ai-sessions-error")).toBeTruthy();
    expect(view.getByText("Could not load sessions.")).toBeTruthy();
  });

  it("refetches with the typed filter", async () => {
    const stub = stubSessions();
    const view = await renderScreen("/admin");
    await typeAndSettle(view, "ai-sessions-filter-user", "user-9");
    const query = queryOf(stub.sessionCalls().at(-1));
    expect(query.get("userId")).toBe("user-9");
    expect(query.get("page")).toBe("1");
  });

  it("opens the session timeline with the encoded id when a row is pressed", async () => {
    stubSessions();
    const view = await renderScreen("/admin/");
    await pressAndSettle(view, `ai-sessions-row-${OPEN_ID}`);
    expect(routerPush.mock.calls.at(-1)?.[0]).toBe(
      `/admin/ai-session-detail?id=${encodeURIComponent(OPEN_ID)}`
    );
  });

  it("switches to traces from the toggle and stays put on the Sessions toggle", async () => {
    stubSessions();
    const view = await renderScreen();
    await pressAndSettle(view, "ai-sessions-toggle-sessions");
    expect(routerPush).not.toHaveBeenCalled();
    await pressAndSettle(view, "ai-sessions-toggle-traces");
    expect(routerPush.mock.calls.at(-1)?.[0]).toBe("/ai-traces");
  });
});
