import {beforeEach, describe, expect, it, mock} from "bun:test";
import {fireEvent} from "@testing-library/react-native";
import React from "react";
import {renderWithTheme} from "../../../../../ui/src/test-utils";
import {resetSectionCollapseStoreForTests} from "../shell/sectionCollapseStore";
import {AiTraceDetailView} from "./AiTraceDetailView";
import type {TraceDetail, TraceScore, TraceSpanNode} from "./traceTypes";

const buildDetail = (scores: TraceScore[], sensitive = false): TraceDetail => ({
  flaggedForDataset: false,
  id: "trace-1",
  name: "summarize",
  prompts: [],
  scoreCount: scores.length,
  scores,
  sensitive,
  spanCount: 0,
  spans: [],
  startedAt: "2026-09-01T12:00:00.000Z",
  status: "ok",
});

const thumbsDown: TraceScore = {
  comment: "Too long",
  dataType: "boolean",
  name: "thumbs_up",
  source: "user-feedback",
  value: false,
};

const copiedSignal: TraceScore = {
  dataType: "boolean",
  name: "copied",
  source: "user-signal",
  value: true,
};

const renderDetail = (detail: TraceDetail): ReturnType<typeof renderWithTheme> =>
  renderWithTheme(<AiTraceDetailView detail={detail} onBack={mock(() => undefined)} />);

describe("AiTraceDetailView scores", () => {
  it("shows the User badge and the comment under a user-feedback score", () => {
    const {getByTestId, getByText} = renderDetail(buildDetail([thumbsDown]));
    expect(getByText("User")).toBeTruthy();
    expect(getByTestId("ai-trace-score-comment-0")).toBeTruthy();
    expect(getByText("Too long")).toBeTruthy();
  });

  it("shows the Signal badge and no comment row for a user-signal score", () => {
    const {getByText, queryByTestId} = renderDetail(buildDetail([copiedSignal]));
    expect(getByText("Signal")).toBeTruthy();
    expect(queryByTestId("ai-trace-score-comment-0")).toBeNull();
  });

  it("labels every score source with its badge text", () => {
    const sources: Array<[string, string]> = [
      ["user-feedback", "User"],
      ["user-signal", "Signal"],
      ["human", "Human"],
      ["llm-judge", "Judge"],
      ["code", "Code"],
    ];
    const scores = sources.map(([source], index) => ({
      dataType: "boolean" as const,
      name: `score_${index}`,
      source,
      value: true,
    }));
    const {getByText, queryByText} = renderDetail(buildDetail(scores));
    for (const [source, label] of sources) {
      expect(getByText(label)).toBeTruthy();
      // The raw source string is replaced by the badge label.
      expect(queryByText(source)).toBeNull();
    }
  });

  it("keeps the empty message when there are no scores", () => {
    const {getByText} = renderDetail(buildDetail([]));
    expect(getByText("No scores on this trace.")).toBeTruthy();
  });

  it("indexes comment rows by score position", () => {
    const {getByTestId, queryByTestId, getByText} = renderDetail(
      buildDetail([copiedSignal, {...thumbsDown, comment: "Missed the point"}])
    );
    expect(queryByTestId("ai-trace-score-comment-0")).toBeNull();
    expect(getByTestId("ai-trace-score-comment-1")).toBeTruthy();
    expect(getByText("Missed the point")).toBeTruthy();
  });

  it("hides the comment on a sensitive trace until the disclosure is opened", () => {
    const {getByTestId, queryByTestId, queryByText, getByText} = renderDetail(
      buildDetail([thumbsDown], true)
    );
    expect(queryByText("Too long")).toBeNull();

    // The disclosure may be an Accordion (toggle child) or a plain button; accept either.
    const id = "ai-trace-score-comment-toggle-0";
    fireEvent.press(queryByTestId(`${id}.toggle`) ?? getByTestId(id));
    expect(getByText("Too long")).toBeTruthy();
  });

  it("shows a non-sensitive comment without any disclosure", () => {
    const {queryByTestId, getByText} = renderDetail(buildDetail([thumbsDown], false));
    expect(getByText("Too long")).toBeTruthy();
    expect(queryByTestId("ai-trace-score-comment-toggle-0")).toBeNull();
  });
});

describe("AiTraceDetailView tags", () => {
  it("shows the trace tags in the header", () => {
    const detail = {...buildDetail([]), tags: ["model:glm-5.3", "key:shade-general"]};
    const {getByText} = renderDetail(detail);
    expect(getByText("tags model:glm-5.3, key:shade-general")).toBeTruthy();
  });

  it("omits the tags line when there are none", () => {
    const {queryByTestId} = renderDetail({...buildDetail([]), tags: []});
    expect(queryByTestId("ai-trace-tags")).toBeNull();
  });
});

const buildSpan = (overrides: Partial<TraceSpanNode>): TraceSpanNode => ({
  children: [],
  id: "span-1",
  kind: "generation",
  name: "llm",
  startedAt: "2026-09-01T12:00:00.000Z",
  status: "ok",
  ...overrides,
});

const withSpan = (span: TraceSpanNode, sensitive = false): TraceDetail => ({
  ...buildDetail([], sensitive),
  spanCount: 1,
  spans: [span],
});

describe("AiTraceDetailView I/O sections", () => {
  beforeEach(() => {
    resetSectionCollapseStoreForTests();
  });

  it("opens I/O sections and shows JSON objects as labelled fields", () => {
    const view = renderDetail(
      withSpan(
        buildSpan({
          input: {messages: [{content: "Summarize this", role: "user"}], options: {}, tags: []},
          output: '{"summary": "Short"}',
        })
      )
    );
    expect(view.getByTestId("ai-trace-span-input-value-fields")).toBeTruthy();
    expect(view.getByText("messages:")).toBeTruthy();
    expect(view.getByText("role:")).toBeTruthy();
    expect(view.getByText("tags: []")).toBeTruthy();
    expect(view.getByText("options: {}")).toBeTruthy();
    expect(view.getByTestId("ai-trace-span-output-value-fields")).toBeTruthy();
    expect(view.getByText("summary:")).toBeTruthy();
  });

  it("shows plain text and empty-looking values as JSON text", () => {
    const view = renderDetail(withSpan(buildSpan({input: "Summarize this", output: []})));
    expect(view.getByTestId("ai-trace-span-input-value-json")).toBeTruthy();
    expect(view.getByText("Summarize this")).toBeTruthy();
    expect(view.getByTestId("ai-trace-span-output-value-json")).toBeTruthy();
  });

  it("opens the next trace with the sections the user closed still closed", () => {
    const first = renderDetail(withSpan(buildSpan({input: {a: 1}, output: {b: 2}})));
    fireEvent.press(first.getByTestId("ai-trace-span-input.toggle"));
    expect(first.queryByTestId("ai-trace-span-input-value-fields")).toBeNull();
    first.unmount();

    const next = renderDetail(withSpan(buildSpan({id: "span-2", input: {c: 3}, output: {d: 4}})));
    expect(next.queryByTestId("ai-trace-span-input-value-fields")).toBeNull();
    expect(next.getByTestId("ai-trace-span-output-value-fields")).toBeTruthy();
  });

  it("does not save toggles made on sensitive I/O for the next trace", () => {
    const sensitive = renderDetail(withSpan(buildSpan({input: {a: 1}}), true));
    fireEvent.press(sensitive.getByTestId("ai-trace-span-input.toggle"));
    fireEvent.press(sensitive.getByTestId("ai-trace-span-input.toggle"));
    sensitive.unmount();

    const next = renderDetail(withSpan(buildSpan({id: "span-2", input: {b: 2}})));
    expect(next.getByTestId("ai-trace-span-input-value-fields")).toBeTruthy();
  });

  it("keeps sensitive I/O collapsed even when the user left the section open", () => {
    const view = renderDetail(withSpan(buildSpan({input: {a: 1}}), true));
    expect(view.getByTestId("ai-trace-span-input")).toBeTruthy();
    expect(view.queryByTestId("ai-trace-span-input-value-fields")).toBeNull();
  });
});
