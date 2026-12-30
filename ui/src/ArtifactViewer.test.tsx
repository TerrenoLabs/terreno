import {describe, expect, it, mock} from "bun:test";
import {fireEvent, waitFor} from "@testing-library/react-native";
import {Image} from "react-native";

import {ArtifactViewer} from "./ArtifactViewer";
import {renderWithTheme} from "./test-utils";

const v1 = {
  _id: "v1",
  displayUrl: "https://files.example.com/bake-sale-v1.png",
  mimeType: "image/png",
  version: 1,
};
const v2 = {
  _id: "v2",
  displayUrl: "https://files.example.com/bake-sale-v2.png",
  mimeType: "image/png",
  version: 2,
};
const v3 = {
  _id: "v3",
  displayUrl: "https://files.example.com/bake-sale-v3.png",
  mimeType: "image/png",
  version: 3,
};
const svgVersion = {
  _id: "s1",
  displayUrl: "https://files.example.com/logo.svg",
  mimeType: "image/svg+xml",
  svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
  version: 1,
};

const baseArtifact = {
  _id: "a1",
  currentVersion: v3,
  kind: "image" as const,
  name: "Bake sale poster",
  visibility: "workspace" as const,
};

type Role = "viewer" | "editor" | "owner";

const setup = (
  props: Record<string, unknown> = {},
  role: Role = "owner"
): {
  onDownload: ReturnType<typeof mock>;
  onRevise: ReturnType<typeof mock>;
  onSelectVersion: ReturnType<typeof mock>;
  onShare: ReturnType<typeof mock>;
  view: ReturnType<typeof renderWithTheme>;
} => {
  const onDownload = mock(() => {});
  const onRevise = mock(() => {});
  const onSelectVersion = mock(() => {});
  const onShare = mock(async (): Promise<void> => {});
  const view = renderWithTheme(
    <ArtifactViewer
      artifact={baseArtifact}
      onDownload={onDownload}
      onRevise={onRevise}
      onSelectVersion={onSelectVersion}
      onShare={onShare}
      role={role}
      versions={[v1, v2, v3]}
      {...(props as object)}
    />
  );
  return {onDownload, onRevise, onSelectVersion, onShare, view};
};

describe("ArtifactViewer", () => {
  it("shows the name and kind", () => {
    const {view} = setup();
    expect(view.getByTestId("artifact-viewer")).toBeTruthy();
    expect(view.getByText("Bake sale poster")).toBeTruthy();
    expect(view.getByText("image")).toBeTruthy();
  });

  it("shows the characters and template line", () => {
    const {view} = setup({
      artifact: {...baseArtifact, characters: ["Maya"], templateName: "Event poster"},
    });
    expect(view.getByText("Characters: Maya · Template: Event poster")).toBeTruthy();
  });

  it("joins several characters and omits the template when absent", () => {
    const {view} = setup({artifact: {...baseArtifact, characters: ["Maya", "Sam"]}});
    expect(view.getByText(/Characters: Maya, Sam/)).toBeTruthy();
    expect(view.queryByText(/Template:/)).toBeNull();
  });

  it("omits the characters and template line when neither is present", () => {
    const {view} = setup();
    expect(view.queryByText(/Characters:/)).toBeNull();
    expect(view.queryByText(/Template:/)).toBeNull();
  });

  it("shows 'You can edit' for editor and owner", () => {
    for (const role of ["editor", "owner"] as const) {
      const {view} = setup({}, role);
      expect(view.getByText(/You can edit/)).toBeTruthy();
      expect(view.queryByText(/You can view only/)).toBeNull();
      view.unmount();
    }
  });

  it("shows 'You can view only' for viewer", () => {
    const {view} = setup({}, "viewer");
    expect(view.getByText(/You can view only/)).toBeTruthy();
    expect(view.queryByText(/You can edit/)).toBeNull();
  });

  it("shows the workspace name in the role line", () => {
    const {view} = setup({artifact: {...baseArtifact, workspaceName: "Acme Studio"}}, "owner");
    expect(view.getByText(/Acme Studio/)).toBeTruthy();
  });

  it("turns Download off when the version has neither a file link nor markup", () => {
    const {view} = setup(
      {artifact: {...baseArtifact, currentVersion: {...v3, displayUrl: undefined}}},
      "viewer"
    );
    const button = view.getByTestId("artifact-viewer-download");
    expect(button.props.accessibilityState?.disabled ?? button.props["aria-disabled"]).toBe(true);
  });

  it("calls onDownload(currentVersion) once for every role", async () => {
    for (const role of ["viewer", "editor", "owner"] as const) {
      const {onDownload, view} = setup({}, role);
      fireEvent.press(view.getByTestId("artifact-viewer-download"));
      // Button awaits its haptic before onClick, so the call lands a tick after the press.
      await waitFor(() => expect(onDownload).toHaveBeenCalledTimes(1));
      expect(onDownload).toHaveBeenCalledWith(v3);
      view.unmount();
    }
  });

  it("viewer sees no share or revise", () => {
    const {view} = setup({}, "viewer");
    expect(view.queryByTestId("artifact-viewer-share")).toBeNull();
    expect(view.queryByTestId("artifact-viewer-revise")).toBeNull();
    expect(view.getByTestId("artifact-viewer-download")).toBeTruthy();
  });

  it("editor sees revise only", () => {
    const {view} = setup({}, "editor");
    expect(view.getByTestId("artifact-viewer-revise")).toBeTruthy();
    expect(view.queryByTestId("artifact-viewer-share")).toBeNull();
  });

  it("owner sees revise and share", () => {
    const {view} = setup({}, "owner");
    expect(view.getByTestId("artifact-viewer-revise")).toBeTruthy();
    expect(view.getByTestId("artifact-viewer-share")).toBeTruthy();
  });

  it("calls onRevise when pressed, and Share opens the modal instead of calling onShare", async () => {
    // T11: Share now opens ShareArtifactModal; onShare fires on the modal's Save (tested below).
    const {onRevise, onShare, view} = setup({}, "owner");
    fireEvent.press(view.getByTestId("artifact-viewer-revise"));
    fireEvent.press(view.getByTestId("artifact-viewer-share"));
    // Button awaits its haptic before onClick, so the calls land a tick after the press.
    await waitFor(() => expect(onRevise).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(view.getByTestId("share-save")).toBeTruthy());
    expect(onShare).not.toHaveBeenCalled();
  });

  it("hides revise and share for an owner when the handlers are not given", () => {
    const {view} = setup({onRevise: undefined, onShare: undefined}, "owner");
    expect(view.queryByTestId("artifact-viewer-revise")).toBeNull();
    expect(view.queryByTestId("artifact-viewer-share")).toBeNull();
  });

  it("renders a version strip and calls onSelectVersion(v1) when version 1 is pressed", async () => {
    const {onSelectVersion, view} = setup();
    expect(view.getByTestId("artifact-viewer-version-2")).toBeTruthy();
    expect(view.getByTestId("artifact-viewer-version-3")).toBeTruthy();
    fireEvent.press(view.getByTestId("artifact-viewer-version-1"));
    // Button awaits its haptic before onClick, so the call lands a tick after the press.
    await waitFor(() => expect(onSelectVersion).toHaveBeenCalledTimes(1));
    expect(onSelectVersion).toHaveBeenCalledWith(v1);
  });

  it("draws a raster version with an Image, not SvgFrame", () => {
    const {view} = setup();
    const images = view.UNSAFE_queryAllByType(Image);
    expect(images.some((image) => image.props.source?.uri === v3.displayUrl)).toBe(true);
    expect(view.queryAllByTestId(/-(drawing|img)$/)).toHaveLength(0);
  });

  it("renders SvgFrame for an svg version", () => {
    const {view} = setup({
      artifact: {...baseArtifact, currentVersion: svgVersion},
      versions: [svgVersion],
    });
    expect(view.queryAllByTestId(/-(drawing|img)$/).length).toBeGreaterThan(0);
  });

  it("shows an error when currentVersion is missing", () => {
    const {view} = setup({artifact: {...baseArtifact, currentVersion: undefined}, versions: []});
    expect(view.getByText("This artifact has no versions")).toBeTruthy();
  });

  it("shows a spinner while loading", async () => {
    const {view} = setup({loading: true});
    // Spinner appears after its 300 ms anti-flicker delay.
    await waitFor(() => expect(view.getByLabelText("Loading")).toBeTruthy());
  });

  it("shows no spinner when not loading", () => {
    const {view} = setup();
    expect(view.queryByLabelText("Loading")).toBeNull();
  });

  it("calls onClose when the close control is pressed", () => {
    const onClose = mock(() => {});
    const {view} = setup({onClose});
    fireEvent.press(view.getByLabelText("Close"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("ArtifactViewer share modal (T11)", () => {
  // The viewer now opens the share modal itself; onShare receives {visibility, access}.
  const sharedArtifact = {
    ...baseArtifact,
    access: [{email: "alex@example.com", role: "editor", userId: "u1"}],
    organizationId: "org1",
  };

  it("opens the share modal when Share is pressed, without calling onShare yet", async () => {
    const {onShare, view} = setup({artifact: sharedArtifact});
    expect(view.queryByTestId("share-save")).toBeNull();
    fireEvent.press(view.getByTestId("artifact-viewer-share"));
    await waitFor(() => expect(view.getByTestId("share-save")).toBeTruthy());
    expect(onShare).not.toHaveBeenCalled();
  });

  it("calls onShare with {visibility, access} when the modal is saved", async () => {
    const {onShare, view} = setup({artifact: sharedArtifact});
    fireEvent.press(view.getByTestId("artifact-viewer-share"));
    await waitFor(() => expect(view.getByTestId("share-save")).toBeTruthy());
    fireEvent.press(view.getByTestId("share-save"));
    await waitFor(() => expect(onShare).toHaveBeenCalledTimes(1));
    expect(onShare).toHaveBeenCalledWith({
      access: [{email: "alex@example.com", role: "editor"}],
      visibility: "workspace",
    });
    await waitFor(() => expect(view.queryByTestId("share-save")).toBeNull());
  });
});
