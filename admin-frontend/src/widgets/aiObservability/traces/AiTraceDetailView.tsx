import {Accordion, Badge, Box, Button, Heading, Text} from "@terreno/ui";
import React, {memo, useCallback, useMemo, useState} from "react";
import {type SectionCollapse, useSectionCollapse} from "../shell/sectionCollapseStore";
import {IoValue} from "./IoValue";
import {
  durationBarPercent,
  type FlatSpan,
  flattenSpans,
  formatCost,
  formatLatency,
  formatTokens,
  promptCountLabel,
  stringifyIo,
  type TraceDetail,
  type TraceSpanNode,
} from "./traceTypes";

export interface AiTraceDetailViewProps {
  detail: TraceDetail;
  onBack: () => void;
}

type SpanColumnStyle = {
  flexBasis: number;
  flexGrow: number;
  flexShrink: number;
  minWidth: number;
};

/**
 * Hold the span list and span detail on one line. `flexBasis: 0` sizes both columns from the row
 * width instead of their content, so a wide span value cannot break the flex line and drop the
 * detail below the list, and `minWidth: 0` lets a column shrink rather than overflow the page.
 */
const spanColumnStyle = (grow: number): SpanColumnStyle => ({
  flexBasis: 0,
  flexGrow: grow,
  flexShrink: 1,
  minWidth: 0,
});

const SPAN_LIST_COLUMN = spanColumnStyle(2);
const SPAN_DETAIL_COLUMN = spanColumnStyle(3);

interface SpanRowProps {
  maxDuration: number;
  onSelect: (span: TraceSpanNode) => void;
  row: FlatSpan;
  selected: boolean;
}

/** Memoized so selecting a span re-renders the two rows whose highlight changed, not every row. */
const SpanRow: React.FC<SpanRowProps> = memo(({maxDuration, onSelect, row, selected}) => {
  const handleSelect = useCallback((): void => {
    onSelect(row.span);
  }, [onSelect, row.span]);
  const width = durationBarPercent(row.span.durationMs, maxDuration);
  return (
    <Box
      accessibilityHint="Show span detail"
      accessibilityLabel={row.span.name}
      color={selected ? "secondaryLight" : undefined}
      direction="row"
      gap={2}
      onClick={handleSelect}
      padding={2}
      testID={`ai-trace-span-${row.span.id}`}
    >
      <Box width={12 + row.depth * 16} />
      <Badge status="info" value={row.span.kind} />
      <Box flex="grow" minWidth={0}>
        <Text>{row.span.name}</Text>
      </Box>
      <Box flex="grow" height={8} rounding="full">
        <Box color="secondaryDark" height={8} rounding="full" width={`${width}%`} />
      </Box>
      <Text size="sm">{row.span.durationMs != null ? `${row.span.durationMs} ms` : "—"}</Text>
    </Box>
  );
});
SpanRow.displayName = "SpanRow";

const SCORE_SOURCE_LABELS: Record<string, string> = {
  code: "Code",
  human: "Human",
  "llm-judge": "Judge",
  "user-feedback": "User",
  "user-signal": "Signal",
};

/** Short badge text for who wrote a score. */
const scoreSourceLabel = (source: string): string => {
  return SCORE_SOURCE_LABELS[source] ?? source;
};

/** Whether a value has anything to show: skips undefined, null, empty strings, and empty objects. */
const hasDisplayValue = (value: unknown): boolean => {
  if (value === undefined || value === null || value === "") {
    return false;
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    return Object.keys(value).length > 0;
  }
  return true;
};

/**
 * A titled I/O section, shown as fields or pretty-printed JSON. Renders nothing when there is no
 * value, so empty model parameters or metadata do not add a blank section. A section starts open
 * unless the user closed it on an earlier trace; a sensitive one always starts collapsed.
 */
const JsonSection: React.FC<{
  collapse: SectionCollapse;
  sectionId: string;
  sensitive: boolean;
  testID: string;
  title: string;
  value: unknown;
}> = ({collapse, sectionId, sensitive, testID, title, value}) => {
  if (!hasDisplayValue(value)) {
    return null;
  }
  return (
    <Accordion
      isCollapsed={sensitive || collapse.isCollapsed(sectionId)}
      // Sensitive sections always start collapsed, so opening one to read it must not change the
      // saved state the next non-sensitive trace opens with.
      onToggle={sensitive ? undefined : collapse.onToggle(sectionId)}
      testID={testID}
      title={title}
    >
      <IoValue testID={`${testID}-value`} value={value} />
    </Accordion>
  );
};

/** Prompt versions a trace used, e.g. "summarize v3 (production)". */
const promptLabel = (prompt: TraceDetail["prompts"][number]): string => {
  return `${prompt.name} v${prompt.version}${prompt.label ? ` (${prompt.label})` : ""}`;
};

export const AiTraceDetailView: React.FC<AiTraceDetailViewProps> = ({detail, onBack}) => {
  const flat = useMemo(() => flattenSpans(detail.spans), [detail.spans]);
  const maxDuration = useMemo(() => {
    return Math.max(1, ...flat.map((row) => row.span.durationMs ?? 0));
  }, [flat]);
  const [selectedId, setSelectedId] = useState(flat[0]?.span.id);
  const selected = useMemo(() => {
    return flat.find((row) => row.span.id === selectedId)?.span ?? flat[0]?.span;
  }, [flat, selectedId]);

  const handleSelect = useCallback((span: TraceSpanNode): void => {
    setSelectedId(span.id);
  }, []);

  const collapse = useSectionCollapse();
  const isSensitive = Boolean(detail.sensitive || selected?.sensitive);
  // The root span usually carries the trace's own I/O; skip trace-level sections the selected
  // span's detail already shows, and bring them back when another span is selected.
  const showTraceField = (traceValue: unknown, spanValue: unknown): boolean => {
    return (
      hasDisplayValue(traceValue) &&
      (!selected || stringifyIo(traceValue) !== stringifyIo(spanValue))
    );
  };
  const showTraceInput = showTraceField(detail.input, selected?.input);
  const showTraceOutput = showTraceField(detail.output, selected?.output);
  const showTraceMetadata = showTraceField(detail.metadata, selected?.metadata);
  const showTraceSection =
    detail.prompts.length > 0 || showTraceInput || showTraceOutput || showTraceMetadata;

  return (
    <Box gap={3} testID="ai-trace-detail">
      <Box direction="row" gap={2} justifyContent="between" wrap>
        <Box gap={1}>
          <Heading size="md">{detail.name}</Heading>
          <Box direction="row" gap={2} wrap>
            <Badge status={detail.status === "error" ? "error" : "success"} value={detail.status} />
            {detail.sensitive ? <Badge status="warning" value="sensitive" /> : undefined}
            {detail.environment ? (
              <Badge status="neutral" testID="ai-trace-environment" value={detail.environment} />
            ) : undefined}
            <Text color="secondaryDark">{promptCountLabel(detail.prompts)}</Text>
            <Text color="secondaryDark">{formatTokens(detail.usage)}</Text>
            <Text color="secondaryDark">{formatCost(detail.usage)}</Text>
            <Text color="secondaryDark">{formatLatency(detail)}</Text>
          </Box>
          <Text color="secondaryDark" size="sm">
            {`id ${detail.id}${detail.userId ? ` · user ${detail.userId}` : ""}${
              detail.sessionId ? ` · session ${detail.sessionId}` : ""
            }`}
          </Text>
          {detail.tags && detail.tags.length > 0 ? (
            <Text color="secondaryDark" size="sm" testID="ai-trace-tags">
              {`tags ${detail.tags.join(", ")}`}
            </Text>
          ) : undefined}
          {detail.errorSummary ? <Text color="error">{detail.errorSummary}</Text> : undefined}
        </Box>
        <Button onClick={onBack} text="Back to traces" variant="secondary" />
      </Box>
      {showTraceSection ? (
        <Box gap={2} testID="ai-trace-io">
          <Heading size="sm">Trace</Heading>
          {detail.prompts.length > 0 ? (
            <Box gap={1} testID="ai-trace-prompts">
              <Text size="sm">Prompts</Text>
              {detail.prompts.map((prompt) => (
                <Text color="secondaryDark" key={`${prompt.name}-${prompt.version}`} size="sm">
                  {promptLabel(prompt)}
                </Text>
              ))}
            </Box>
          ) : undefined}
          {showTraceInput ? (
            <JsonSection
              collapse={collapse}
              sectionId="trace.input"
              sensitive={isSensitive}
              testID="ai-trace-input"
              title="Input"
              value={detail.input}
            />
          ) : undefined}
          {showTraceOutput ? (
            <JsonSection
              collapse={collapse}
              sectionId="trace.output"
              sensitive={isSensitive}
              testID="ai-trace-output"
              title="Output"
              value={detail.output}
            />
          ) : undefined}
          {showTraceMetadata ? (
            <JsonSection
              collapse={collapse}
              sectionId="trace.metadata"
              sensitive={isSensitive}
              testID="ai-trace-metadata"
              title="Metadata"
              value={detail.metadata}
            />
          ) : undefined}
        </Box>
      ) : undefined}
      <Box direction="row" gap={4} testID="ai-trace-span-columns" wrap={false}>
        <Box
          dangerouslySetInlineStyle={{__style: SPAN_LIST_COLUMN}}
          direction="column"
          gap={1}
          testID="ai-trace-span-list"
        >
          <Heading size="sm">Spans</Heading>
          {flat.map((row) => (
            <SpanRow
              key={row.span.id}
              maxDuration={maxDuration}
              onSelect={handleSelect}
              row={row}
              selected={row.span.id === selected?.id}
            />
          ))}
        </Box>
        <Box
          dangerouslySetInlineStyle={{__style: SPAN_DETAIL_COLUMN}}
          direction="column"
          gap={2}
          testID="ai-trace-span-detail"
        >
          <Heading size="sm">Span detail</Heading>
          {selected ? (
            <>
              <Text>{`${selected.kind} · ${selected.name}`}</Text>
              <Text color="secondaryDark" size="sm">
                {`${formatTokens(selected.usage)} · ${formatCost(selected.usage)} · ${
                  selected.durationMs != null ? `${selected.durationMs} ms` : "—"
                }${selected.usage?.model ? ` · ${selected.usage.model}` : ""}`}
              </Text>
              {selected.error ? <Text color="error">{selected.error}</Text> : undefined}
              <JsonSection
                collapse={collapse}
                sectionId="span.input"
                sensitive={isSensitive}
                testID="ai-trace-span-input"
                title="Input"
                value={selected.input}
              />
              <JsonSection
                collapse={collapse}
                sectionId="span.output"
                sensitive={isSensitive}
                testID="ai-trace-span-output"
                title="Output"
                value={selected.output}
              />
              <JsonSection
                collapse={collapse}
                sectionId="span.modelParameters"
                sensitive={isSensitive}
                testID="ai-trace-span-model-parameters"
                title="Model parameters"
                value={selected.modelParameters}
              />
              <JsonSection
                collapse={collapse}
                sectionId="span.metadata"
                sensitive={isSensitive}
                testID="ai-trace-span-metadata"
                title="Metadata"
                value={selected.metadata}
              />
            </>
          ) : (
            <Text color="secondaryDark">Select a span.</Text>
          )}
        </Box>
      </Box>
      <Box gap={2} testID="ai-trace-scores">
        <Heading size="sm">Scores</Heading>
        {detail.scores.length === 0 ? (
          <Text color="secondaryDark">No scores on this trace.</Text>
        ) : (
          detail.scores.map((score, index) => {
            const comment = score.comment ? (
              <Box testID={`ai-trace-score-comment-${index}`}>
                <Text size="sm">{score.comment}</Text>
              </Box>
            ) : undefined;
            return (
              // Several human or code scores can share a name and source, so key by position.
              <Box gap={1} key={`${index}-${score.name}-${score.source}`}>
                <Box alignItems="center" direction="row" gap={2} wrap>
                  <Text bold>{score.name}</Text>
                  <Text>{String(score.value)}</Text>
                  <Badge status="neutral" value={scoreSourceLabel(score.source)} />
                </Box>
                {comment && detail.sensitive ? (
                  // A user's comment on a sensitive trace may hold PHI, so it starts collapsed like I/O.
                  <Accordion
                    isCollapsed
                    testID={`ai-trace-score-comment-toggle-${index}`}
                    title="Comment"
                  >
                    {comment}
                  </Accordion>
                ) : (
                  comment
                )}
              </Box>
            );
          })
        )}
      </Box>
    </Box>
  );
};
