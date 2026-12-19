import {Box, Button, Spinner, Text} from "@terreno/ui";
import {router, useLocalSearchParams} from "expo-router";
import React, {useCallback, useMemo} from "react";
import type {AdminScreenWidgetProps} from "../../../types";
import {AiObservabilityChrome} from "../shell/AiObservabilityChrome";
import {AiTraceDetailView} from "./AiTraceDetailView";
import {unwrapTraceDetail} from "./traceTypes";
import {useAiObservabilityTracesApi} from "./useAiObservabilityTracesApi";

export const AiTraceDetailScreenWidget: React.FC<AdminScreenWidgetProps> = (props) => {
  const {routeBase} = props;
  const params = useLocalSearchParams<{id?: string | string[]}>();
  const idParam = params.id;
  const id = Array.isArray(idParam) ? idParam[0] : idParam;
  const {useDetailQuery} = useAiObservabilityTracesApi();
  const {data, isError, isLoading, refetch} = useDetailQuery(id ?? "", {skip: !id});
  const detail = useMemo(() => unwrapTraceDetail(data), [data]);
  const prefix = (routeBase ?? "").replace(/\/$/, "");
  const backHref = `${prefix}/ai-traces`;

  const handleBack = useCallback((): void => {
    router.push(backHref);
  }, [backHref]);

  const handleOpenSession = useCallback(
    (sessionId: string): void => {
      // Admin screens share one dynamic route, so a push of the same href can resolve to the hidden earlier instance; replace swaps trace detail for the session screen.
      router.replace(`${prefix}/ai-session-detail?id=${encodeURIComponent(sessionId)}`);
    },
    [prefix]
  );

  if (!id) {
    return (
      <AiObservabilityChrome {...props} backHref={backHref} screenName="ai-trace-detail">
        <Box padding={4}>
          <Text>Missing trace id. Open a trace from the list.</Text>
        </Box>
      </AiObservabilityChrome>
    );
  }

  if (isLoading) {
    return (
      <AiObservabilityChrome {...props} backHref={backHref} screenName="ai-trace-detail">
        <Box alignItems="center" padding={4} testID="ai-trace-detail-loading">
          <Spinner />
        </Box>
      </AiObservabilityChrome>
    );
  }

  if (isError || !detail) {
    return (
      <AiObservabilityChrome {...props} backHref={backHref} screenName="ai-trace-detail">
        <Box gap={2} padding={4}>
          <Text color="error">{`Could not load ${id}.`}</Text>
          <Button
            onClick={() => {
              void refetch();
            }}
            text="Retry"
          />
        </Box>
      </AiObservabilityChrome>
    );
  }

  return (
    <AiObservabilityChrome {...props} backHref={backHref} screenName="ai-trace-detail">
      <AiTraceDetailView detail={detail} onBack={handleBack} onOpenSession={handleOpenSession} />
    </AiObservabilityChrome>
  );
};
