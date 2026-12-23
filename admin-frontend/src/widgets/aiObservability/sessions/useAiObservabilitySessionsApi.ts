import {withQueryString} from "../../../adminRpc";
import type {AdminRpcQueryState} from "../../../useAdminRpc";
import {type ObservabilityQueryOptions, useObservabilityQuery} from "../shell/observabilityRequest";
import type {SessionDetailPayload} from "./sessionTimeline";
import {SESSION_PAGE_SIZE, type SessionListFilters, type SessionListResponse} from "./sessionTypes";

const SESSIONS_TAGS = ["aiObservabilitySessions"] as const;
const SESSIONS_URL = "/ai/observability/sessions";

export interface SessionListQueryArgs extends Partial<SessionListFilters> {
  limit?: number;
  page?: number;
  /** Sort key such as `-traceCount`; the server defaults to `-lastTraceAt`. */
  sort?: string;
}

const listParams = (args: SessionListQueryArgs): Record<string, unknown> => {
  const params: Record<string, unknown> = {
    limit: args.limit ?? SESSION_PAGE_SIZE,
    page: args.page ?? 1,
  };
  const optional: Array<[string, string | undefined]> = [
    ["from", args.from],
    ["q", args.sessionId],
    ["sort", args.sort],
    ["to", args.to],
    ["userId", args.userId],
  ];
  for (const [key, value] of optional) {
    if (value?.trim()) {
      params[key] = value.trim();
    }
  }
  return params;
};

export interface AiObservabilitySessionsApi {
  useDetailQuery: (
    id: string,
    options?: ObservabilityQueryOptions
  ) => AdminRpcQueryState<SessionDetailPayload | {data: SessionDetailPayload}>;
  useListQuery: (
    args: SessionListQueryArgs
  ) => AdminRpcQueryState<SessionListResponse | SessionListResponse["data"]>;
}

/** Sessions list hook for `/ai/observability/sessions` over the host-bound admin client. */
export const useAiObservabilitySessionsApi = (): AiObservabilitySessionsApi => {
  return {
    useDetailQuery: (id, options) =>
      useObservabilityQuery({
        providesTags: SESSIONS_TAGS,
        skip: options?.skip,
        url: `${SESSIONS_URL}/${encodeURIComponent(id)}`,
      }),
    useListQuery: (args) =>
      useObservabilityQuery({
        providesTags: SESSIONS_TAGS,
        url: withQueryString({params: listParams(args), url: SESSIONS_URL}),
      }),
  };
};
