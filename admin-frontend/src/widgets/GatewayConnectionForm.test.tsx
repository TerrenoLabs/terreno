import {describe, expect, it, mock} from "bun:test";
import {act, fireEvent} from "@testing-library/react-native";
import {renderWithTheme} from "../../../ui/src/test-utils";
import {type GatewayConnection, GatewayConnectionForm} from "./GatewayConnectionForm";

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
    const {getByTestId} = renderWithTheme(
      <GatewayConnectionForm isSaving={false} onCancel={() => {}} onSubmit={onSubmit} />
    );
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
        onSubmit={() => {}}
      />
    );
    expect(getByTestId("gateway-connection-error")).toBeTruthy();
    await press(getByTestId("gateway-connection-form-cancel"));
    expect(onCancel).toHaveBeenCalled();
  });
});
