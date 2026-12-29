import {Accordion, Badge, Banner, Box, Button, Heading, Spinner, Text} from "@terreno/ui";
import React, {useCallback, useMemo, useState} from "react";
import {Pressable} from "react-native";
import {IoValue} from "../traces/IoValue";
import {formatLatency, unwrapTraceDetail} from "../traces/traceTypes";
import {useAiObservabilityTracesApi} from "../traces/useAiObservabilityTracesApi";
import {
  buildSessionTimeline,
  formatIdleGap,
  type SessionDetailPayload,
  type SessionTimelineEntry,
  type SessionTraceRow,
} from "./sessionTimeline";
import {formatSessionCost, formatSessionDuration, formatSessionTokens} from "./sessionTypes";

export interface AiSessionDetailViewProps {
  detail: SessionDetailPayload;
  onOpenTrace: (id: string) => void;
}

const feedbackNote = (trace: SessionTraceRow): string | undefined => {
  if (!trace.hasFeedbackComment) {
    return undefined;
  }
  if (trace.sensitive) {
    return "Feedback comment hidden (sensitive)";
  }
  return trace.feedbackComment ?? undefined;
};

/** Input and output of one trace, fetched only once its entry is expanded. */
const TraceIo: React.FC<{onOpenTrace: (id: string) => void; trace: SessionTraceRow}> = ({
  onOpenTrace,
  trace,
}) => {
  const {useDetailQuery} = useAiObservabilityTracesApi();
  const {data, isError, isLoading} = useDetailQuery(trace.id);
  const full = useMemo(() => unwrapTraceDetail(data), [data]);
  const [isIoCollapsed, setIsIoCollapsed] = useState(true);
  const handleOpen = useCallback((): void => onOpenTrace(trace.id), [onOpenTrace, trace.id]);
  const handleToggle = useCallback((): void => setIsIoCollapsed((current) => !current), []);

  let body: React.ReactNode;
  if (isLoading) {
    body = <Spinner />;
  } else if (isError || !full) {
    body = <Text color="error">Could not load this trace.</Text>;
  } else {
    const io = (
      <Box gap={2}>
        <Box gap={1}>
          <Text bold size="sm">
            Input
          </Text>
          <IoValue testID={`ai-session-trace-input-${trace.id}`} value={full.input} />
        </Box>
        <Box gap={1}>
          <Text bold size="sm">
            Output
          </Text>
          <IoValue testID={`ai-session-trace-output-${trace.id}`} value={full.output} />
        </Box>
      </Box>
    );
    // Sensitive I/O stays behind a disclosure until the admin opens it.
    body = trace.sensitive ? (
      <Accordion
        isCollapsed={isIoCollapsed}
        onToggle={handleToggle}
        testID={`ai-session-trace-sensitive-${trace.id}`}
        title="Sensitive input and output"
      >
        {io}
      </Accordion>
    ) : (
      io
    );
  }

  return (
    <Box gap={2} marginLeft={4}>
      {body}
      <Box alignItems="start">
        <Button
          onClick={handleOpen}
          size="sm"
          testID={`ai-session-trace-open-${trace.id}`}
          text="Open trace"
          variant="outline"
        />
      </Box>
    </Box>
  );
};

const TimelineEntry: React.FC<{
  entry: SessionTimelineEntry;
  onOpenTrace: (id: string) => void;
}> = ({entry, onOpenTrace}) => {
  const {trace} = entry;
  const [isExpanded, setIsExpanded] = useState(false);
  const handleToggle = useCallback((): void => setIsExpanded((current) => !current), []);
  const note = feedbackNote(trace);
  const cost = trace.usage?.costUsd;

  return (
    <Box gap={1}>
      {entry.idleGapMs !== undefined ? (
        <Box testID={`ai-session-idle-gap-${entry.idleGapIndex}`}>
          <Text color="secondaryLight" size="sm">
            {formatIdleGap(entry.idleGapMs)}
          </Text>
        </Box>
      ) : null}
      <Pressable
        accessibilityHint="Show input and output"
        accessibilityLabel={trace.name}
        accessibilityRole="button"
        onPress={handleToggle}
        style={{gap: 4, padding: 8}}
        testID={`ai-session-trace-${trace.id}`}
      >
        <Box alignItems="center" direction="row" gap={2} wrap>
          <Badge status={trace.status === "error" ? "error" : "success"} value={trace.status} />
          <Text bold>{trace.name}</Text>
          <Text color="secondaryLight" size="sm">
            {trace.startedAt}
          </Text>
          <Text color="secondaryLight" size="sm">
            {formatLatency({endedAt: trace.endedAt ?? undefined, startedAt: trace.startedAt})}
          </Text>
          <Text color="secondaryLight" size="sm">
            {cost === undefined || cost === null ? "tokens only" : formatSessionCost(cost)}
          </Text>
        </Box>
        {trace.errorSummary ? <Text color="error">{trace.errorSummary}</Text> : null}
        {note ? <Text size="sm">{note}</Text> : null}
      </Pressable>
      {isExpanded ? <TraceIo onOpenTrace={onOpenTrace} trace={trace} /> : null}
    </Box>
  );
};

export const AiSessionDetailView: React.FC<AiSessionDetailViewProps> = ({detail, onOpenTrace}) => {
  const timeline = useMemo(() => buildSessionTimeline(detail.traces), [detail.traces]);
  const {session} = detail;

  return (
    <Box gap={4} testID="ai-session-detail-screen">
      <Box gap={1} testID="ai-session-detail-header">
        <Heading size="md">{session.id}</Heading>
        <Box direction="row" gap={4} wrap>
          <Text>{`${session.traceCount} traces`}</Text>
          <Text>{formatSessionDuration(session.durationMs)}</Text>
          <Text>{`${formatSessionTokens(session.usage.totalTokens)} tokens`}</Text>
          <Text>{formatSessionCost(session.usage.costUsd)}</Text>
        </Box>
      </Box>
      {detail.truncated ? (
        <Box testID="ai-session-truncated">
          <Banner
            hasIcon
            status="warning"
            text="This session has more traces than shown. Only the oldest 500 are listed."
          />
        </Box>
      ) : null}
      <Box gap={2}>
        {timeline.map((entry) => (
          <TimelineEntry entry={entry} key={entry.trace.id} onOpenTrace={onOpenTrace} />
        ))}
      </Box>
    </Box>
  );
};
