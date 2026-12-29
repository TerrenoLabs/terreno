import {Box, DataTable, type DataTableCellData, Spinner, Text, TextField} from "@terreno/ui";
import React, {useLayoutEffect, useMemo, useRef} from "react";
import {ObservabilityEmptyState, ObservabilityErrorState} from "../shell/ObservabilityStates";
import {
  formatSessionCost,
  formatSessionDuration,
  formatSessionStarted,
  formatSessionTokens,
  type SessionListFilters,
  type SessionListItem,
} from "./sessionTypes";

export interface AiSessionsListViewProps {
  filters: SessionListFilters;
  isLoading: boolean;
  loadError?: string;
  onFiltersChange: (next: SessionListFilters) => void;
  onOpen: (id: string) => void;
  onPageChange: (page: number) => void;
  onRetry: () => void;
  page: number;
  pageSize: number;
  sessions: SessionListItem[];
  total: number;
}

const COLUMNS = [
  {columnType: "sessionId", title: "Session", width: 260},
  {columnType: "text", title: "Users", width: 180},
  {columnType: "text", title: "Started", width: 180},
  {columnType: "number", title: "Traces", width: 90},
  {columnType: "text", title: "Duration", width: 110},
  {columnType: "text", title: "Tokens", width: 110},
  {columnType: "text", title: "Cost", width: 120},
];

const hasFilters = (filters: SessionListFilters): boolean =>
  Object.values(filters).some((value) => value.trim() !== "");

export const AiSessionsListView: React.FC<AiSessionsListViewProps> = ({
  filters,
  isLoading,
  loadError,
  onFiltersChange,
  onOpen,
  onPageChange,
  onRetry,
  page,
  pageSize,
  sessions,
  total,
}) => {
  // The id cell reads the handler through a ref so the cell keeps its component identity.
  const onOpenRef = useRef(onOpen);

  // Point at the newest handler after every commit, before any press can fire.
  useLayoutEffect(() => {
    onOpenRef.current = onOpen;
  });

  const customColumnComponentMap = useMemo(
    () => ({
      sessionId: ({cellData}: {cellData: DataTableCellData}) => {
        const id = String(cellData.value);
        return (
          <Box
            accessibilityHint="Opens the session timeline"
            accessibilityLabel={`Open session ${id}`}
            flex="grow"
            justifyContent="center"
            onClick={() => {
              onOpenRef.current(id);
            }}
          >
            <Box testID={`ai-sessions-row-${id}`}>
              <Text bold numberOfLines={1}>
                {id}
              </Text>
            </Box>
          </Box>
        );
      },
    }),
    []
  );

  const data = useMemo(
    (): DataTableCellData[][] =>
      sessions.map((session) => [
        {value: session.id},
        {value: session.userIds.join(", ") || "—"},
        {value: formatSessionStarted(session.firstTraceAt)},
        {value: String(session.traceCount)},
        {value: formatSessionDuration(session.durationMs)},
        {value: formatSessionTokens(session.usage.totalTokens)},
        {value: formatSessionCost(session.usage.costUsd)},
      ]),
    [sessions]
  );

  const emptyContent = hasFilters(filters) ? (
    <ObservabilityEmptyState
      description="Clear a filter or widen the time range."
      iconName="filter"
      testID="ai-sessions-empty"
      title="No sessions match these filters"
    />
  ) : (
    <ObservabilityEmptyState
      description="Sessions appear here once traces share a session id, such as a chat conversation."
      iconName="list"
      testID="ai-sessions-empty"
      title="No sessions in this time range"
    />
  );

  const renderBody = (): React.ReactNode => {
    if (isLoading) {
      return (
        <Box alignItems="center" padding={5} testID="ai-sessions-loading">
          <Spinner />
        </Box>
      );
    }
    if (loadError) {
      return (
        <ObservabilityErrorState onRetry={onRetry} testID="ai-sessions-error" text={loadError} />
      );
    }
    if (sessions.length === 0) {
      return emptyContent;
    }
    return (
      <DataTable
        columns={COLUMNS}
        customColumnComponentMap={customColumnComponentMap}
        data={data}
        page={page}
        rowHeight={56}
        setPage={onPageChange}
        testID="ai-sessions-table"
        totalPages={Math.max(1, Math.ceil(total / Math.max(1, pageSize)))}
      />
    );
  };

  return (
    <Box gap={4} testID="ai-sessions-screen">
      <Box direction="row" gap={3} wrap>
        <Box flex="grow">
          <TextField
            onChange={(userId) => onFiltersChange({...filters, userId})}
            testID="ai-sessions-filter-user"
            title="User id"
            value={filters.userId}
          />
        </Box>
        <Box flex="grow">
          <TextField
            onChange={(sessionId) => onFiltersChange({...filters, sessionId})}
            testID="ai-sessions-filter-session"
            title="Session id"
            value={filters.sessionId}
          />
        </Box>
        <Box flex="grow">
          <TextField
            helperText="Date or ISO time"
            onChange={(from) => onFiltersChange({...filters, from})}
            testID="ai-sessions-filter-from"
            title="From"
            value={filters.from}
          />
        </Box>
        <Box flex="grow">
          <TextField
            helperText="Date or ISO time"
            onChange={(to) => onFiltersChange({...filters, to})}
            testID="ai-sessions-filter-to"
            title="To"
            value={filters.to}
          />
        </Box>
      </Box>
      {renderBody()}
      {!isLoading && !loadError && sessions.length > 0 ? (
        <Text color="secondaryLight" size="sm" testID="ai-sessions-pagination">
          {`${total.toLocaleString("en-US")} ${total === 1 ? "session" : "sessions"}`}
        </Text>
      ) : null}
    </Box>
  );
};
