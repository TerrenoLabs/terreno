import {DateTime} from "luxon";

export const SESSION_PAGE_SIZE = 20;

export interface SessionListItem {
  durationMs: number;
  errorCount: number;
  firstTraceAt: string;
  id: string;
  lastTraceAt: string;
  scoreCount: number;
  traceCount: number;
  usage: {
    /** Null when any trace in the session is unpriced; never shown as `$0`. */
    costUsd: number | null;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  userIds: string[];
}

export interface SessionListResponse {
  data: SessionListItem[];
  limit: number;
  more: boolean;
  page: number;
  total: number;
}

export interface SessionListFilters {
  from: string;
  sessionId: string;
  to: string;
  userId: string;
}

export const emptySessionFilters: SessionListFilters = {
  from: "",
  sessionId: "",
  to: "",
  userId: "",
};

export const unwrapSessionList = (raw: unknown): SessionListResponse => {
  const empty: SessionListResponse = {
    data: [],
    limit: SESSION_PAGE_SIZE,
    more: false,
    page: 1,
    total: 0,
  };
  if (!raw || typeof raw !== "object") {
    return empty;
  }
  const record = raw as Record<string, unknown>;
  const nested = record.data;
  if (nested && typeof nested === "object" && !Array.isArray(nested) && "data" in nested) {
    return unwrapSessionList(nested);
  }
  if (!Array.isArray(nested)) {
    return empty;
  }
  const page = typeof record.page === "number" ? record.page : 1;
  const limit = typeof record.limit === "number" ? record.limit : SESSION_PAGE_SIZE;
  const total = typeof record.total === "number" ? record.total : nested.length;
  const more = typeof record.more === "boolean" ? record.more : page * limit < total;
  return {data: nested as SessionListItem[], limit, more, page, total};
};

export const formatSessionDuration = (durationMs: number): string => {
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return `${minutes}m ${seconds}s`;
  }
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

/** `tokens only` stands in for an unpriced session; a `$0` would claim it was free. */
export const formatSessionCost = (costUsd: number | null): string => {
  if (costUsd === null) {
    return "tokens only";
  }
  return `$${costUsd.toFixed(2)}`;
};

export const formatSessionTokens = (totalTokens: number): string =>
  totalTokens.toLocaleString("en-US");

export const formatSessionStarted = (iso: string): string => {
  const parsed = DateTime.fromISO(iso);
  if (!parsed.isValid) {
    return "—";
  }
  return parsed.toLocaleString(DateTime.DATETIME_MED);
};
