import {describe, expect, it, mock} from "bun:test";
import {act, fireEvent} from "@testing-library/react-native";
import React from "react";
import {renderWithTheme} from "../../../../../ui/src/test-utils";
import {AiSessionsListView, type AiSessionsListViewProps} from "./AiSessionsListView";
import {emptySessionFilters, type SessionListFilters, type SessionListItem} from "./sessionTypes";

const session: SessionListItem = {
  durationMs: 5000,
  errorCount: 0,
  firstTraceAt: "2026-09-01T12:00:00.000Z",
  id: "s1",
  lastTraceAt: "2026-09-01T12:00:05.000Z",
  scoreCount: 0,
  traceCount: 2,
  usage: {costUsd: null, inputTokens: 1, outputTokens: 2, totalTokens: 3},
  userIds: [],
};

const props = (overrides: Partial<AiSessionsListViewProps> = {}): AiSessionsListViewProps => ({
  filters: emptySessionFilters,
  isLoading: false,
  onFiltersChange: mock((): void => undefined),
  onOpen: mock((): void => undefined),
  onPageChange: mock((): void => undefined),
  onRetry: mock((): void => undefined),
  page: 1,
  pageSize: 20,
  sessions: [session],
  total: 1,
  ...overrides,
});

describe("AiSessionsListView", () => {
  it("opens a session when its row is pressed", async () => {
    const onOpen = mock((_id: string): void => undefined);
    const view = renderWithTheme(<AiSessionsListView {...props({onOpen})} />);
    await act(async () => {
      fireEvent.press(view.getByTestId("ai-sessions-row-s1"));
      await Promise.resolve();
    });
    expect(onOpen).toHaveBeenCalledWith("s1");
    expect(view.getByText("tokens only")).toBeTruthy();
  });

  it("explains an empty filtered list differently from an empty one", () => {
    const filtered = renderWithTheme(
      <AiSessionsListView
        {...props({filters: {...emptySessionFilters, userId: "u"}, sessions: [], total: 0})}
      />
    );
    expect(filtered.getByText("No sessions match these filters")).toBeTruthy();
    const plain = renderWithTheme(<AiSessionsListView {...props({sessions: [], total: 0})} />);
    expect(plain.getByText("No sessions in this time range")).toBeTruthy();
  });

  it("reports each filter edit with the other filters kept", () => {
    const onFiltersChange = mock((_next: SessionListFilters): void => undefined);
    const filters: SessionListFilters = {...emptySessionFilters, userId: "u1"};
    const view = renderWithTheme(<AiSessionsListView {...props({filters, onFiltersChange})} />);
    const edits: Array<[string, Partial<SessionListFilters>]> = [
      ["ai-sessions-filter-user", {userId: "typed"}],
      ["ai-sessions-filter-session", {sessionId: "typed"}],
      ["ai-sessions-filter-from", {from: "typed"}],
      ["ai-sessions-filter-to", {to: "typed"}],
    ];
    for (const [testID, expected] of edits) {
      act(() => {
        fireEvent.changeText(view.getByTestId(testID), "typed");
      });
      expect(onFiltersChange).toHaveBeenLastCalledWith({...filters, ...expected});
    }
  });

  it("shows a spinner instead of rows while loading", () => {
    const view = renderWithTheme(<AiSessionsListView {...props({isLoading: true})} />);
    expect(view.getByTestId("ai-sessions-loading")).toBeTruthy();
    expect(view.queryByTestId("ai-sessions-row-s1")).toBeNull();
    expect(view.queryByTestId("ai-sessions-pagination")).toBeNull();
  });

  it("shows the load error with a retry", () => {
    const view = renderWithTheme(
      <AiSessionsListView {...props({loadError: "Could not load sessions."})} />
    );
    expect(view.getByTestId("ai-sessions-error")).toBeTruthy();
    expect(view.getByText("Could not load sessions.")).toBeTruthy();
    expect(view.queryByTestId("ai-sessions-table")).toBeNull();
  });

  it("counts sessions in the footer", () => {
    const view = renderWithTheme(<AiSessionsListView {...props({total: 1234})} />);
    expect(view.getByTestId("ai-sessions-pagination")).toHaveTextContent("1,234 sessions");
  });
});
