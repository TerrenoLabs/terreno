import {afterEach, describe, expect, it, mock} from "bun:test";
import {act, fireEvent, waitFor} from "@testing-library/react-native";
import {Platform, UIManager} from "react-native";
import {FilePickerButton} from "../FilePickerButton";
import {FileViewer} from "../FileViewer";
import {FileViewerButton} from "../FileViewerButton";
import {renderWithTheme} from "../test-utils";

const preview = mock(async () => {});
const shareAsync = mock(async () => {});
mock.module("expo-file-system", () => ({
  File: class {
    preview = preview;
    size = 12;
    async bytes(): Promise<Uint8Array> {
      return new TextEncoder().encode("Preview text");
    }
  },
}));
mock.module("expo-sharing", () => ({shareAsync}));
const original = Platform.OS;
afterEach(() => {
  Platform.OS = original;
  preview.mockClear();
  shareAsync.mockClear();
});
const file = {mimeType: "text/plain", name: "notes.txt", uri: "file:///notes.txt"};
describe("FileViewer", () => {
  it("reads the selected file locally and opens Android's viewer only by request", async () => {
    Platform.OS = "android";
    const view = renderWithTheme(<FileViewerButton />);
    act(() => {
      view.UNSAFE_getByType(FilePickerButton).props.onFilesSelected([file]);
    });
    expect(await view.findByText("Preview text")).toBeTruthy();
    expect(preview).not.toHaveBeenCalled();
    fireEvent.press(view.getByText("Open externally"));
    await waitFor(() =>
      expect(preview).toHaveBeenCalledWith({mimeType: file.mimeType, title: file.name})
    );
    fireEvent.press(view.getByText("Close"));
    await waitFor(() => expect(view.queryByText("Preview text")).toBeNull());
  });
  it("keeps the original accessible on iOS after a failed preview", async () => {
    Platform.OS = "ios";
    const view = renderWithTheme(
      <FileViewer
        file={{...file, mimeType: "application/octet-stream", name: "broken.docx"}}
        onDismiss={() => {}}
      />
    );
    expect(await view.findByText("Preview unavailable for this file.")).toBeTruthy();
    expect(shareAsync).not.toHaveBeenCalled();
    fireEvent.press(view.getByText("Open externally"));
    await waitFor(() =>
      expect(shareAsync).toHaveBeenCalledWith(
        file.uri,
        expect.objectContaining({dialogTitle: "Open with"})
      )
    );
  });
});

mock.module("react-native-pdf-renderer", () => ({
  default: ({source}: {source: string}) => <span>{source}</span>,
}));

describe("PDF preview surfaces", () => {
  it("passes local PDF files to the embedded native view", async () => {
    const {PdfPreview} = await import("../PdfPreview.native");
    Object.assign(UIManager, {hasViewManagerConfig: () => true});
    const view = renderWithTheme(<PdfPreview onError={() => {}} uri="file:///local.pdf" />);
    await waitFor(() => expect(view.toJSON()).toMatchObject({children: ["file:///local.pdf"]}));
  });
  it("reports a missing native renderer for external handoff", async () => {
    const {PdfPreview} = await import("../PdfPreview.native");
    Object.assign(UIManager, {hasViewManagerConfig: () => false});
    const onError = mock(() => {});
    renderWithTheme(<PdfPreview onError={onError} uri="file:///local.pdf" />);
    expect(onError).toHaveBeenCalledTimes(1);
  });
  it("embeds only PDF data URLs on web", async () => {
    const {PdfPreview} = await import("../PdfPreview");
    const uri = "data:application/pdf;base64,JVBERi0=";
    const view = renderWithTheme(<PdfPreview onError={() => {}} uri={uri} />);
    expect(view.toJSON()).toMatchObject({props: {src: uri}});
    const generic = renderWithTheme(
      <PdfPreview onError={() => {}} uri="data:application/octet-stream;base64,JVBERi0=" />
    );
    expect(generic.toJSON()).toMatchObject({props: {src: uri}});
    const invalid = renderWithTheme(
      <PdfPreview onError={() => {}} uri="data:text/html;base64,AAAA" />
    );
    expect(invalid.getByText("PDF preview unavailable.")).toBeTruthy();
  });
});
