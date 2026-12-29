import {router} from "expo-router";
import React, {useCallback, useMemo, useState} from "react";
import type {AdminScreenWidgetProps} from "../../../types";
import {AiObservabilityChrome} from "../shell/AiObservabilityChrome";
import {AiObservabilityListToggle} from "../shell/AiObservabilityListToggle";
import {AiSessionsListView} from "./AiSessionsListView";
import {emptySessionFilters, type SessionListFilters, unwrapSessionList} from "./sessionTypes";
import {useAiObservabilitySessionsApi} from "./useAiObservabilitySessionsApi";

const SESSIONS_DESCRIPTION =
  "Conversations and other runs that group several AI calls under one session id.";

export const AiSessionsScreenWidget: React.FC<AdminScreenWidgetProps> = (props) => {
  const {routeBase} = props;
  const {useListQuery} = useAiObservabilitySessionsApi();
  const [filters, setFilters] = useState<SessionListFilters>(emptySessionFilters);
  const [page, setPage] = useState(1);
  const prefix = (routeBase ?? "").replace(/\/$/, "");

  const {data, isError, isLoading, refetch} = useListQuery({...filters, page});
  const listed = useMemo(() => unwrapSessionList(data), [data]);

  const handleFiltersChange = useCallback((next: SessionListFilters): void => {
    setFilters(next);
    setPage(1);
  }, []);

  const handleOpen = useCallback(
    (id: string): void => {
      router.push(`${prefix}/ai-session-detail?id=${encodeURIComponent(id)}`);
    },
    [prefix]
  );

  const handleOpenTraces = useCallback((): void => {
    router.push(`${prefix}/ai-traces`);
  }, [prefix]);

  const noop = useCallback((): void => undefined, []);

  return (
    <AiObservabilityChrome
      {...props}
      actions={
        <AiObservabilityListToggle
          active="sessions"
          onOpenSessions={noop}
          onOpenTraces={handleOpenTraces}
          sessionsTestID="ai-sessions-toggle-sessions"
          tracesTestID="ai-sessions-toggle-traces"
        />
      }
      description={SESSIONS_DESCRIPTION}
      screenName="ai-sessions"
    >
      <AiSessionsListView
        filters={filters}
        isLoading={isLoading}
        loadError={isError ? "Could not load sessions." : undefined}
        onFiltersChange={handleFiltersChange}
        onOpen={handleOpen}
        onPageChange={setPage}
        onRetry={refetch}
        page={page}
        pageSize={listed.limit}
        sessions={listed.data}
        total={listed.total}
      />
    </AiObservabilityChrome>
  );
};
