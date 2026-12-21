import {afterEach, beforeEach, describe, expect, it, type Mock, spyOn} from "bun:test";
import {act, fireEvent} from "@testing-library/react-native";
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
import {AI_OBSERVABILITY_WIDGETS} from "../shell/AiObservabilityScreenWidgets";
import {AiSessionDetailScreenWidget} from "./AiSessionDetailScreen";

const SESSION_ID = "conv a/b";
const SESSION_PATH = `/ai/observability/sessions/${encodeURIComponent(SESSION_ID)}`;
const emptyConfig: AdminConfigResponse = {customScreens: [], models: [], scripts: []};
// Spies on the live expo-router exports so the test does not depend on which file's
// expo-router module double (bunSetup or another shared suite) is loaded in this process.
let routerPush: Mock<(href: unknown) => void>;
let searchParams: Mock<() => Record<string, string>>;

const traceRow = (
  id: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> => ({
  endedAt: null,
  errorSummary: null,
  feedbackComment: null,
  hasFeedbackComment: false,
  id,
  latencyMs: 10_000,
  name: `turn-${id}`,
  prompts: [],
  scoreCount: 0,
  sensitive: false,
  startedAt: "2026-09-01T12:00:00.000Z",
  status: "ok",
  usage: null,
  userId: "user-1",
  ...overrides,
});

// t1 ends 12:00:10, t2 starts 12:06:10 (6 min gap), t2 ends 12:06:20, t3 starts 12:10:20 (4 min gap).
const threeTraces = [
  traceRow("t1", {
    endedAt: "2026-09-01T12:00:10.000Z",
    startedAt: "2026-09-01T12:00:00.000Z",
  }),
  traceRow("t2", {
    endedAt: "2026-09-01T12:06:20.000Z",
    startedAt: "2026-09-01T12:06:10.000Z",
  }),
  traceRow("t3", {
    endedAt: "2026-09-01T12:10:30.000Z",
    startedAt: "2026-09-01T12:10:20.000Z",
  }),
];

const sessionTotals = {
  durationMs: 630_000,
  errorCount: 0,
  firstTraceAt: "2026-09-01T12:00:00.000Z",
  id: SESSION_ID,
  lastTraceAt: "2026-09-01T12:10:30.000Z",
  scoreCount: 0,
  traceCount: 3,
  usage: {costUsd: 1.5, inputTokens: 1000, outputTokens: 234, totalTokens: 1234},
  userIds: ["user-1"],
};

const traceDetail = (id: string): Record<string, unknown> => ({
  ...traceRow(id),
  flaggedForDataset: false,
  input: `Question for ${id}`,
  output: `Answer for ${id}`,
  scores: [],
  spanCount: 0,
  spans: [],
});

interface DetailStub {
  sessionCalls: () => CapturedObservabilityRequest[];
  traceCalls: () => CapturedObservabilityRequest[];
}

let restoreFetch: () => void = () => undefined;

const stubSession = ({
  status = 200,
  traces = threeTraces,
  truncated = false,
}: {
  status?: number;
  traces?: unknown[];
  truncated?: boolean;
} = {}): DetailStub => {
  const {calls, restore} = stubObservabilityFetch((request) => {
    const path = request.url.split("?")[0] ?? "";
    if (path.endsWith(SESSION_PATH)) {
      if (status !== 200) {
        return {body: {title: "Not found"}, status};
      }
      return {body: {data: {session: sessionTotals, traces, truncated}}};
    }
    const traceMatch = path.match(/\/ai\/observability\/traces\/([^/]+)$/);
    if (traceMatch) {
      const traceId = decodeURIComponent(traceMatch[1] ?? "");
      const row = traces.find((trace) => (trace as {id?: string}).id === traceId) ?? {};
      return {body: {data: {...traceDetail(traceId), ...(row as Record<string, unknown>)}}};
    }
    return {body: {data: {}}};
  });
  restoreFetch = restore;
  return {
    sessionCalls: () =>
      calls.filter((call) =>
        (call.url.split("?")[0] ?? "").includes("/ai/observability/sessions/")
      ),
    traceCalls: () =>
      calls.filter((call) =>
        /\/ai\/observability\/traces\/[^/?]+$/.test(call.url.split("?")[0] ?? "")
      ),
  };
};

const renderScreen = async (): Promise<ReturnType<typeof renderWithTheme>> => {
  const view = renderWithTheme(
    <ObservabilityTestProvider>
      <AiSessionDetailScreenWidget
        config={emptyConfig}
        routeBase="/admin"
        screenName="ai-session-detail"
      />
    </ObservabilityTestProvider>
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

describe("AiSessionDetailScreenWidget", () => {
  beforeEach(() => {
    routerPush = spyOn(expoRouter.router, "push").mockImplementation(
      () => undefined
    ) as unknown as Mock<(href: unknown) => void>;
    searchParams = spyOn(expoRouter, "useLocalSearchParams").mockImplementation(() => ({
      id: SESSION_ID,
    })) as unknown as Mock<() => Record<string, string>>;
  });

  afterEach(() => {
    restoreFetch();
    routerPush.mockRestore();
    searchParams.mockRestore();
  });

  it("is registered as the ai-session-detail screen widget", () => {
    expect(AI_OBSERVABILITY_WIDGETS["ai-session-detail"]).toBe(AiSessionDetailScreenWidget);
  });

  it("shows header totals for the session", async () => {
    stubSession();
    const view = await renderScreen();
    expect(view.getByTestId("ai-session-detail-screen")).toBeTruthy();
    const header = view.getByTestId("ai-session-detail-header");
    expect(header).toHaveTextContent("$1.50", {exact: false});
    expect(header).toHaveTextContent("1,234", {exact: false});
    expect(header).toHaveTextContent("3", {exact: false});
  });

  it("renders traces oldest first", async () => {
    stubSession();
    const view = await renderScreen();
    const entries = view.getAllByTestId(/^ai-session-trace-t\d$/);
    expect(entries.map((entry) => entry.props.testID)).toEqual([
      "ai-session-trace-t1",
      "ai-session-trace-t2",
      "ai-session-trace-t3",
    ]);
  });

  it("marks a 6 minute idle gap and nothing for a 4 minute gap", async () => {
    stubSession();
    const view = await renderScreen();
    expect(view.getAllByTestId(/^ai-session-idle-gap-/)).toHaveLength(1);
    expect(view.getByText("6 min")).toBeTruthy();
    expect(view.queryByText("4 min")).toBeNull();
  });

  it("marks no idle gap when every gap is under 5 minutes", async () => {
    stubSession({
      traces: [
        traceRow("t1", {
          endedAt: "2026-09-01T12:00:10.000Z",
          startedAt: "2026-09-01T12:00:00.000Z",
        }),
        traceRow("t2", {
          endedAt: "2026-09-01T12:04:20.000Z",
          startedAt: "2026-09-01T12:04:10.000Z",
        }),
      ],
    });
    const view = await renderScreen();
    expect(view.queryAllByTestId(/^ai-session-idle-gap-/)).toHaveLength(0);
  });

  it("shows the status and error summary of a failed trace", async () => {
    stubSession({
      traces: [traceRow("t1", {errorSummary: "Upstream timeout", status: "error"})],
    });
    const view = await renderScreen();
    expect(view.getByText("Upstream timeout")).toBeTruthy();
    expect(view.getByTestId("ai-session-trace-t1")).toHaveTextContent(/error/i);
  });

  it("shows the feedback comment as the note on a trace", async () => {
    stubSession({
      traces: [traceRow("t1", {feedbackComment: "too long", hasFeedbackComment: true})],
    });
    const view = await renderScreen();
    expect(view.getByText("too long")).toBeTruthy();
  });

  it("hides the feedback comment of a sensitive trace", async () => {
    stubSession({
      traces: [
        traceRow("t1", {feedbackComment: "secret note", hasFeedbackComment: true, sensitive: true}),
      ],
    });
    const view = await renderScreen();
    expect(view.getByText("Feedback comment hidden (sensitive)")).toBeTruthy();
    expect(view.queryByText("secret note")).toBeNull();
  });

  it("keeps the I/O of a sensitive trace collapsed behind the disclosure", async () => {
    stubSession({traces: [traceRow("t1", {sensitive: true})]});
    const view = await renderScreen();
    await pressAndSettle(view, "ai-session-trace-t1");
    expect(view.queryByText("Question for t1")).toBeNull();
    expect(view.queryByText("Answer for t1")).toBeNull();
    await pressAndSettle(view, "ai-session-trace-sensitive-t1.toggle");
    expect(view.getByText("Question for t1")).toBeTruthy();
    expect(view.getByText("Answer for t1")).toBeTruthy();
  });

  it("loads trace I/O only when an entry is expanded", async () => {
    const stub = stubSession();
    const view = await renderScreen();
    expect(stub.traceCalls()).toHaveLength(0);
    expect(view.queryByText("Question for t1")).toBeNull();
    await pressAndSettle(view, "ai-session-trace-t1");
    expect(stub.traceCalls()).toHaveLength(1);
    expect(stub.traceCalls()[0]?.url).toContain("/ai/observability/traces/t1");
    expect(view.getByText("Question for t1")).toBeTruthy();
    expect(view.getByText("Answer for t1")).toBeTruthy();
    expect(view.queryByText("Question for t2")).toBeNull();
  });

  it("opens trace detail from an entry", async () => {
    stubSession();
    const view = await renderScreen();
    await pressAndSettle(view, "ai-session-trace-t1");
    await pressAndSettle(view, "ai-session-trace-open-t1");
    expect(routerPush.mock.calls.at(-1)?.[0]).toBe("/admin/ai-trace-detail?id=t1");
  });

  it("shows the not-found state for a missing session", async () => {
    stubSession({status: 404});
    const view = await renderScreen();
    expect(view.getByTestId("ai-session-not-found")).toBeTruthy();
    expect(view.queryByTestId("ai-session-detail-header")).toBeNull();
  });

  it("requests no session and shows no header when the route has no id", async () => {
    searchParams.mockImplementation(() => ({}));
    const stub = stubSession();
    const view = await renderScreen();
    expect(stub.sessionCalls()).toHaveLength(0);
    expect(view.queryByTestId("ai-session-detail-header")).toBeNull();
  });

  it("uses the first id when the route repeats the id param", async () => {
    searchParams.mockImplementation(
      () => ({id: [SESSION_ID, "other"]}) as unknown as Record<string, string>
    );
    const stub = stubSession();
    const view = await renderScreen();
    expect(stub.sessionCalls().some((call) => call.url.includes(SESSION_PATH))).toBe(true);
    expect(view.getByTestId("ai-session-detail-header")).toBeTruthy();
  });

  it("does not show the not-found state when the server fails", async () => {
    stubSession({status: 500});
    const view = await renderScreen();
    expect(view.getByTestId("ai-session-detail-error")).toBeTruthy();
    expect(view.queryByTestId("ai-session-not-found")).toBeNull();
    expect(view.queryByTestId("ai-session-detail-header")).toBeNull();
  });

  it("retries a failed session load and then shows the session", async () => {
    let sessionResponses = 0;
    const {restore} = stubObservabilityFetch((request) => {
      const path = request.url.split("?")[0] ?? "";
      if (path.endsWith(SESSION_PATH)) {
        sessionResponses += 1;
        if (sessionResponses === 1) {
          return {body: {title: "Server error"}, status: 500};
        }
        return {body: {data: {session: sessionTotals, traces: threeTraces, truncated: false}}};
      }
      return {body: {data: {}}};
    });
    restoreFetch = restore;
    const view = await renderScreen();
    expect(view.queryByTestId("ai-session-detail-header")).toBeNull();
    await pressAndSettle(view, "ai-session-detail-error-retry");
    expect(sessionResponses).toBe(2);
    expect(view.getByTestId("ai-session-detail-header")).toBeTruthy();
  });

  it("shows a banner when the session was truncated", async () => {
    stubSession({truncated: true});
    const view = await renderScreen();
    expect(view.getByTestId("ai-session-truncated")).toBeTruthy();
  });

  it("omits the truncated banner for a complete session", async () => {
    stubSession();
    const view = await renderScreen();
    expect(view.queryByTestId("ai-session-truncated")).toBeNull();
  });

  it("shows the Sessions crumb and the session id in the breadcrumbs", async () => {
    stubSession();
    const view = await renderScreen();
    expect(view.getAllByText("Sessions").length).toBeGreaterThan(0);
    expect(view.getAllByText(SESSION_ID).length).toBeGreaterThan(0);
  });
});
