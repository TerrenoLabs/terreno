import {describe, expect, it, mock} from "bun:test";
import {act, fireEvent, render} from "@testing-library/react-native";

import type {WorkspaceOption} from "@/hooks/useWorkspace";

import {WorkspacePicker} from "./WorkspacePicker";

const OPTIONS: WorkspaceOption[] = [
  {id: null, name: "Personal"},
  {id: "org-acme", name: "Acme"},
  {id: "org-globex", name: "Globex"},
];

const openPicker = async (view: ReturnType<typeof render>): Promise<void> => {
  await act(async () => {
    fireEvent.press(view.getByTestId("web_picker"));
  });
};

describe("WorkspacePicker", () => {
  it("labels the field Workspace and shows Personal when no organization is picked", () => {
    const view = render(
      <WorkspacePicker onChange={mock()} options={OPTIONS} testID="studio-workspace" value={null} />
    );
    expect(view.getByText("Workspace")).toBeTruthy();
    expect(view.getByTestId("studio-workspace")).toBeTruthy();
    expect(view.getByTestId("text_input").props.children).toBe("Personal");
  });

  it("shows the picked organization's name", () => {
    const view = render(
      <WorkspacePicker
        onChange={mock()}
        options={OPTIONS}
        testID="studio-workspace"
        value="org-globex"
      />
    );
    expect(view.getByTestId("text_input").props.children).toBe("Globex");
  });

  it("lists Personal first, then each organization", async () => {
    const view = render(
      <WorkspacePicker onChange={mock()} options={OPTIONS} testID="studio-workspace" value={null} />
    );
    await openPicker(view);
    const optionIds = view
      .getAllByTestId(/^web_dropdown_option_/)
      .map((node) => node.props.testID as string);
    expect(optionIds).toEqual([
      "web_dropdown_option_personal",
      "web_dropdown_option_org-acme",
      "web_dropdown_option_org-globex",
    ]);
  });

  it("reports an organization's id when one is picked", async () => {
    const onChange = mock();
    const view = render(
      <WorkspacePicker
        onChange={onChange}
        options={OPTIONS}
        testID="studio-workspace"
        value={null}
      />
    );
    await openPicker(view);
    await act(async () => {
      fireEvent.press(view.getByTestId("web_dropdown_option_org-acme"));
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("org-acme");
  });

  it("reports null when Personal is picked", async () => {
    const onChange = mock();
    const view = render(
      <WorkspacePicker
        onChange={onChange}
        options={OPTIONS}
        testID="studio-workspace"
        value="org-acme"
      />
    );
    await openPicker(view);
    await act(async () => {
      fireEvent.press(view.getByTestId("web_dropdown_option_personal"));
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(null);
  });
});
