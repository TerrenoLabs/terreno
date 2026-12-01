import {useCallback} from "react";
import type {AdminRpc} from "../../adminRpc";
import {useAdminRpc, useAdminRpcMutation, useAdminRpcQuery} from "../../useAdminRpc";

const RUNS_TAG = "harnessRuns";
const INVALIDATES = [RUNS_TAG] as const;
/** Page size of the runs list; newest first. */
export const HARNESS_RUNS_PAGE_SIZE = 100;

/** Statuses a harness task can be in (mirrors `HARNESS_TASK_STATUSES` in `@terreno/ai`). */
export const HARNESS_RUN_STATUSES = [
  "pending",
  "running",
  "waiting",
  "interrupted",
  "completed",
  "failed",
  "aborted",
] as const;

/** Statuses after which a task never runs again, so it cannot be aborted. */
export const HARNESS_RUN_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "aborted",
  "completed",
  "failed",
]);

export type HarnessResolveAction = "abort" | "complete" | "retry";

/** A task as `GET /harness/tasks` returns it (JSON of `HarnessTask`, without its lease). */
export interface HarnessRunRow {
  _id?: string;
  ancestorIds?: string[];
  attempt?: number;
  created?: string;
  id?: string;
  name: string;
  outcome?: {error?: unknown; result?: unknown; status?: string};
  ownership?: {id?: string; kind?: string};
  phase?: string;
  rootTaskId?: string;
  status: string;
  traceId?: string;
  updated?: string;
  version?: number;
}

export const runId = (run: HarnessRunRow): string => String(run.id ?? run._id ?? "");

const unwrapRuns = (raw: unknown): HarnessRunRow[] => {
  if (Array.isArray(raw)) {
    return raw as HarnessRunRow[];
  }
  if (raw && typeof raw === "object" && Array.isArray((raw as {data?: unknown}).data)) {
    return (raw as {data: HarnessRunRow[]}).data;
  }
  return [];
};

export interface UseHarnessRunsResult {
  abort: (args: {id: string; reason: string}) => Promise<HarnessRunRow>;
  error: unknown;
  hasMore: boolean;
  isFetching: boolean;
  isLoading: boolean;
  isMutating: boolean;
  refetch: () => void;
  resolve: (args: {
    action: HarnessResolveAction;
    id: string;
    reason: string;
    result?: unknown;
  }) => Promise<HarnessRunRow>;
  runs: HarnessRunRow[];
}

/**
 * Newest harness tasks (admin only), optionally filtered by status, plus abort and
 * resolve-interrupted over `HarnessApp` routes. `request` defaults to the `AdminProvider`
 * client.
 */
export const useHarnessRuns = ({
  baseUrl,
  request,
  status,
}: {
  baseUrl: string;
  request?: AdminRpc;
  status?: string;
}): UseHarnessRunsResult => {
  const contextRequest = useAdminRpc();
  const rpc = request ?? contextRequest;
  const root = baseUrl.replace(/\/$/, "");
  const statusParam = status ? `&status=${encodeURIComponent(status)}` : "";
  const query = useAdminRpcQuery<unknown>({
    providesTags: INVALIDATES,
    rpc,
    url: `${root}/tasks?limit=${HARNESS_RUNS_PAGE_SIZE}&sort=-created${statusParam}`,
  });
  const [trigger, {isLoading: isMutating}] = useAdminRpcMutation(rpc, {
    invalidatesTags: INVALIDATES,
  });

  const abort = useCallback(
    async ({id, reason}: {id: string; reason: string}): Promise<HarnessRunRow> => {
      const result = await trigger({
        body: {reason},
        method: "POST",
        url: `${root}/tasks/${encodeURIComponent(id)}/abort`,
      }).unwrap();
      return result as HarnessRunRow;
    },
    [root, trigger]
  );

  const resolve = useCallback(
    async ({
      action,
      id,
      reason,
      result,
    }: {
      action: HarnessResolveAction;
      id: string;
      reason: string;
      result?: unknown;
    }): Promise<HarnessRunRow> => {
      const body: Record<string, unknown> = {action, reason};
      if (action === "complete" && result !== undefined) {
        body.result = result;
      }
      const response = await trigger({
        body,
        method: "POST",
        url: `${root}/tasks/${encodeURIComponent(id)}/resolveInterrupted`,
      }).unwrap();
      return response as HarnessRunRow;
    },
    [root, trigger]
  );

  return {
    abort,
    error: query.error,
    hasMore: Boolean((query.data as {more?: unknown} | undefined)?.more),
    isFetching: query.isFetching,
    isLoading: query.isLoading,
    isMutating,
    refetch: query.refetch,
    resolve,
    runs: unwrapRuns(query.data),
  };
};
