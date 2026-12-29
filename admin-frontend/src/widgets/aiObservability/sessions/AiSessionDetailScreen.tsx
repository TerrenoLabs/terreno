import {Box, Spinner, Text} from "@terreno/ui";
import {router, useLocalSearchParams} from "expo-router";
import React, {useCallback, useMemo} from "react";
import type {AdminScreenWidgetProps} from "../../../types";
import {AiObservabilityChrome} from "../shell/AiObservabilityChrome";
import {ObservabilityEmptyState, ObservabilityErrorState} from "../shell/ObservabilityStates";
import {AiSessionDetailView} from "./AiSessionDetailView";
import {unwrapSessionDetail} from "./sessionTimeline";
import {useAiObservabilitySessionsApi} from "./useAiObservabilitySessionsApi";

const isNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as {status?: number}).status === 404;

export const AiSessionDetailScreenWidget: React.FC<AdminScreenWidgetProps> = (props) => {
  const {routeBase} = props;
  const params = useLocalSearchParams<{id?: string | string[]}>();
  const idParam = params.id;
  const id = Array.isArray(idParam) ? idParam[0] : idParam;
  const {useDetailQuery} = useAiObservabilitySessionsApi();
  const {data, error, isError, isLoading, refetch} = useDetailQuery(id ?? "", {skip: !id});
  const detail = useMemo(() => unwrapSessionDetail(data), [data]);
  const prefix = (routeBase ?? "").replace(/\/$/, "");
  const backHref = `${prefix}/ai-sessions`;

  const handleOpenTrace = useCallback(
    (traceId: string): void => {
      router.push(`${prefix}/ai-trace-detail?id=${encodeURIComponent(traceId)}`);
    },
    [prefix]
  );
  const handleRetry = useCallback((): void => {
    void refetch();
  }, [refetch]);

  const chromeProps = {...props, backHref, leafLabel: id, screenName: "ai-session-detail"};

  if (!id) {
    return (
      <AiObservabilityChrome {...chromeProps}>
        <Box padding={4}>
          <Text>Missing session id. Open a session from the list.</Text>
        </Box>
      </AiObservabilityChrome>
    );
  }

  if (isLoading) {
    return (
      <AiObservabilityChrome {...chromeProps}>
        <Box alignItems="center" padding={4} testID="ai-session-detail-loading">
          <Spinner />
        </Box>
      </AiObservabilityChrome>
    );
  }

  if (isError && isNotFound(error)) {
    return (
      <AiObservabilityChrome {...chromeProps}>
        <ObservabilityEmptyState
          description="It may be outside the retention window, or the id may be wrong."
          iconName="magnifying-glass"
          testID="ai-session-not-found"
          title="Session not found"
        />
      </AiObservabilityChrome>
    );
  }

  if (isError || !detail) {
    return (
      <AiObservabilityChrome {...chromeProps}>
        <ObservabilityErrorState
          onRetry={handleRetry}
          testID="ai-session-detail-error"
          text={`Could not load ${id}.`}
        />
      </AiObservabilityChrome>
    );
  }

  return (
    <AiObservabilityChrome {...chromeProps}>
      <AiSessionDetailView detail={detail} onOpenTrace={handleOpenTrace} />
    </AiObservabilityChrome>
  );
};
