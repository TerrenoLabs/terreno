import {beforeEach, describe, expect, it, mock} from "bun:test";
import {act, fireEvent, waitFor} from "@testing-library/react-native";
import React from "react";
import {renderWithTheme} from "../../../../ui/src/test-utils";
import {AdminWidgetContext} from "../../adminContext";
import type {AdminRequestArgs} from "../../adminRequest";
import type {AdminProviderValue} from "../../types";

const pushed: string[] = [];

// Keep every real export (other modules in the graph import them); spy only on push.
const actualRouter = await import("expo-router");
mock.module("expo-router", () => ({
  ...actualRouter,
  router: {...actualRouter.router, push: (href: string) => pushed.push(href)},
}));

const {HARNESS_ADMIN_WIDGETS} = await import("./HarnessApprovalsScreenWidget");
const {HarnessRunsScreenWidget} = await import("./HarnessRunsScreenWidget");

const RUN = {
  _id: "r1",
  ancestorIds: [],
  name: "clinic.intakeSummary",
  phase: "write",
  rootTaskId: "r1",
  status: "interrupted",
  traceId: "trace-9",
  version: 1,
};

const renderScreen = (routeBase: string) => {
  const urls: string[] = [];
  const request = async (args: AdminRequestArgs): Promise<unknown> => {
    urls.push(args.url);
    return {data: [RUN], more: false};
  };
  const view = renderWithTheme(
    <AdminWidgetContext.Provider value={{adminRpc: request} as unknown as AdminProviderValue}>
      <HarnessRunsScreenWidget
        config={{customScreens: [], models: [], scripts: []}}
        routeBase={routeBase}
        screenName="harness-runs"
      />
    </AdminWidgetContext.Provider>
  );
  return {urls, view};
};

describe("HarnessRunsScreenWidget", () => {
  beforeEach(() => {
    pushed.length = 0;
  });

  it("is the harness widget for the harness-runs custom screen", () => {
    expect(HARNESS_ADMIN_WIDGETS["harness-runs"]).toBe(HarnessRunsScreenWidget);
  });

  it("lists runs and opens the trace detail under the admin route base", async () => {
    const {urls, view} = renderScreen("/ops/admin/");
    await waitFor(() => {
      expect(view.getByTestId("harness-runs-row-r1-clickable")).toBeTruthy();
    });
    expect(urls[0]).toBe("/harness/tasks?limit=100&sort=-created");
    await act(async () => {
      fireEvent.press(view.getByTestId("harness-runs-row-r1-clickable"));
    });
    await act(async () => {
      fireEvent.press(view.getByTestId("harness-runs-trace-link"));
    });
    expect(pushed).toEqual(["/ops/admin/ai-trace-detail?id=trace-9"]);
  });
});
