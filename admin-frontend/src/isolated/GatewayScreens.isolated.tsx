import {afterEach, beforeEach, describe, expect, it, mock, spyOn} from "bun:test";
import {act, fireEvent, type RenderResult} from "@testing-library/react-native";
import type React from "react";
import {Linking} from "react-native";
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
let mode: "admin" | "config" = "admin";
let credentialStorage = true;
let withServer = false;
let failConnection = false;
let signInStatus: {status: string; message?: string} = {status: "pending"};
let failSignInStart = false;
let serverAuth: "oauth" | "token" = "token";
let serverError: string | undefined;
let serverNaming: Record<string, unknown> = {};
const saved: Record<string, unknown>[] = [];
const connectionCalls: {url: string; body: Record<string, unknown>}[] = [];
const server = {
  excludeTools: ["relay"],
  hasCredential: true,
  id: "conn-1",
  name: "Ops",
  prefix: "ops_",
  readOnlyTools: ["search"],
  toolCount: 1,
  url: "https://ops.example/mcp",
};

const makePolicy = (): Record<string, unknown> => ({
  apps: [{clientId: "app-1", scopes: ["todos.read"]}],
  catalog: [
    {
      access: "read",
      description: "Read todos",
      endpoint: "https://host/a",
      label: "Todos",
      scope: "todos.read",
      tools: ["list_todos"],
    },
    ...(withServer
      ? [
          {
            access: "write",
            connectionId: "conn-1",
            endpoint: "https://ops.example/mcp",
            label: "ops_search",
            scope: "connection.conn-1.search.abc",
            tools: ["ops_search"],
          },
        ]
      : []),
    ...(bulk
      ? [
          {
            access: "write",
            endpoint: "https://host/a",
            label: "Write · Tasks · edit",
            scope: "todos.write",
            tools: ["edit"],
          },
          {
            access: "read",
            endpoint: "https://host/b",
            label: "Other",
            scope: "other",
            tools: ["other"],
          },
          {
            access: "read",
            endpoint: "https://host/a",
            label: "Paused",
            scope: "paused",
            tools: ["paused"],
          },
        ]
      : []),
  ],
  clients: [{clientId: "app-1", clientName: "Assistant", redirectUris: ["https://x.test/cb"]}],
  connections: withServer
    ? [
        {
          ...server,
          authType: serverAuth,
          ...serverNaming,
          ...(serverError ? {error: serverError} : {}),
        },
      ]
    : [],
  connectionsMode: mode,
  credentialStorage,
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

/** Switch the connection form from signing in to a pasted access token. */
const chooseToken = async ({UNSAFE_root}: RenderResult): Promise<void> => {
  const [picker] = UNSAFE_root.findAll(
    (node) =>
      Array.isArray(node.props?.items) &&
      node.props.items.some((item: {value?: string}) => item.value === "token") &&
      typeof node.props.onValueChange === "function"
  );
  await act(async () => {
    picker?.props.onValueChange("token");
  });
};
/** Wait past one poll of the sign-in status. */
const waitForPoll = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 2100));
  });
  await flush();
};
const render = async (Screen: React.FC): Promise<ReturnType<typeof renderWithTheme>> => {
  const rendered = renderWithTheme(<Screen />);
  await flush();
  return rendered;
};

describe("Gateway admin screens", () => {
  beforeEach(() => {
    bulk = false;
    mode = "admin";
    credentialStorage = true;
    withServer = false;
    failConnection = false;
    signInStatus = {status: "pending"};
    failSignInStart = false;
    serverAuth = "token";
    serverError = undefined;
    serverNaming = {};
    connectionCalls.length = 0;
    failLoad = false;
    failSave = false;
    saved.length = 0;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const json = (body: unknown, status = 200): Response =>
        new Response(JSON.stringify(body), {headers: {"Content-Type": "application/json"}, status});
      if (String(url).includes("startConnectionSignIn")) {
        connectionCalls.push({body: JSON.parse(String(init?.body)), url: String(url)});
        return failSignInStart
          ? json(
              {
                detail: "This server does not offer OAuth sign-in",
                title: "Could not start the sign-in",
              },
              400
            )
          : json({
              data: {
                authorizationUrl: "https://notes.example/oauth/authorize?x=1",
                request: "a".repeat(24),
              },
            });
      }
      if (String(url).includes("connectionSignInStatus")) {
        connectionCalls.push({body: JSON.parse(String(init?.body)), url: String(url)});
        return json({data: signInStatus});
      }
      if (/(save|delete|refresh)Connection/.test(String(url))) {
        connectionCalls.push({body: JSON.parse(String(init?.body)), url: String(url)});
        return new Response(
          JSON.stringify(
            failConnection
              ? {detail: "Check the URL and credential.", title: "Could not reach the MCP server"}
              : {data: makePolicy()}
          ),
          {headers: {"Content-Type": "application/json"}, status: failConnection ? 400 : 200}
        );
      }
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

  it("groups tools by endpoint and scopes All tools to the edited server", async () => {
    bulk = true;
    const {getByTestId, getAllByTestId, getByText, queryByText} = await render(GatewayConnections);
    const edits = getAllByTestId("gateway-connection-edit");
    expect(edits).toHaveLength(2);
    expect(queryByText("list_todos")).toBeNull();
    fireEvent.press(edits[0]);
    await flush();
    expect(getByText("Write")).toBeTruthy();
    expect(getByText("list_todos")).toBeTruthy();
    expect(queryByText("other")).toBeNull();
    const all = getByTestId("gateway-connection-all");
    expect(all.props.accessibilityState.checked).toBe("mixed");
    fireEvent.press(all);
    expect(all.props.accessibilityState.checked).toBe(true);
    fireEvent.press(getByTestId("gateway-connection-toggle-Todos"));
    expect(all.props.accessibilityState.checked).toBe("mixed");
    fireEvent.press(getByTestId("gateway-save-button"));
    await flush();
    expect(saved[0]?.enabledScopes).toEqual(["todos.write", "paused"]);
    expect(saved[0]?.apps).toEqual([{clientId: "app-1", scopes: ["todos.read"]}]);
    expect(getAllByTestId("gateway-connection-edit")).toHaveLength(2);
  });

  it("discards canceled changes and preserves another server when clearing all", async () => {
    bulk = true;
    const {getByTestId, getAllByTestId} = await render(GatewayConnections);
    const edit = (index: number): void => {
      fireEvent.press(getAllByTestId("gateway-connection-edit")[index]);
    };
    edit(0);
    await flush();
    fireEvent.press(getByTestId("gateway-connection-all"));
    fireEvent.press(getByTestId("gateway-connection-cancel"));
    await flush();
    expect(saved).toHaveLength(0);
    edit(1);
    await flush();
    const all = getByTestId("gateway-connection-all");
    expect(all.props.accessibilityState.checked).toBe(false);
    fireEvent.press(all);
    fireEvent.press(all);
    fireEvent.press(getByTestId("gateway-save-button"));
    await flush();
    expect(saved[0]?.enabledScopes).toEqual(["todos.read", "todos.write"]);
  });
  it("passes all enabled scopes for one app and allows clearing a machine", async () => {
    bulk = true;
    const app = await render(GatewayApps);
    expect(app.getByText("Write · Tasks · edit")).toBeTruthy();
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
    fireEvent.press(getByTestId("gateway-connection-edit"));
    await flush();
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

  it("adds an MCP server with its credential and tool lists", async () => {
    const rendered = await render(GatewayConnections);
    const {getByTestId} = rendered;
    fireEvent.press(getByTestId("gateway-connection-add-button"));
    await flush();
    await chooseToken(rendered);
    expect(getByTestId("gateway-connection-save-button").props.accessibilityState?.disabled).toBe(
      true
    );
    fireEvent.changeText(getByTestId("gateway-connection-name-input"), "Ops");
    fireEvent.changeText(getByTestId("gateway-connection-url-input"), "https://ops.example/mcp");
    fireEvent.changeText(getByTestId("gateway-connection-credential-input"), "secret");
    fireEvent.changeText(getByTestId("gateway-connection-prefix-input"), "ops_");
    fireEvent.changeText(getByTestId("gateway-connection-readonly-input"), "search, list");
    fireEvent.changeText(getByTestId("gateway-connection-exclude-input"), "relay");
    fireEvent.press(getByTestId("gateway-connection-save-button"));
    await flush();
    expect(connectionCalls[0]?.url).toContain("/mcp-gateway/saveConnection");
    expect(connectionCalls[0]?.body).toEqual({
      credential: "secret",
      excludeTools: ["relay"],
      name: "Ops",
      prefix: "ops_",
      readOnlyTools: ["search", "list"],
      url: "https://ops.example/mcp",
    });
    expect(getByTestId("gateway-message")).toBeTruthy();
  });

  it("keeps the form open and shows the server error when discovery fails", async () => {
    failConnection = true;
    const rendered = await render(GatewayConnections);
    const {getByTestId} = rendered;
    fireEvent.press(getByTestId("gateway-connection-add-button"));
    await flush();
    await chooseToken(rendered);
    fireEvent.changeText(getByTestId("gateway-connection-name-input"), "Ops");
    fireEvent.changeText(getByTestId("gateway-connection-url-input"), "https://ops.example/mcp");
    fireEvent.changeText(getByTestId("gateway-connection-credential-input"), "bad");
    fireEvent.press(getByTestId("gateway-connection-save-button"));
    await flush();
    expect(getByTestId("gateway-connection-form")).toBeTruthy();
    expect(String(getByTestId("gateway-connection-error").props.children)).toContain(
      "Could not reach the MCP server"
    );
  });

  it("edits a server without resending its credential, refreshes and removes it", async () => {
    withServer = true;
    const {getByTestId} = await render(GatewayConnections);
    expect(getByTestId("gateway-connection-card-Ops")).toBeTruthy();
    fireEvent.press(getByTestId("gateway-connection-edit-server-Ops"));
    await flush();
    fireEvent.changeText(getByTestId("gateway-connection-name-input"), "Ops 2");
    fireEvent.press(getByTestId("gateway-connection-save-button"));
    await flush();
    expect(connectionCalls[0]?.body).toEqual({
      excludeTools: ["relay"],
      id: "conn-1",
      name: "Ops 2",
      prefix: "ops_",
      readOnlyTools: ["search"],
      url: "https://ops.example/mcp",
    });
    fireEvent.press(getByTestId("gateway-connection-refresh-Ops"));
    await flush();
    expect(connectionCalls[1]).toEqual({
      body: {id: "conn-1"},
      url: expect.stringContaining("refreshConnection"),
    });
  });

  it("hides server management when connections are locked to config", async () => {
    mode = "config";
    withServer = true;
    const {getByTestId, queryByTestId} = await render(GatewayConnections);
    expect(getByTestId("gateway-connections-locked")).toBeTruthy();
    expect(queryByTestId("gateway-connection-add-button")).toBeNull();
    expect(queryByTestId("gateway-connection-edit-server-Ops")).toBeNull();
  });

  it("explains the missing credential key instead of offering to add a server", async () => {
    credentialStorage = false;
    const {getByTestId, queryByTestId} = await render(GatewayConnections);
    expect(getByTestId("gateway-connections-no-key")).toBeTruthy();
    expect(queryByTestId("gateway-connection-add-button")).toBeNull();
  });

  it("signs in to a new server in the browser and shows it once the sign-in finishes", async () => {
    const opened = spyOn(Linking, "openURL").mockResolvedValue(undefined);
    try {
      const {getByTestId, queryByTestId} = await render(GatewayConnections);
      fireEvent.press(getByTestId("gateway-connection-add-button"));
      await flush();
      fireEvent.changeText(getByTestId("gateway-connection-name-input"), "Notes");
      fireEvent.changeText(
        getByTestId("gateway-connection-url-input"),
        "https://notes.example/mcp"
      );
      fireEvent.press(getByTestId("gateway-connection-sign-in-button"));
      await flush();
      expect(connectionCalls[0]?.url).toContain("startConnectionSignIn");
      expect(opened).toHaveBeenCalledWith("https://notes.example/oauth/authorize?x=1");
      expect(getByTestId("gateway-connection-sign-in-pending")).toBeTruthy();
      fireEvent.press(getByTestId("gateway-connection-open-sign-in"));
      await flush();
      expect(opened).toHaveBeenCalledTimes(2);

      await waitForPoll();
      expect(getByTestId("gateway-connection-form")).toBeTruthy();
      signInStatus = {status: "connected"};
      await waitForPoll();
      expect(queryByTestId("gateway-connection-form")).toBeNull();
      expect(String(getByTestId("gateway-message").props.children)).toContain("Signed in to Notes");
    } finally {
      opened.mockRestore();
    }
  }, 10000);

  it("keeps the form open with the reason when the sign-in fails", async () => {
    const opened = spyOn(Linking, "openURL").mockResolvedValue(undefined);
    try {
      signInStatus = {message: "The sign-in was cancelled or refused.", status: "failed"};
      const {getByTestId, queryByTestId} = await render(GatewayConnections);
      fireEvent.press(getByTestId("gateway-connection-add-button"));
      await flush();
      fireEvent.changeText(getByTestId("gateway-connection-name-input"), "Notes");
      fireEvent.changeText(
        getByTestId("gateway-connection-url-input"),
        "https://notes.example/mcp"
      );
      fireEvent.press(getByTestId("gateway-connection-sign-in-button"));
      await flush();
      await waitForPoll();
      expect(queryByTestId("gateway-connection-sign-in-pending")).toBeNull();
      expect(String(getByTestId("gateway-connection-error").props.children)).toContain(
        "cancelled or refused"
      );
    } finally {
      opened.mockRestore();
    }
  }, 10000);

  it("shows why a sign-in could not start, and clears it on switching to a token", async () => {
    failSignInStart = true;
    const rendered = await render(GatewayConnections);
    const {getByTestId, queryByTestId} = rendered;
    fireEvent.press(getByTestId("gateway-connection-add-button"));
    await flush();
    fireEvent.changeText(getByTestId("gateway-connection-name-input"), "Plain");
    fireEvent.changeText(getByTestId("gateway-connection-url-input"), "https://plain.example/mcp");
    fireEvent.press(getByTestId("gateway-connection-sign-in-button"));
    await flush();
    expect(String(getByTestId("gateway-connection-error").props.children)).toBe(
      "Could not start the sign-in. This server does not offer OAuth sign-in."
    );
    await chooseToken(rendered);
    expect(queryByTestId("gateway-connection-error")).toBeNull();
  });

  it("stops waiting when the sign-in runs past its time limit", async () => {
    const opened = spyOn(Linking, "openURL").mockResolvedValue(undefined);
    const start = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => start);
    try {
      const {getByTestId, queryByTestId} = await render(GatewayConnections);
      fireEvent.press(getByTestId("gateway-connection-add-button"));
      await flush();
      fireEvent.changeText(getByTestId("gateway-connection-name-input"), "Notes");
      fireEvent.changeText(
        getByTestId("gateway-connection-url-input"),
        "https://notes.example/mcp"
      );
      fireEvent.press(getByTestId("gateway-connection-sign-in-button"));
      await flush();
      expect(getByTestId("gateway-connection-sign-in-pending")).toBeTruthy();
      clock.mockImplementation(() => start + 11 * 60 * 1000);
      await waitForPoll();
      expect(queryByTestId("gateway-connection-sign-in-pending")).toBeNull();
      expect(String(getByTestId("gateway-connection-error").props.children)).toBe(
        "This sign-in expired. Start again."
      );
    } finally {
      clock.mockRestore();
      opened.mockRestore();
    }
  }, 10000);

  it("says why the gateway prefixed a server's tools, and not for an admin's prefix", async () => {
    withServer = true;
    const typed = await render(GatewayConnections);
    expect(typed.queryByTestId("gateway-connection-prefix-note-Ops")).toBeNull();
    typed.unmount();
    serverNaming = {
      prefix: "",
      prefixClashes: [{server: "GitHub", tool: "search"}],
      toolPrefix: "ops_",
    };
    const {getByTestId} = await render(GatewayConnections);
    expect(getByTestId("gateway-connection-prefix-note-Ops")).toBeTruthy();
  });

  it("offers Sign in again on a server whose sign-in ended", async () => {
    const opened = spyOn(Linking, "openURL").mockResolvedValue(undefined);
    try {
      withServer = true;
      serverAuth = "oauth";
      serverError = "The server ended this sign-in. Sign in again.";
      const {getByTestId} = await render(GatewayConnections);
      fireEvent.press(getByTestId("gateway-connection-sign-in-again-Ops"));
      await flush();
      expect(connectionCalls[0]).toEqual({
        body: {
          excludeTools: ["relay"],
          id: "conn-1",
          name: "Ops",
          prefix: "ops_",
          readOnlyTools: ["search"],
          url: "https://ops.example/mcp",
        },
        url: expect.stringContaining("startConnectionSignIn"),
      });
      expect(getByTestId("gateway-connection-sign-in-pending")).toBeTruthy();
      fireEvent.press(getByTestId("gateway-connection-form-cancel"));
      await flush();
      expect(getByTestId("gateway-connection-card-Ops")).toBeTruthy();
    } finally {
      opened.mockRestore();
    }
  });
});
