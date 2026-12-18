import {beforeEach, describe, expect, it, mock} from "bun:test";
import {act, fireEvent} from "@testing-library/react-native";
import React from "react";
import {renderWithTheme} from "../../../ui/src/test-utils";
import type {AdminConfigResponse} from "../types";
import {AiSessionsScreenWidget as AiSessionsScreenWidgetBase} from "../widgets/aiObservability/sessions/AiSessionsListScreen";
import {formatSessionStarted} from "../widgets/aiObservability/sessions/sessionTypes";
import {AI_OBSERVABILITY_WIDGETS} from "../widgets/aiObservability/shell/AiObservabilityScreenWidgets";
import {AiTracesScreenWidget as AiTracesScreenWidgetBase} from "../widgets/aiObservability/traces/AiTracesListScreen";
import {
  createObservabilityServer,
  type FakeObservabilityServer,
  type FakeQueryState,
  flushObservabilityRequests,
  withObservabilityServer,
} from "./observabilityFakeApi.isolated";

const AiSessionsScreenWidget = withObservabilityServer(AiSessionsScreenWidgetBase);
const AiTracesScreenWidget = withObservabilityServer(AiTracesScreenWidgetBase);

const routerPush = mock((..._args: unknown[]): void => undefined);

mock.module("expo-router", () => ({
  router: {
    push: (...args: unknown[]): void => {
      routerPush(...args);
    },
  },
  useLocalSearchParams: (): Record<string, string> => ({}),
}));

const SESSIONS_ROUTE = "GET /ai/observability/sessions";
const OPEN_ID = "conv a/b";

const sessionRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  durationMs: 90_000,
  errorCount: 1,
  firstTraceAt: "2026-09-01T12:00:00.000Z",
  id: OPEN_ID,
  lastTraceAt: "2026-09-01T12:01:30.000Z",
  scoreCount: 2,
  traceCount: 4,
  usage: {costUsd: 1.5, inputTokens: 1000, outputTokens: 234, totalTokens: 1234},
  userIds: ["user-1"],
  ...overrides,
});

const page = (data: unknown[]): unknown => ({
  data,
  limit: 20,
  more: false,
  page: 1,
  total: data.length,
});

const listState: FakeQueryState = {data: page([sessionRow()])};

const setListState = (next: FakeQueryState): void => {
  listState.data = next.data;
  listState.isError = next.isError;
  listState.isLoading = next.isLoading;
};

const status = {
  localOn: true,
  plugins: [],
  primaries: {datasets: "local", experiments: "local", prompts: "local", reviewQueue: "local"},
};

const createServer = (): FakeObservabilityServer =>
  createObservabilityServer({
    "GET /ai/observability/datasets": {data: []},
    "GET /ai/observability/evaluators": {data: []},
    "GET /ai/observability/prompts": {data: []},
    "GET /ai/observability/status": {data: status},
    "GET /ai/observability/traces": {data: {data: [], limit: 20, more: false, page: 1, total: 0}},
    [SESSIONS_ROUTE]: listState,
  });

const emptyConfig: AdminConfigResponse = {customScreens: [], models: [], scripts: []};

const renderSessions = async (
  server: FakeObservabilityServer
): Promise<ReturnType<typeof renderWithTheme>> => {
  const view = renderWithTheme(
    <AiSessionsScreenWidget
      config={emptyConfig}
      routeBase="/admin"
      screenName="ai-sessions"
      server={server}
    />
  );
  await flushObservabilityRequests();
  return view;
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

describe("AiSessionsListScreen", () => {
  beforeEach(() => {
    routerPush.mockClear();
    setListState({data: page([sessionRow()])});
  });

  it("registers the ai-sessions screen widget", () => {
    expect(AI_OBSERVABILITY_WIDGETS["ai-sessions"]).toBeDefined();
  });

  it("shows session, users, traces, duration, tokens and cost for each row", async () => {
    const view = await renderSessions(createServer());
    expect(view.getByTestId("ai-sessions-screen")).toBeTruthy();
    expect(view.getByTestId(`ai-sessions-row-${OPEN_ID}`)).toBeTruthy();
    expect(view.getByText(OPEN_ID)).toBeTruthy();
    expect(view.getByText(/user-1/)).toBeTruthy();
    expect(view.getByText("4")).toBeTruthy();
    expect(view.getByText(/1\.5 min|1m 30s|90(\.0)? s/)).toBeTruthy();
    expect(view.getByText(/1,234/)).toBeTruthy();
    expect(view.getByText("$1.50")).toBeTruthy();
  });

  it("shows the formatted Started time for each row", async () => {
    const view = await renderSessions(createServer());
    const started = formatSessionStarted("2026-09-01T12:00:00.000Z");
    expect(started).not.toBe("—");
    expect(view.getByText(started)).toBeTruthy();
  });

  it("renders `tokens only` and never $0 when a session cost is null", async () => {
    setListState({
      data: page([
        sessionRow({usage: {costUsd: null, inputTokens: 10, outputTokens: 5, totalTokens: 15}}),
      ]),
    });
    const view = await renderSessions(createServer());
    expect(view.getByText(/tokens only/)).toBeTruthy();
    expect(view.queryByText(/\$0(\.0+)?$/)).toBeNull();
  });

  it("requests the sessions route newest first on mount", async () => {
    const server = createServer();
    await renderSessions(server);
    const first = server.callsTo(SESSIONS_ROUTE)[0];
    expect(first?.query.limit).toBe("20");
    expect(first?.query.page).toBe("1");
  });

  it("shows a loading spinner while the list loads", async () => {
    setListState({isLoading: true});
    const view = await renderSessions(createServer());
    expect(view.getByTestId("ai-sessions-loading")).toBeTruthy();
    expect(view.queryByTestId(`ai-sessions-row-${OPEN_ID}`)).toBeNull();
  });

  it("shows the empty state when no sessions match", async () => {
    setListState({data: page([])});
    const view = await renderSessions(createServer());
    expect(view.getByTestId("ai-sessions-empty")).toBeTruthy();
    expect(view.getByText(/No sessions/i)).toBeTruthy();
  });

  it("shows the error state when the list fails", async () => {
    setListState({isError: true});
    const view = await renderSessions(createServer());
    expect(view.getByTestId("ai-sessions-error")).toBeTruthy();
    expect(view.queryByTestId("ai-sessions-empty")).toBeNull();
  });

  it("requests userId= when a user filter is typed", async () => {
    const server = createServer();
    const view = await renderSessions(server);
    await act(async () => {
      fireEvent.changeText(view.getByTestId("ai-sessions-filter-user"), "user-9");
      await Promise.resolve();
    });
    await flushObservabilityRequests();
    const last = server.callsTo(SESSIONS_ROUTE).at(-1);
    expect(last?.query.userId).toBe("user-9");
    expect(last?.query.page).toBe("1");
  });

  it("requests q= when a session id filter is typed", async () => {
    const server = createServer();
    const view = await renderSessions(server);
    await act(async () => {
      fireEvent.changeText(view.getByTestId("ai-sessions-filter-session"), "conv");
      await Promise.resolve();
    });
    await flushObservabilityRequests();
    expect(server.callsTo(SESSIONS_ROUTE).at(-1)?.query.q).toBe("conv");
  });

  it("requests from= and to= when the time range filters are typed", async () => {
    const server = createServer();
    const view = await renderSessions(server);
    await act(async () => {
      fireEvent.changeText(view.getByTestId("ai-sessions-filter-from"), "2026-09-01T12:00:00.000Z");
      await Promise.resolve();
    });
    await flushObservabilityRequests();
    await act(async () => {
      fireEvent.changeText(view.getByTestId("ai-sessions-filter-to"), "2026-09-02T12:00:00.000Z");
      await Promise.resolve();
    });
    await flushObservabilityRequests();
    const last = server.callsTo(SESSIONS_ROUTE).at(-1);
    expect(last?.query.from).toContain("2026-09-01");
    expect(last?.query.to).toContain("2026-09-02");
    expect(last?.query.page).toBe("1");
  });

  it("opens ai-session-detail with the encoded id when a row is pressed", async () => {
    const view = await renderSessions(createServer());
    await pressAndSettle(view, `ai-sessions-row-${OPEN_ID}`);
    expect(routerPush.mock.calls.at(-1)?.[0]).toBe(
      `/admin/ai-session-detail?id=${encodeURIComponent(OPEN_ID)}`
    );
  });

  it("switches to the traces screen from the Traces toggle", async () => {
    const view = await renderSessions(createServer());
    await pressAndSettle(view, "ai-sessions-toggle-traces");
    expect(routerPush.mock.calls.at(-1)?.[0]).toBe("/admin/ai-traces");
  });

  it("shows Admin / AI Observability / Sessions breadcrumbs", async () => {
    const view = await renderSessions(createServer());
    const crumbs = view.getByTestId("admin-breadcrumbs");
    expect(crumbs).toHaveTextContent("Admin/AI Observability/Sessions");
  });
});

describe("AiTracesListScreen sessions toggle", () => {
  beforeEach(() => {
    routerPush.mockClear();
  });

  it("switches to the sessions screen from the Sessions toggle", async () => {
    const view = renderWithTheme(
      <AiTracesScreenWidget
        config={emptyConfig}
        routeBase="/admin"
        screenName="ai-traces"
        server={createServer()}
      />
    );
    await flushObservabilityRequests();
    await pressAndSettle(view, "ai-traces-toggle-sessions");
    expect(routerPush.mock.calls.at(-1)?.[0]).toBe("/admin/ai-sessions");
  });
});
