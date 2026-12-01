import {Badge, Box, Button, Heading, SelectField, Spinner, Text, TextField} from "@terreno/ui";
import React, {useCallback, useMemo, useState} from "react";
import type {AdminRpc} from "../../adminRpc";
import {DEFAULT_HARNESS_BASE_URL, describeRequestError, relativeTime} from "./harnessApprovalTypes";
import {
  HARNESS_RUN_STATUSES,
  HARNESS_RUN_TERMINAL_STATUSES,
  HARNESS_RUNS_PAGE_SIZE,
  type HarnessResolveAction,
  type HarnessRunRow,
  runId,
  useHarnessRuns,
} from "./useHarnessRuns";

export interface HarnessRunsProps {
  /** Path where `HarnessApp` is mounted on the API (its `basePath`). Default `/harness`. */
  baseUrl?: string;
  /** Called with the run's `traceId` when "Open trace" is pressed. Hidden when omitted. */
  onOpenTrace?: (traceId: string) => void;
  /** Admin request client. Defaults to the surrounding `AdminProvider`'s client. */
  request?: AdminRpc;
  /** Show the "Runs" heading. Set false when the host page already titles the screen. */
  showHeading?: boolean;
  testID?: string;
}

type BadgeStatus = "info" | "error" | "warning" | "success" | "neutral";

const STATUS_BADGE: Record<string, BadgeStatus> = {
  aborted: "neutral",
  completed: "success",
  failed: "error",
  interrupted: "warning",
  pending: "info",
  running: "info",
  waiting: "info",
};

const STATUS_OPTIONS = HARNESS_RUN_STATUSES.map((status) => ({label: status, value: status}));

const RESOLVE_OPTIONS: {label: string; value: HarnessResolveAction}[] = [
  {label: "Retry the phase", value: "retry"},
  {label: "Abort the task", value: "abort"},
  {label: "Mark complete with a result", value: "complete"},
];

const runLabel = (run: HarnessRunRow): string =>
  run.version === undefined ? run.name : `${run.name}@${run.version}`;

interface TreeEntry {
  depth: number;
  run: HarnessRunRow;
}

/**
 * Orders runs as a tree: each root (or orphan whose owner is not on this page) in list
 * order, followed by its descendants, deepest-nested last.
 */
const toTree = (runs: HarnessRunRow[]): TreeEntry[] => {
  const ids = new Set(runs.map(runId));
  const children = new Map<string, HarnessRunRow[]>();
  const tops: HarnessRunRow[] = [];
  for (const run of runs) {
    const ancestors = run.ancestorIds ?? [];
    const parent = ancestors.length > 0 ? String(ancestors[ancestors.length - 1]) : undefined;
    if (parent && ids.has(parent)) {
      children.set(parent, [...(children.get(parent) ?? []), run]);
    } else {
      tops.push(run);
    }
  }
  const entries: TreeEntry[] = [];
  const visit = (run: HarnessRunRow, depth: number): void => {
    entries.push({depth, run});
    for (const child of children.get(runId(run)) ?? []) {
      visit(child, depth + 1);
    }
  };
  for (const run of tops) {
    visit(run, 0);
  }
  return entries;
};

interface RunRowProps {
  depth: number;
  isSelected: boolean;
  onOpen: (run: HarnessRunRow) => void;
  run: HarnessRunRow;
}

const RunRow: React.FC<RunRowProps> = ({depth, isSelected, onOpen, run}) => {
  const id = runId(run);
  const handleClick = useCallback((): void => {
    onOpen(run);
  }, [onOpen, run]);
  const started = relativeTime(run.created);

  return (
    <Box
      accessibilityHint="Opens the run's detail"
      accessibilityLabel={`Open run ${runLabel(run)}`}
      alignItems="center"
      border={isSelected ? "focus" : "default"}
      color="base"
      direction="row"
      gap={2}
      marginLeft={(Math.min(depth, 2) * 6) as 0 | 6 | 12}
      onClick={handleClick}
      padding={3}
      rounding="md"
      testID={`harness-runs-row-${id}`}
    >
      <Badge
        status={STATUS_BADGE[run.status] ?? "neutral"}
        testID={`harness-runs-status-${id}`}
        value={run.status}
      />
      <Box flex="grow" gap={1}>
        <Text bold>{runLabel(run)}</Text>
        <Text color="secondaryDark" size="sm">
          {`Phase ${run.phase ?? "—"}${started ? ` · started ${started}` : ""}`}
        </Text>
      </Box>
    </Box>
  );
};

interface RunDetailProps {
  errorText?: string;
  isMutating: boolean;
  onAbort: (reason: string) => void;
  onOpenTrace?: (traceId: string) => void;
  onResolve: (args: {action: HarnessResolveAction; reason: string; result?: unknown}) => void;
  run: HarnessRunRow;
}

const RunDetail: React.FC<RunDetailProps> = ({
  errorText,
  isMutating,
  onAbort,
  onOpenTrace,
  onResolve,
  run,
}) => {
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string | undefined>();
  const [action, setAction] = useState<HarnessResolveAction>("retry");
  const [resultText, setResultText] = useState("");
  const [resultError, setResultError] = useState<string | undefined>();
  const isInterrupted = run.status === "interrupted";
  const canAbort = !HARNESS_RUN_TERMINAL_STATUSES.has(run.status);

  const requireReason = useCallback((): string | undefined => {
    const trimmed = reason.trim();
    if (!trimmed) {
      setReasonError("A reason is required; it is recorded in the audit trail.");
      return undefined;
    }
    setReasonError(undefined);
    return trimmed;
  }, [reason]);

  // A typed reason clears the "required" error rather than leaving it under a valid field.
  const handleReasonChange = useCallback((value: string): void => {
    setReason(value);
    if (value.trim()) {
      setReasonError(undefined);
    }
  }, []);

  const handleAbort = useCallback((): void => {
    const trimmed = requireReason();
    if (trimmed) {
      onAbort(trimmed);
    }
  }, [onAbort, requireReason]);

  const handleResolve = useCallback((): void => {
    const trimmed = requireReason();
    if (!trimmed) {
      return;
    }
    let result: unknown;
    if (action === "complete" && resultText.trim()) {
      try {
        result = JSON.parse(resultText);
      } catch {
        setResultError("Result must be valid JSON.");
        return;
      }
    }
    setResultError(undefined);
    onResolve({action, reason: trimmed, result});
  }, [action, onResolve, requireReason, resultText]);

  const handleActionChange = useCallback((value: string): void => {
    setAction((value || "retry") as HarnessResolveAction);
  }, []);

  const handleOpenTrace = useCallback((): void => {
    if (run.traceId && onOpenTrace) {
      onOpenTrace(run.traceId);
    }
  }, [onOpenTrace, run.traceId]);

  const outcomeError = run.outcome?.error;

  return (
    <Box
      border="default"
      color="base"
      gap={3}
      padding={4}
      rounding="md"
      testID="harness-runs-detail"
    >
      <Box alignItems="center" direction="row" gap={2} wrap>
        <Heading size="md">{runLabel(run)}</Heading>
        <Badge status={STATUS_BADGE[run.status] ?? "neutral"} value={run.status} />
      </Box>
      <Text color="secondaryDark" size="sm">
        {`Task ${runId(run)} · phase ${run.phase ?? "—"} · attempt ${run.attempt ?? 0}`}
      </Text>
      {outcomeError ? (
        <Text color="error" size="sm">
          {typeof outcomeError === "string" ? outcomeError : JSON.stringify(outcomeError)}
        </Text>
      ) : null}
      {run.traceId && onOpenTrace ? (
        <Box alignItems="start">
          <Button
            iconName="diagram-project"
            onClick={handleOpenTrace}
            testID="harness-runs-trace-link"
            text="Open trace"
            variant="outline"
          />
        </Box>
      ) : null}
      {canAbort ? (
        <TextField
          helperText="Required. Recorded on the task's audit span."
          onChange={handleReasonChange}
          testID="harness-runs-reason-input"
          title="Reason"
          value={reason}
        />
      ) : null}
      {reasonError ? (
        <Text color="error" size="sm" testID="harness-runs-reason-error">
          {reasonError}
        </Text>
      ) : null}
      {isInterrupted ? (
        <Box gap={2}>
          <SelectField
            onChange={handleActionChange}
            options={RESOLVE_OPTIONS}
            requireValue
            testID="harness-runs-resolve-action"
            title="Resolve interrupted task"
            value={action}
          />
          {action === "complete" ? (
            <TextField
              errorText={resultError}
              helperText="Optional JSON result recorded as the task's outcome."
              multiline
              onChange={setResultText}
              testID="harness-runs-resolve-result"
              title="Result (JSON)"
              value={resultText}
            />
          ) : null}
          <Box alignItems="start">
            <Button
              loading={isMutating}
              onClick={handleResolve}
              testID="harness-runs-resolve-submit"
              text="Resolve"
            />
          </Box>
        </Box>
      ) : null}
      {canAbort && !isInterrupted ? (
        <Box alignItems="start">
          <Button
            loading={isMutating}
            onClick={handleAbort}
            testID="harness-runs-abort-button"
            text="Abort run"
            variant="destructive"
          />
        </Box>
      ) : null}
      {errorText ? (
        <Text color="error" testID="harness-runs-action-error">
          {errorText}
        </Text>
      ) : null}
    </Box>
  );
};

/**
 * Admin list of harness runs: a task tree (roots with their subtasks) filtered by status,
 * with a detail that links to the trace, aborts a live run, and resolves an interrupted
 * one (retry / abort / complete, reason required). Uses `@terreno/ui` only.
 */
export const HarnessRuns: React.FC<HarnessRunsProps> = ({
  baseUrl = DEFAULT_HARNESS_BASE_URL,
  onOpenTrace,
  request,
  showHeading = true,
  testID = "harness-runs",
}) => {
  const [status, setStatus] = useState("");
  const {abort, error, hasMore, isFetching, isLoading, isMutating, refetch, resolve, runs} =
    useHarnessRuns({baseUrl, request, status: status || undefined});
  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [actionError, setActionError] = useState<string | undefined>();
  const tree = useMemo(() => toTree(runs), [runs]);
  const selected = useMemo(() => runs.find((run) => runId(run) === selectedId), [runs, selectedId]);

  const handleOpen = useCallback((run: HarnessRunRow): void => {
    setSelectedId(runId(run));
    setActionError(undefined);
  }, []);

  const handleStatusChange = useCallback((value: string): void => {
    setStatus(value ?? "");
  }, []);

  const handleRefresh = useCallback((): void => {
    refetch();
  }, [refetch]);

  const runMutation = useCallback(async (mutation: () => Promise<unknown>): Promise<void> => {
    setActionError(undefined);
    try {
      await mutation();
    } catch (caught: unknown) {
      setActionError(describeRequestError(caught).title);
    }
  }, []);

  const handleAbort = useCallback(
    (reason: string): void => {
      if (!selectedId) {
        return;
      }
      void runMutation(() => abort({id: selectedId, reason}));
    },
    [abort, runMutation, selectedId]
  );

  const handleResolve = useCallback(
    (args: {action: HarnessResolveAction; reason: string; result?: unknown}): void => {
      if (!selectedId) {
        return;
      }
      void runMutation(() => resolve({...args, id: selectedId}));
    },
    [resolve, runMutation, selectedId]
  );

  const renderBody = (): React.ReactElement => {
    if (isLoading) {
      return (
        <Box alignItems="center" padding={4} testID="harness-runs-loading">
          <Spinner />
        </Box>
      );
    }
    if (error) {
      return (
        <Box gap={2} testID="harness-runs-error">
          <Text color="error">{describeRequestError(error).title}</Text>
          <Box alignItems="start">
            <Button
              onClick={handleRefresh}
              testID="harness-runs-retry"
              text="Try again"
              variant="outline"
            />
          </Box>
        </Box>
      );
    }
    if (tree.length === 0) {
      return (
        <Box padding={4} testID="harness-runs-empty">
          <Text color="secondaryDark">No runs match.</Text>
        </Box>
      );
    }
    return (
      <Box gap={2} testID="harness-runs-list">
        {tree.map(({depth, run}) => (
          <RunRow
            depth={depth}
            isSelected={runId(run) === selectedId}
            key={runId(run)}
            onOpen={handleOpen}
            run={run}
          />
        ))}
        {hasMore ? (
          <Text color="secondaryDark" size="sm" testID="harness-runs-more">
            {`Showing the newest ${HARNESS_RUNS_PAGE_SIZE}. Filter by status to narrow the list.`}
          </Text>
        ) : null}
      </Box>
    );
  };

  return (
    <Box gap={4} testID={testID}>
      <Box alignItems="end" direction="row" gap={3} justifyContent="between" wrap>
        <Box gap={1}>
          {showHeading ? <Heading size="lg">Runs</Heading> : null}
          <Text color="secondaryDark" size="sm">
            Harness tasks, newest first, with their subtasks nested under them.
          </Text>
        </Box>
        <Box alignItems="end" direction="row" gap={2}>
          <Box minWidth={200}>
            <SelectField
              onChange={handleStatusChange}
              options={STATUS_OPTIONS}
              placeholder="All statuses"
              testID="harness-runs-status-filter"
              title="Status"
              value={status}
            />
          </Box>
          <Button
            iconName="arrows-rotate"
            loading={isFetching && !isLoading}
            onClick={handleRefresh}
            testID="harness-runs-refresh"
            text="Refresh"
            variant="outline"
          />
        </Box>
      </Box>
      {selected ? (
        <RunDetail
          errorText={actionError}
          isMutating={isMutating}
          key={runId(selected)}
          onAbort={handleAbort}
          onOpenTrace={onOpenTrace}
          onResolve={handleResolve}
          run={selected}
        />
      ) : null}
      {renderBody()}
    </Box>
  );
};
