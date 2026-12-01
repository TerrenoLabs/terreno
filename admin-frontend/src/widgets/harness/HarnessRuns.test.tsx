import {beforeEach, describe, expect, it} from "bun:test";
import {SelectField} from "@terreno/ui";
import {act, fireEvent, waitFor, within} from "@testing-library/react-native";
import React from "react";
import {renderWithTheme} from "../../../../ui/src/test-utils";
import {AdminWidgetContext} from "../../adminContext";
import {AdminAPIError, type AdminRequestArgs} from "../../adminRequest";
import type {AdminProviderValue} from "../../types";
import {HARNESS_ADMIN_WIDGETS} from "./HarnessApprovalsScreenWidget";
import {HarnessRuns} from "./HarnessRuns";

interface RunRow {
  _id: string;
  ancestorIds: string[];
  name: string;
  ownership: {id?: string; kind: string};
  phase: string;
  rootTaskId: string;
  status: string;
  traceId: string;
  version: number;
}

const ROOT: RunRow = {
  _id: "r1",
  ancestorIds: [],
  name: "demo.intake",
  ownership: {kind: "root"},
  phase: "triage",
  rootTaskId: "r1",
  status: "running",
  traceId: "t1",
  version: 2,
};
const CHILD: RunRow = {
  _id: "c1",
  ancestorIds: ["r1"],
  name: "demo.child",
  ownership: {id: "r1", kind: "task"},
  phase: "work",
  rootTaskId: "r1",
  status: "interrupted",
  traceId: "t1",
  version: 1,
};
const DONE: RunRow = {
  _id: "r2",
  ancestorIds: [],
  name: "demo.done",
  ownership: {kind: "root"},
  phase: "finish",
  rootTaskId: "r2",
  status: "completed",
  traceId: "t2",
  version: 1,
};

type Responder = (args: AdminRequestArgs) => Promise<unknown>;

let calls: AdminRequestArgs[];
let runs: RunRow[];
let onMutate: Responder | undefined;
let more: boolean;

// A fresh client per test: useAdminRpc keys refetch listeners by client.
const makeRequest =
  () =>
  async (args: AdminRequestArgs): Promise<unknown> => {
    calls.push(args);
    if (args.method === "GET") {
      return {data: runs, limit: 100, more, page: 1, total: runs.length};
    }
    if (onMutate) {
      return onMutate(args);
    }
    return {_id: args.url.split("/")[3], status: "aborted"};
  };

let request: ReturnType<typeof makeRequest>;

const getCalls = (): AdminRequestArgs[] => calls.filter(({method}) => method === "GET");
const postCalls = (): AdminRequestArgs[] => calls.filter(({method}) => method === "POST");

const renderRuns = (props: Partial<React.ComponentProps<typeof HarnessRuns>> = {}) =>
  renderWithTheme(<HarnessRuns request={request} {...props} />);

const openRow = async (view: ReturnType<typeof renderRuns>, id: string): Promise<void> => {
  // A clickable @terreno/ui Box renders its testID with a `-clickable` suffix.
  await waitFor(() => {
    expect(view.getByTestId(`harness-runs-row-${id}-clickable`)).toBeTruthy();
  });
  await act(async () => {
    fireEvent.press(view.getByTestId(`harness-runs-row-${id}-clickable`));
  });
  expect(view.getByTestId("harness-runs-detail")).toBeTruthy();
};

// Drives the SelectField with this testID through its onChange, as other admin tests do.
const selectValue = async (
  view: ReturnType<typeof renderRuns>,
  testID: string,
  value: string
): Promise<void> => {
  const select = view.UNSAFE_root.findAllByType(SelectField).find(
    (node) => node.props.testID === testID
  );
  if (!select) {
    throw new Error(`No SelectField with testID ${testID}`);
  }
  await act(async () => {
    (select.props.onChange as (value: string) => void)(value);
  });
};

const enterReason = async (view: ReturnType<typeof renderRuns>, text: string): Promise<void> => {
  await act(async () => {
    fireEvent.changeText(view.getByTestId("harness-runs-reason-input"), text);
  });
};

describe("HarnessRuns", () => {
  beforeEach(() => {
    calls = [];
    runs = [DONE, CHILD, ROOT];
    onMutate = undefined;
    more = false;
    request = makeRequest();
  });

  it("shows a loading state, then requests the newest 100 runs", async () => {
    const view = renderRuns();
    expect(view.getByTestId("harness-runs-loading")).toBeTruthy();
    await waitFor(() => {
      expect(view.getByTestId("harness-runs")).toBeTruthy();
    });
    expect(getCalls()[0]?.url).toBe("/harness/tasks?limit=100&sort=-created");
  });

  it("renders roots with their children under them, with name@version, status and phase", async () => {
    const view = renderRuns();
    await waitFor(() => {
      expect(view.getByTestId("harness-runs-row-r1-clickable")).toBeTruthy();
    });
    const order = view
      .getAllByTestId(/^harness-runs-row-[a-z0-9]+-clickable$/)
      .map((node) => node.props.testID as string);
    expect(order).toEqual([
      "harness-runs-row-r2-clickable",
      "harness-runs-row-r1-clickable",
      "harness-runs-row-c1-clickable",
    ]);
    expect(view.getByText(/demo\.intake@2/)).toBeTruthy();
    expect(view.getByText(/demo\.child@1/)).toBeTruthy();
    expect(view.getByText(/triage/)).toBeTruthy();
    expect(view.getByTestId("harness-runs-status-r1")).toBeTruthy();
    expect(view.getByTestId("harness-runs-status-c1")).toBeTruthy();
    expect(
      within(view.getByTestId("harness-runs-status-c1")).getByText("interrupted")
    ).toBeTruthy();
  });

  it("shows the empty state when there are no runs", async () => {
    runs = [];
    const view = renderRuns();
    await waitFor(() => {
      expect(view.getByTestId("harness-runs-empty")).toBeTruthy();
    });
  });

  it("shows the API error title when the list fails", async () => {
    const failing = async (): Promise<unknown> => {
      throw new AdminAPIError({status: 500, title: "Harness unavailable"});
    };
    const view = renderWithTheme(<HarnessRuns request={failing} />);
    await waitFor(() => {
      expect(view.getByTestId("harness-runs-error")).toBeTruthy();
    });
    expect(view.getByText("Harness unavailable")).toBeTruthy();
  });

  it("offers a status filter that adds status to the list request, and All removes it", async () => {
    const view = renderRuns();
    await waitFor(() => {
      expect(view.getByTestId("harness-runs-status-filter.label")).toBeTruthy();
    });
    await selectValue(view, "harness-runs-status-filter", "interrupted");
    await waitFor(() => {
      expect(getCalls().at(-1)?.url).toBe(
        "/harness/tasks?limit=100&sort=-created&status=interrupted"
      );
    });
    await selectValue(view, "harness-runs-status-filter", "");
    await waitFor(() => {
      expect(getCalls().at(-1)?.url).toBe("/harness/tasks?limit=100&sort=-created");
    });
  });

  it("uses a custom baseUrl and the AdminProvider request client", async () => {
    const value = {adminRpc: request} as unknown as AdminProviderValue;
    const view = renderWithTheme(
      <AdminWidgetContext.Provider value={value}>
        <HarnessRuns baseUrl="/ops/harness/" />
      </AdminWidgetContext.Provider>
    );
    await waitFor(() => {
      expect(view.getByTestId("harness-runs")).toBeTruthy();
    });
    expect(getCalls()[0]?.url).toBe("/ops/harness/tasks?limit=100&sort=-created");
  });

  it("opens a row's detail with a trace link that calls onOpenTrace with the trace id", async () => {
    const opened: string[] = [];
    const view = renderRuns({onOpenTrace: (id) => opened.push(id)});
    await openRow(view, "r1");
    await act(async () => {
      fireEvent.press(view.getByTestId("harness-runs-trace-link"));
    });
    expect(opened).toEqual(["t1"]);
  });

  it("offers abort only for non-terminal tasks", async () => {
    const view = renderRuns();
    await openRow(view, "r1");
    expect(view.getByTestId("harness-runs-abort-button")).toBeTruthy();
    expect(view.getByTestId("harness-runs-reason-input")).toBeTruthy();
    expect(view.queryByTestId("harness-runs-resolve-action.label")).toBeNull();

    await openRow(view, "r2");
    expect(view.queryByTestId("harness-runs-abort-button")).toBeNull();
  });

  it("requires a reason to abort and sends no request without one", async () => {
    const view = renderRuns();
    await openRow(view, "r1");
    await enterReason(view, "   ");
    await act(async () => {
      fireEvent.press(view.getByTestId("harness-runs-abort-button"));
    });
    expect(view.getByTestId("harness-runs-reason-error")).toBeTruthy();
    expect(postCalls()).toEqual([]);
    await enterReason(view, "Patient left");
    expect(view.queryByTestId("harness-runs-reason-error")).toBeNull();
  });

  it("aborts with the trimmed reason and refreshes the list", async () => {
    const view = renderRuns();
    await openRow(view, "r1");
    await enterReason(view, "  Patient left  ");
    const before = getCalls().length;
    await act(async () => {
      fireEvent.press(view.getByTestId("harness-runs-abort-button"));
    });
    await waitFor(() => {
      expect(postCalls()).toHaveLength(1);
    });
    expect(postCalls()[0]).toEqual({
      body: {reason: "Patient left"},
      method: "POST",
      url: "/harness/tasks/r1/abort",
    });
    await waitFor(() => {
      expect(getCalls().length).toBeGreaterThan(before);
    });
  });

  it("shows resolve controls for an interrupted task and requires a reason", async () => {
    const view = renderRuns();
    await openRow(view, "c1");
    expect(view.getByTestId("harness-runs-resolve-action.label")).toBeTruthy();
    expect(view.getByTestId("harness-runs-resolve-submit")).toBeTruthy();
    await act(async () => {
      fireEvent.press(view.getByTestId("harness-runs-resolve-submit"));
    });
    expect(view.getByTestId("harness-runs-reason-error")).toBeTruthy();
    expect(postCalls()).toEqual([]);
  });

  it("resolves an interrupted task with retry", async () => {
    const view = renderRuns();
    await openRow(view, "c1");
    await selectValue(view, "harness-runs-resolve-action", "retry");
    await enterReason(view, "Try again");
    await act(async () => {
      fireEvent.press(view.getByTestId("harness-runs-resolve-submit"));
    });
    await waitFor(() => {
      expect(postCalls()).toHaveLength(1);
    });
    expect(postCalls()[0]).toEqual({
      body: {action: "retry", reason: "Try again"},
      method: "POST",
      url: "/harness/tasks/c1/resolveInterrupted",
    });
  });

  it("completes an interrupted task with a parsed JSON result", async () => {
    const view = renderRuns();
    await openRow(view, "c1");
    await selectValue(view, "harness-runs-resolve-action", "complete");
    await enterReason(view, "Filed by hand");
    await act(async () => {
      fireEvent.changeText(view.getByTestId("harness-runs-resolve-result"), '{"ok":true}');
    });
    await act(async () => {
      fireEvent.press(view.getByTestId("harness-runs-resolve-submit"));
    });
    await waitFor(() => {
      expect(postCalls()).toHaveLength(1);
    });
    expect(postCalls()[0]).toEqual({
      body: {action: "complete", reason: "Filed by hand", result: {ok: true}},
      method: "POST",
      url: "/harness/tasks/c1/resolveInterrupted",
    });
  });

  it("says when more runs exist than the first page shows", async () => {
    more = true;
    const view = renderRuns();
    await waitFor(() => {
      expect(view.getByTestId("harness-runs-more")).toBeTruthy();
    });
  });

  it("resolves an interrupted task with abort", async () => {
    const view = renderRuns();
    await openRow(view, "c1");
    await selectValue(view, "harness-runs-resolve-action", "abort");
    await enterReason(view, "Wrong patient");
    await act(async () => {
      fireEvent.press(view.getByTestId("harness-runs-resolve-submit"));
    });
    await waitFor(() => {
      expect(postCalls()).toHaveLength(1);
    });
    expect(postCalls()[0]).toEqual({
      body: {action: "abort", reason: "Wrong patient"},
      method: "POST",
      url: "/harness/tasks/c1/resolveInterrupted",
    });
  });

  it("rejects a result that is not JSON and sends nothing", async () => {
    const view = renderRuns();
    await openRow(view, "c1");
    await selectValue(view, "harness-runs-resolve-action", "complete");
    await enterReason(view, "Filed by hand");
    await act(async () => {
      fireEvent.changeText(view.getByTestId("harness-runs-resolve-result"), "{not json");
    });
    await act(async () => {
      fireEvent.press(view.getByTestId("harness-runs-resolve-submit"));
    });
    expect(view.getByText("Result must be valid JSON.")).toBeTruthy();
    expect(postCalls()).toEqual([]);
  });

  it("shows the server title when a mutation fails and keeps the detail open", async () => {
    onMutate = async () => {
      throw new AdminAPIError({status: 409, title: "Task already ended"});
    };
    const view = renderRuns();
    await openRow(view, "r1");
    await enterReason(view, "Stop");
    await act(async () => {
      fireEvent.press(view.getByTestId("harness-runs-abort-button"));
    });
    await waitFor(() => {
      expect(view.getByTestId("harness-runs-action-error")).toBeTruthy();
    });
    expect(view.getByText("Task already ended")).toBeTruthy();
    expect(view.getByTestId("harness-runs-detail")).toBeTruthy();
  });
});

describe("HARNESS_ADMIN_WIDGETS", () => {
  it("registers the runs screen next to approvals", () => {
    expect(HARNESS_ADMIN_WIDGETS["harness-runs"]).toBeDefined();
    expect(HARNESS_ADMIN_WIDGETS["harness-approvals"]).toBeDefined();
    expect(HARNESS_ADMIN_WIDGETS["harness-runs"]).not.toBe(
      HARNESS_ADMIN_WIDGETS["harness-approvals"]
    );
  });
});
