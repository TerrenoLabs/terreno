import {afterEach, beforeEach, describe, expect, it, mock} from "bun:test";
import {act, fireEvent} from "@testing-library/react-native";
import type React from "react";
import {renderWithTheme} from "../../../ui/src/test-utils";

import {
  GatewayApps,
  GatewayConnections,
  GatewayMachines,
  GatewayOwners,
} from "../widgets/GatewayScreens";

mock.module("../AdminScreenPage", () => ({
  AdminScreenPage: ({children}: {children: React.ReactNode}) => children,
}));

const originalFetch = globalThis.fetch;
let failLoad = false;
let failSave = false;
let bulk = false;
const saved: Record<string, unknown>[] = [];

const makePolicy = (): Record<string, unknown> => ({
  apps: [{clientId: "app-1", scopes: ["todos.read"]}],
  catalog: [
    {
      access: "read",
      description: "Read todos",
      label: "Todos",
      scope: "todos.read",
      targets: ["a", "a"],
      tools: ["list_todos"],
    },
    ...(bulk
      ? [
          {
            access: "write",
            label: "Write · Edit",
            scope: "todos.write",
            targets: ["a"],
            tools: ["edit"],
          },
          {access: "read", label: "Paused", scope: "paused", targets: ["a"], tools: ["paused"]},
        ]
      : []),
  ],
  clients: [{clientId: "app-1", clientName: "Assistant", redirectUris: ["https://x.test/cb"]}],
  enabledScopes: bulk ? ["todos.read", "todos.write"] : [],
  machines: [],
  ownerIds: ["user-1"],
  revision: 1,
  tokens: [{name: "Build bot", tokenId: "tok-1", userId: "user-9"}],
});

const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
    }
  });
};

const render = async (Screen: React.FC): Promise<ReturnType<typeof renderWithTheme>> => {
  const rendered = renderWithTheme(<Screen />);
  await flush();
  return rendered;
};

describe("Gateway admin screens", () => {
  beforeEach(() => {
    bulk = false;
    failLoad = false;
    failSave = false;
    saved.length = 0;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const isSave = String(url).includes("savePolicy");
      if (isSave) {
        saved.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({data: {}}), {
          headers: {"Content-Type": "application/json"},
          status: failSave ? 409 : 200,
        });
      }
      return new Response(JSON.stringify({data: makePolicy()}), {
        headers: {"Content-Type": "application/json"},
        status: failLoad ? 500 : 200,
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("shows a load error", async () => {
    failLoad = true;
    const {getByTestId} = await render(GatewayOwners);
    expect(getByTestId("gateway-load-error")).toBeTruthy();
  });

  it("adds and removes owners and saves", async () => {
    const {getByTestId, queryByTestId} = await render(GatewayOwners);
    fireEvent.changeText(getByTestId("gateway-owner-input"), "user-2");
    fireEvent.press(getByTestId("gateway-owner-add-button"));
    await flush();
    expect(getByTestId("gateway-owner-user-2")).toBeTruthy();
    fireEvent.press(getByTestId("gateway-owner-remove-user-1"));
    await flush();
    expect(queryByTestId("gateway-owner-user-1")).toBeNull();
    fireEvent.press(getByTestId("gateway-save-button"));
    await flush();
    expect(saved[0]?.ownerIds).toEqual(["user-2"]);
    expect(getByTestId("gateway-message")).toBeTruthy();
  });

  it("reports a failed save", async () => {
    failSave = true;
    const {getByTestId} = await render(GatewayOwners);
    fireEvent.press(getByTestId("gateway-owner-remove-user-1"));
    await flush();
    fireEvent.press(getByTestId("gateway-save-button"));
    await flush();
    expect(getByTestId("gateway-message").props.children.join("")).toContain("Could not save");
  });

  it("enables all current connections", async () => {
    bulk = true;
    const {getByTestId, getByText} = await render(GatewayConnections);
    expect(getByText("Can change upstream data")).toBeTruthy();
    fireEvent.press(getByTestId("gateway-enable-all"));
    await flush();
    fireEvent.press(getByTestId("gateway-save-button"));
    await flush();
    expect(saved[0]?.enabledScopes).toEqual(["todos.read", "todos.write", "paused"]);
  });
  it("passes all enabled scopes for one app and allows clearing a machine", async () => {
    bulk = true;
    const app = await render(GatewayApps);
    fireEvent.press(app.getByTestId("gateway-apps-all-app-1"));
    await flush();
    fireEvent.press(app.getByTestId("gateway-save-button"));
    await flush();
    expect(saved[0]?.apps).toEqual([{clientId: "app-1", scopes: ["todos.read", "todos.write"]}]);
    expect(saved[0]?.machines).toEqual([]);
    app.unmount();
    const machine = await render(GatewayMachines);
    fireEvent.press(machine.getByTestId("gateway-machines-all-tok-1"));
    await flush();
    fireEvent.press(machine.getByTestId("gateway-machines-clear-tok-1"));
    await flush();
    fireEvent.press(machine.getByTestId("gateway-save-button"));
    await flush();
    expect(saved[1]?.machines).toEqual([]);
  });
  it("toggles a connection", async () => {
    const {getByTestId} = await render(GatewayConnections);
    fireEvent.press(getByTestId("gateway-connection-toggle-Todos"));
    await flush();
    fireEvent.press(getByTestId("gateway-save-button"));
    await flush();
    expect(saved[0]?.enabledScopes).toEqual(["todos.read"]);
  });

  it("removes then restores an app permission, asserting each transition", async () => {
    const {getByTestId, getByText, queryByText} = await render(GatewayApps);
    expect(getByText("Allowed · Remove permission")).toBeTruthy();
    fireEvent.press(getByTestId("gateway-apps-scope-app-1-Todos"));
    await flush();
    expect(getByText("Allow permission")).toBeTruthy();
    expect(queryByText("Allowed · Remove permission")).toBeNull();
    fireEvent.press(getByTestId("gateway-save-button"));
    await flush();
    expect(saved[0]?.apps).toEqual([]);
  });

  it("restores a removed app permission before saving", async () => {
    const {getByTestId, getByText} = await render(GatewayApps);
    fireEvent.press(getByTestId("gateway-apps-scope-app-1-Todos"));
    await flush();
    fireEvent.press(getByTestId("gateway-apps-scope-app-1-Todos"));
    await flush();
    expect(getByText("Allowed · Remove permission")).toBeTruthy();
    fireEvent.press(getByTestId("gateway-save-button"));
    await flush();
    expect(saved[0]?.apps).toEqual([{clientId: "app-1", scopes: ["todos.read"]}]);
  });

  it("grants a service token permission", async () => {
    const {getByTestId, getByText} = await render(GatewayMachines);
    expect(getByText("Build bot")).toBeTruthy();
    expect(getByText("Token ID · tok-1")).toBeTruthy();
    expect(getByText("User ID · user-9")).toBeTruthy();
    fireEvent.press(getByTestId("gateway-machines-scope-tok-1-Todos"));
    await flush();
    fireEvent.press(getByTestId("gateway-save-button"));
    await flush();
    expect(saved[0]?.machines).toEqual([{clientId: "tok-1", scopes: ["todos.read"]}]);
  });
});
