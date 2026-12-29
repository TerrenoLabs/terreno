import {describe, expect, it} from "bun:test";
import React from "react";
import {renderWithTheme} from "../../../../../ui/src/test-utils";
import {ObservabilityTestProvider} from "../../../testing/observabilityTestUtils";
import {AiSessionDetailView} from "./AiSessionDetailView";
import type {SessionDetailPayload} from "./sessionTimeline";

const detail = (overrides: Partial<SessionDetailPayload["session"]>): SessionDetailPayload => ({
  session: {
    durationMs: 5000,
    errorCount: 0,
    firstTraceAt: "2026-09-01T12:00:00.000Z",
    id: "s1",
    lastTraceAt: "2026-09-01T12:00:05.000Z",
    scoreCount: 0,
    traceCount: 1,
    usage: {costUsd: null, inputTokens: 1, outputTokens: 2, totalTokens: 3},
    userIds: [],
    ...overrides,
  },
  traces: [],
  truncated: false,
});

describe("AiSessionDetailView", () => {
  it("shows tokens only for an unpriced session, never $0", () => {
    const view = renderWithTheme(
      <ObservabilityTestProvider>
        <AiSessionDetailView detail={detail({})} onOpenTrace={() => undefined} />
      </ObservabilityTestProvider>
    );
    expect(view.getByTestId("ai-session-detail-header")).toHaveTextContent("tokens only", {
      exact: false,
    });
    expect(view.queryByText("$0.00")).toBeNull();
  });
});
