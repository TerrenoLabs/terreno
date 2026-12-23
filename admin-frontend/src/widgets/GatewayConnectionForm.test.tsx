import {describe, expect, it, mock} from "bun:test";
import {act, fireEvent, type RenderResult} from "@testing-library/react-native";
import {renderWithTheme} from "../../../ui/src/test-utils";
import {
  describeChosenPrefix,
  type GatewayConnection,
  GatewayConnectionForm,
} from "./GatewayConnectionForm";

const existing: GatewayConnection = {
  excludeTools: ["relay"],
  hasCredential: true,
  id: "conn-1",
  name: "Ops",
  prefix: "ops_",
  readOnlyTools: ["search", "list"],
  toolCount: 2,
  url: "https://ops.example/mcp",
};

const oauthServer: GatewayConnection = {...existing, authType: "oauth", id: "conn-2"};

/** Pick how the gateway signs in, through the select's picker. */
const chooseMethod = async ({UNSAFE_root}: RenderResult, value: "oauth" | "token") => {
  const [picker] = UNSAFE_root.findAll(
    (node) =>
      Array.isArray(node.props?.items) &&
      node.props.items.some((item: {value?: string}) => item.value === "token") &&
      typeof node.props.onValueChange === "function"
  );
  await act(async () => {
    picker?.props.onValueChange(value);
  });
};

const press = async (element: Parameters<typeof fireEvent.press>[0]): Promise<void> => {
  fireEvent.press(element);
  await act(async () => {
    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
    }
  });
};

describe("GatewayConnectionForm", () => {
  it("requires a credential for a new server and sends trimmed, split fields", async () => {
    const onSubmit = mock(() => {});
    const rendered = renderWithTheme(
      <GatewayConnectionForm
        isSaving={false}
        onCancel={() => {}}
        onSignIn={() => {}}
        onSubmit={onSubmit}
      />
    );
    const {getByTestId} = rendered;
    await chooseMethod(rendered, "token");
    fireEvent.changeText(getByTestId("gateway-connection-name-input"), " Ops ");
    fireEvent.changeText(getByTestId("gateway-connection-url-input"), "https://ops.example/mcp");
    await press(getByTestId("gateway-connection-save-button"));
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.changeText(getByTestId("gateway-connection-credential-input"), " secret ");
    fireEvent.changeText(getByTestId("gateway-connection-readonly-input"), "search,\nlist  get");
    await press(getByTestId("gateway-connection-save-button"));
    expect(onSubmit).toHaveBeenCalledWith({
      credential: "secret",
      excludeTools: [],
      name: "Ops",
      prefix: "",
      readOnlyTools: ["search", "list", "get"],
      url: "https://ops.example/mcp",
    });
  });

  it("edits an existing server without resending its credential", async () => {
    const onSubmit = mock(() => {});
    const {getByTestId, getByText} = renderWithTheme(
      <GatewayConnectionForm
        connection={existing}
        isSaving={false}
        onCancel={() => {}}
        onSignIn={() => {}}
        onSubmit={onSubmit}
      />
    );
    expect(getByText("Edit Ops")).toBeTruthy();
    await press(getByTestId("gateway-connection-save-button"));
    expect(onSubmit).toHaveBeenCalledWith({
      excludeTools: ["relay"],
      id: "conn-1",
      name: "Ops",
      prefix: "ops_",
      readOnlyTools: ["search", "list"],
      url: "https://ops.example/mcp",
    });
  });

  it("shows the save error and cancels", async () => {
    const onCancel = mock(() => {});
    const {getByTestId} = renderWithTheme(
      <GatewayConnectionForm
        error="Could not reach the MCP server"
        isSaving={false}
        onCancel={onCancel}
        onSignIn={() => {}}
        onSubmit={() => {}}
      />
    );
    expect(getByTestId("gateway-connection-error")).toBeTruthy();
    await press(getByTestId("gateway-connection-form-cancel"));
    expect(onCancel).toHaveBeenCalled();
  });

  it("signs in to a new server by default, with no token field", async () => {
    const onSignIn = mock(() => {});
    const onSubmit = mock(() => {});
    const {getByTestId, queryByTestId} = renderWithTheme(
      <GatewayConnectionForm
        isSaving={false}
        onCancel={() => {}}
        onSignIn={onSignIn}
        onSubmit={onSubmit}
      />
    );
    expect(queryByTestId("gateway-connection-credential-input")).toBeNull();
    await press(getByTestId("gateway-connection-sign-in-button"));
    expect(onSignIn).not.toHaveBeenCalled();
    fireEvent.changeText(getByTestId("gateway-connection-name-input"), "Notes");
    fireEvent.changeText(getByTestId("gateway-connection-url-input"), "https://notes.example/mcp");
    await press(getByTestId("gateway-connection-sign-in-button"));
    expect(onSignIn).toHaveBeenCalledWith({
      excludeTools: [],
      name: "Notes",
      prefix: "",
      readOnlyTools: [],
      url: "https://notes.example/mcp",
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("saves a signed-in server without signing in, or signs in again", async () => {
    const onSignIn = mock(() => {});
    const onSubmit = mock(() => {});
    const {getByTestId, getByText} = renderWithTheme(
      <GatewayConnectionForm
        connection={oauthServer}
        isSaving={false}
        onCancel={() => {}}
        onSignIn={onSignIn}
        onSubmit={onSubmit}
      />
    );
    expect(getByText("Sign in again")).toBeTruthy();
    await press(getByTestId("gateway-connection-save-button"));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({id: "conn-2"}));
    await press(getByTestId("gateway-connection-sign-in-button"));
    expect(onSignIn).toHaveBeenCalledWith(expect.objectContaining({id: "conn-2", name: "Ops"}));
  });

  it("needs a token to move a signed-in server to an access token", async () => {
    const onSubmit = mock(() => {});
    const rendered = renderWithTheme(
      <GatewayConnectionForm
        connection={oauthServer}
        isSaving={false}
        onCancel={() => {}}
        onSignIn={() => {}}
        onSubmit={onSubmit}
      />
    );
    await chooseMethod(rendered, "token");
    await press(rendered.getByTestId("gateway-connection-save-button"));
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.changeText(rendered.getByTestId("gateway-connection-credential-input"), "tok");
    await press(rendered.getByTestId("gateway-connection-save-button"));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({credential: "tok"}));
  });

  it("waits for the sign-in and reopens the sign-in page", async () => {
    const onOpenSignIn = mock(() => {});
    const {getByTestId} = renderWithTheme(
      <GatewayConnectionForm
        isSaving={false}
        onCancel={() => {}}
        onOpenSignIn={onOpenSignIn}
        onSignIn={() => {}}
        onSubmit={() => {}}
        signInUrl="https://notes.example/oauth/authorize"
      />
    );
    expect(getByTestId("gateway-connection-sign-in-pending")).toBeTruthy();
    await press(getByTestId("gateway-connection-open-sign-in"));
    expect(onOpenSignIn).toHaveBeenCalled();
  });
});

describe("describeChosenPrefix", () => {
  it("explains a prefix the gateway chose, and stays quiet for an admin's own", () => {
    expect(describeChosenPrefix(undefined)).toBeUndefined();
    expect(describeChosenPrefix({prefix: "", toolPrefix: ""})).toBeUndefined();
    expect(describeChosenPrefix({prefix: "ops_", toolPrefix: "ops_"})).toBeUndefined();
    expect(
      describeChosenPrefix({
        prefix: "",
        prefixClashes: [{server: "GitHub", tool: "search"}],
        toolPrefix: "linear_",
      })
    ).toBe("Tool names start with linear_ because another server already has search (GitHub).");
    const many = ["a", "b", "c", "d", "e"].map((tool) => ({server: "GitHub", tool}));
    expect(describeChosenPrefix({prefix: "", prefixClashes: many, toolPrefix: "x_"})).toBe(
      "Tool names start with x_ because another server already has a (GitHub), b (GitHub), c (GitHub) and 2 more."
    );
    expect(describeChosenPrefix({prefix: "", toolPrefix: "x_"})).toBe("Tool names start with x_.");
  });

  it("tells the admin why tools were prefixed when editing the server", () => {
    const {getByText} = renderWithTheme(
      <GatewayConnectionForm
        connection={{
          ...existing,
          prefix: "",
          prefixClashes: [{server: "GitHub", tool: "search"}],
          toolPrefix: "ops_",
        }}
        isSaving={false}
        onCancel={() => {}}
        onSignIn={() => {}}
        onSubmit={() => {}}
      />
    );
    expect(
      getByText(
        "Tool names start with ops_ because another server already has search (GitHub). Type a prefix to use another."
      )
    ).toBeTruthy();
  });
});
