import {describe, expect, it} from "bun:test";
import {
  buildSessionTimeline,
  formatIdleGap,
  type SessionTraceRow,
  unwrapSessionDetail,
} from "./sessionTimeline";

const row = (id: string, startedAt: string, endedAt: string | null): SessionTraceRow => ({
  endedAt,
  errorSummary: null,
  feedbackComment: null,
  hasFeedbackComment: false,
  id,
  latencyMs: null,
  name: id,
  scoreCount: 0,
  sensitive: false,
  startedAt,
  status: "ok",
  usage: null,
  userId: null,
});

describe("buildSessionTimeline", () => {
  it("orders traces oldest first", () => {
    const timeline = buildSessionTimeline([
      row("b", "2026-09-01T12:01:00.000Z", "2026-09-01T12:01:05.000Z"),
      row("a", "2026-09-01T12:00:00.000Z", "2026-09-01T12:00:05.000Z"),
    ]);
    expect(timeline.map((entry) => entry.trace.id)).toEqual(["a", "b"]);
  });

  it("marks a gap above five minutes and ignores one at or below it", () => {
    const timeline = buildSessionTimeline([
      row("a", "2026-09-01T12:00:00.000Z", "2026-09-01T12:00:10.000Z"),
      row("b", "2026-09-01T12:06:10.000Z", "2026-09-01T12:06:20.000Z"),
      row("c", "2026-09-01T12:11:20.000Z", "2026-09-01T12:11:30.000Z"),
    ]);
    expect(timeline[0]?.idleGapMs).toBeUndefined();
    expect(timeline[1]?.idleGapMs).toBe(6 * 60 * 1000);
    expect(timeline[1]?.idleGapIndex).toBe(0);
    expect(timeline[2]?.idleGapMs).toBeUndefined();
    expect(timeline[2]?.idleGapIndex).toBeUndefined();
  });

  it("treats a running trace as ending when it started", () => {
    const timeline = buildSessionTimeline([
      row("a", "2026-09-01T12:00:00.000Z", null),
      row("b", "2026-09-01T12:04:00.000Z", null),
    ]);
    expect(timeline[1]?.idleGapMs).toBeUndefined();
  });
});

describe("formatIdleGap", () => {
  it("formats minutes and hours", () => {
    expect(formatIdleGap(6 * 60_000)).toBe("6 min");
    expect(formatIdleGap(75 * 60_000)).toBe("1 h 15 min");
  });
});

describe("unwrapSessionDetail", () => {
  const detail = {session: {id: "s"}, traces: [], truncated: true};

  it("reads a bare document and a data envelope", () => {
    expect(unwrapSessionDetail(detail)?.truncated).toBe(true);
    expect(unwrapSessionDetail({data: detail})?.session.id).toBe("s");
  });

  it("returns undefined for anything else", () => {
    expect(unwrapSessionDetail(undefined)).toBeUndefined();
    expect(unwrapSessionDetail({data: {}})).toBeUndefined();
  });
});
