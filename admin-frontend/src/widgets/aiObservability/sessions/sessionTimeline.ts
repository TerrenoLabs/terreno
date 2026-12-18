import {DateTime} from "luxon";
import type {SessionListItem} from "./sessionTypes";

/** A gap longer than this between two traces is marked on the timeline. */
export const IDLE_GAP_THRESHOLD_MS = 5 * 60 * 1000;

export interface SessionTraceRow {
  endedAt: string | null;
  errorSummary: string | null;
  feedbackComment: string | null;
  hasFeedbackComment: boolean;
  id: string;
  latencyMs: number | null;
  name: string;
  scoreCount: number;
  sensitive: boolean;
  startedAt: string;
  status: "error" | "ok";
  usage: {costUsd?: number | null; totalTokens?: number} | null;
  userId: string | null;
}

export interface SessionDetailPayload {
  session: SessionListItem;
  traces: SessionTraceRow[];
  truncated: boolean;
}

export interface SessionTimelineEntry {
  /** Idle time before this trace, set only when it is above the threshold. */
  idleGapMs?: number;
  /** Position of the marker among the markers, for its testID. */
  idleGapIndex?: number;
  trace: SessionTraceRow;
}

/** Accepts the document itself or a `{data}` envelope around it. */
export const unwrapSessionDetail = (raw: unknown): SessionDetailPayload | undefined => {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if ("session" in record && Array.isArray(record.traces)) {
    return {
      session: record.session as SessionListItem,
      traces: record.traces as SessionTraceRow[],
      truncated: record.truncated === true,
    };
  }
  return unwrapSessionDetail(record.data);
};

const toMillis = (iso: string): number | undefined => {
  const parsed = DateTime.fromISO(iso);
  return parsed.isValid ? parsed.toMillis() : undefined;
};

/** Orders traces oldest first and marks each gap above five minutes. A running trace ends when it starts. */
export const buildSessionTimeline = (traces: SessionTraceRow[]): SessionTimelineEntry[] => {
  const sorted = [...traces].sort(
    (a, b) => (toMillis(a.startedAt) ?? 0) - (toMillis(b.startedAt) ?? 0)
  );
  let markerCount = 0;
  return sorted.map((trace, index) => {
    const previous = sorted[index - 1];
    if (!previous) {
      return {trace};
    }
    const previousEnd = toMillis(previous.endedAt ?? previous.startedAt);
    const start = toMillis(trace.startedAt);
    if (previousEnd === undefined || start === undefined) {
      return {trace};
    }
    const idleGapMs = start - previousEnd;
    if (idleGapMs <= IDLE_GAP_THRESHOLD_MS) {
      return {trace};
    }
    const idleGapIndex = markerCount;
    markerCount += 1;
    return {idleGapIndex, idleGapMs, trace};
  });
};

export const formatIdleGap = (idleGapMs: number): string => {
  const minutes = Math.round(idleGapMs / 60_000);
  if (minutes < 60) {
    return `${minutes} min`;
  }
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};
