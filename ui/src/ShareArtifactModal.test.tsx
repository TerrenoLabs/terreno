import {describe, expect, it, mock} from "bun:test";
import {act, fireEvent, waitFor, within} from "@testing-library/react-native";

import {ShareArtifactModal} from "./ShareArtifactModal";
import {renderWithTheme} from "./test-utils";

// Assumption: a personal artifact has neither organizationId nor workspaceName. A workspace
// artifact has at least one of them. New people default to the Editor role (design snapshot).
const workspaceArtifact = {
  _id: "a1",
  access: [
    {email: "alex@example.com", role: "editor" as const, userId: "u1"},
    {email: "sam@example.com", role: "viewer" as const, userId: "u2"},
  ],
  kind: "image",
  name: "Bake sale poster",
  organizationId: "org1",
  visibility: "workspace" as const,
  workspaceName: "Acme Studio",
};

const personalArtifact = {
  _id: "a2",
  access: [],
  kind: "image",
  name: "Bake sale poster",
  visibility: "restricted" as const,
};

const setup = (
  artifact: Record<string, unknown> = workspaceArtifact,
  onSaveImpl: (payload: unknown) => Promise<void> = async () => {}
): {
  onDismiss: ReturnType<typeof mock>;
  onSave: ReturnType<typeof mock>;
  view: ReturnType<typeof renderWithTheme>;
} => {
  const onSave = mock(onSaveImpl);
  const onDismiss = mock(() => {});
  const view = renderWithTheme(
    <ShareArtifactModal
      artifact={artifact as never}
      onDismiss={onDismiss}
      onSave={onSave as never}
      visible
    />
  );
  return {onDismiss, onSave, view};
};

const addPerson = async (
  view: ReturnType<typeof renderWithTheme>,
  email: string
): Promise<void> => {
  fireEvent.changeText(view.getByTestId("share-email"), email);
  fireEvent.press(view.getByTestId("share-add"));
  await waitFor(() => expect(view.getByTestId(`share-remove-${email}`)).toBeTruthy());
};

describe("ShareArtifactModal", () => {
  it("lists the people who already have access, each with a remove button", () => {
    const {view} = setup();
    expect(view.getByText("alex@example.com")).toBeTruthy();
    expect(view.getByText("sam@example.com")).toBeTruthy();
    expect(view.getByTestId("share-remove-alex@example.com")).toBeTruthy();
    expect(view.getByTestId("share-remove-sam@example.com")).toBeTruthy();
  });

  it("shows each person's role in their row", () => {
    const {view} = setup();
    const alexRow = view.getByTestId("share-entry-alex@example.com");
    const samRow = view.getByTestId("share-entry-sam@example.com");
    expect(within(alexRow).getByText("Editor")).toBeTruthy();
    expect(within(samRow).getByText("Viewer")).toBeTruthy();
  });

  it("adds a valid email as editor and saves it in the access list", async () => {
    const {onSave, view} = setup();
    await addPerson(view, "new@example.com");
    fireEvent.press(view.getByTestId("share-save"));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const payload = onSave.mock.calls[0][0] as {access: {email: string; role: string}[]};
    expect(payload.access).toContainEqual({email: "new@example.com", role: "editor"});
    expect(payload.access).toContainEqual({email: "alex@example.com", role: "editor"});
    expect(payload.access).toContainEqual({email: "sam@example.com", role: "viewer"});
  });

  it("does not add an invalid email, so Add is disabled", async () => {
    const {onSave, view} = setup();
    fireEvent.changeText(view.getByTestId("share-email"), "not-an-email");
    expect(view.getByTestId("share-add").props.accessibilityState?.disabled).toBe(true);
    fireEvent.press(view.getByTestId("share-add"));
    expect(view.queryByTestId("share-remove-not-an-email")).toBeNull();
    fireEvent.press(view.getByTestId("share-save"));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const payload = onSave.mock.calls[0][0] as {access: {email: string}[]};
    expect(payload.access.map((entry) => entry.email)).not.toContain("not-an-email");
  });

  it("does not add an empty email", async () => {
    const {view} = setup();
    fireEvent.press(view.getByTestId("share-add"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(view.queryByTestId("share-remove-")).toBeNull();
  });

  it("removing a person drops them from the saved list", async () => {
    const {onSave, view} = setup();
    fireEvent.press(view.getByTestId("share-remove-alex@example.com"));
    await waitFor(() => expect(view.queryByTestId("share-remove-alex@example.com")).toBeNull());
    fireEvent.press(view.getByTestId("share-save"));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const payload = onSave.mock.calls[0][0] as {access: {email: string}[]};
    expect(payload.access.map((entry) => entry.email)).toEqual(["sam@example.com"]);
  });

  it("closes once onSave resolves", async () => {
    const {onDismiss, onSave, view} = setup();
    fireEvent.press(view.getByTestId("share-save"));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
  });

  it("shows the server error inline and stays open when onSave rejects", async () => {
    const {onDismiss, onSave, view} = setup(workspaceArtifact, async () => {
      throw new Error("Couldn't share with that email");
    });
    fireEvent.press(view.getByTestId("share-save"));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(view.getByText("Couldn't share with that email")).toBeTruthy());
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("prefers an ApiError-style data.title over the generic message", async () => {
    const error = Object.assign(new Error("Request failed"), {
      data: {title: "Couldn't share with that email"},
      status: 400,
    });
    const {onDismiss, view} = setup(workspaceArtifact, async () => {
      throw error;
    });
    fireEvent.press(view.getByTestId("share-save"));
    await waitFor(() => expect(view.getByText("Couldn't share with that email")).toBeTruthy());
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("shows no visibility choice for a personal artifact", () => {
    const {view} = setup(personalArtifact);
    expect(view.queryByText("Who can see it")).toBeNull();
    expect(view.queryByText("Everyone in workspace")).toBeNull();
    expect(view.queryByText("Only people listed")).toBeNull();
  });

  it("shows the visibility choice for a workspace artifact", () => {
    const {view} = setup();
    expect(view.getByText("Who can see it")).toBeTruthy();
    expect(view.getByText("Everyone in workspace")).toBeTruthy();
    expect(view.getByText("Only people listed")).toBeTruthy();
  });

  it("sends the changed visibility in onSave", async () => {
    const {onSave, view} = setup();
    fireEvent.press(view.getByText("Only people listed"));
    fireEvent.press(view.getByTestId("share-save"));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect((onSave.mock.calls[0][0] as {visibility: string}).visibility).toBe("restricted");
  });

  it("sends the unchanged visibility when it is not touched", async () => {
    const {onSave, view} = setup();
    fireEvent.press(view.getByTestId("share-save"));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect((onSave.mock.calls[0][0] as {visibility: string}).visibility).toBe("workspace");
  });
});

describe("ShareArtifactModal role picker", () => {
  it("adds a person as Viewer when the role is switched before Add", async () => {
    const {onSave, view} = setup(personalArtifact);
    // SelectField renders the iOS picker in tests (Platform.OS is "ios"), as CustomSelectField tests drive it.
    await act(async () => {
      fireEvent(view.getByTestId("ios_picker"), "onValueChange", "viewer", 1);
    });
    await addPerson(view, "viewer@example.com");
    fireEvent.press(view.getByTestId("share-save"));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0]).toEqual({
      access: [{email: "viewer@example.com", role: "viewer"}],
      visibility: "restricted",
    });
  });
});
