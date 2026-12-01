import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {act, fireEvent, waitFor} from "@testing-library/react-native";
import {router} from "expo-router";
import React from "react";
import {renderWithTheme} from "../../../../ui/src/test-utils";
import {AdminWidgetContext} from "../../adminContext";
import type {AdminRequestArgs} from "../../adminRequest";
import type {AdminProviderValue} from "../../types";
import {HARNESS_ADMIN_WIDGETS} from "./HarnessApprovalsScreenWidget";
import {HarnessRunsScreenWidget} from "./HarnessRunsScreenWidget";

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

type RouterPush = (href: unknown) => void;

// Spy on the real router's push (shared suites may not mock.module expo-router).
const routerWithPush = router as unknown as {push: RouterPush};
let originalPush: RouterPush;
let pushed: unknown[];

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
    pushed = [];
    originalPush = routerWithPush.push;
    routerWithPush.push = (href: unknown): void => {
      pushed.push(href);
    };
  });

  afterEach(() => {
    routerWithPush.push = originalPush;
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
