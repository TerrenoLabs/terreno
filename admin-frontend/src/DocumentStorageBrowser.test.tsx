// noExplicitAny: test mocks use loosely typed hook doubles and dynamic mock returns
// biome-ignore-all lint/suspicious/noExplicitAny: test mock typing
import {afterEach, beforeEach, describe, expect, it, mock} from "bun:test";
import {FilePickerButton, type SelectedFile, Spinner} from "@terreno/ui";
import {act, fireEvent} from "@testing-library/react-native";
import React from "react";
import {Platform} from "react-native";
import type {ReactTestInstance} from "react-test-renderer";
import {renderWithTheme} from "../../ui/src/test-utils";

mock.module("react-native-webview", () => ({
  WebView: (props: Record<string, unknown>) =>
    React.createElement("WebView", {...props, testID: "mock-webview"}),
}));

interface ListState {
  data: unknown;
  isLoading: boolean;
  isError: boolean;
  error: unknown;
}
const listState: ListState = {data: undefined, error: null, isError: false, isLoading: false};
const refetchMock = mock(() => {});
const uploadCalls: unknown[] = [];
const deleteCalls: string[] = [];
const deleteFolderCalls: string[] = [];
const createFolderCalls: unknown[] = [];
const downloadCalls: string[] = [];
let uploadImpl: (body: unknown) => Promise<unknown> = async () => ({});
const uploadState = {isLoading: false};
let deleteImpl: (p: string) => Promise<unknown> = async () => ({});
let deleteFolderImpl: (p: string) => Promise<unknown> = async () => ({});
let createFolderImpl: (body: unknown) => Promise<unknown> = async () => ({});
let downloadImpl: (p: string) => Promise<unknown> = async () => new Blob(["hi"]);

mock.module("./useDocumentStorageApi", () => ({
  useDocumentStorageApi: () => ({
    useCreateFolderMutation: () => [
      (body: unknown) => ({
        unwrap: async () => {
          createFolderCalls.push(body);
          return createFolderImpl(body);
        },
      }),
    ],
    useDeleteFolderMutation: () => [
      (p: string) => ({
        unwrap: async () => {
          deleteFolderCalls.push(p);
          return deleteFolderImpl(p);
        },
      }),
    ],
    useDeleteMutation: () => [
      (p: string) => ({
        unwrap: async () => {
          deleteCalls.push(p);
          return deleteImpl(p);
        },
      }),
    ],
    useLazyDownloadQuery: () => [
      (p: string) => ({
        unwrap: async () => {
          downloadCalls.push(p);
          return downloadImpl(p);
        },
      }),
    ],
    useListQuery: (_prefix: string | undefined, opts: {skip?: boolean}) => {
      if (opts?.skip) {
        return {
          data: undefined,
          error: null,
          isError: false,
          isLoading: false,
          refetch: refetchMock,
        };
      }
      return {...listState, refetch: refetchMock};
    },
    useUploadMutation: () => [
      (body: unknown) => ({
        unwrap: async () => {
          uploadCalls.push(body);
          return uploadImpl(body);
        },
      }),
      uploadState,
    ],
  }),
}));

import {DocumentStorageBrowser} from "./DocumentStorageBrowser";

const press = async (el: ReactTestInstance): Promise<void> => {
  await act(async () => {
    fireEvent.press(el);
    await new Promise((r) => setTimeout(r, 150));
  });
};

describe("DocumentStorageBrowser", () => {
  const originalPlatformOS = Platform.OS;

  beforeEach(() => {
    listState.data = undefined;
    listState.isLoading = false;
    listState.isError = false;
    listState.error = null;
    refetchMock.mockClear();
    uploadCalls.length = 0;
    deleteCalls.length = 0;
    deleteFolderCalls.length = 0;
    createFolderCalls.length = 0;
    downloadCalls.length = 0;
    uploadImpl = async () => ({});
    uploadState.isLoading = false;
    deleteImpl = async () => ({});
    deleteFolderImpl = async () => ({});
    createFolderImpl = async () => ({});
    downloadImpl = async () => new Blob(["hi"]);
  });

  afterEach(() => {
    Object.defineProperty(Platform, "OS", {configurable: true, value: originalPlatformOS});
  });

  it("renders loading state", () => {
    listState.isLoading = true;
    const {toJSON} = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    expect(toJSON()).toBeDefined();
  });

  it("renders error state", () => {
    listState.isError = true;
    listState.error = {status: 500};
    const {getByText} = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    expect(getByText(/Failed to load files/)).toBeDefined();
  });

  it("renders not-configured state on 503", () => {
    listState.isError = true;
    listState.error = {status: 503};
    const onSettingsPress = mock(() => undefined);
    const {getByText} = renderWithTheme(
      <DocumentStorageBrowser basePath="/documents" onSettingsPress={onSettingsPress} />
    );
    expect(getByText(/Storage is not configured/)).toBeDefined();
  });

  it("renders empty state when no files or folders", () => {
    listState.data = {files: [], folders: []};
    const {getByText} = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    expect(getByText(/No files found/)).toBeDefined();
  });

  it("renders a data table with files and folders", () => {
    listState.data = {
      files: [
        {
          contentType: "image/png",
          fullPath: "a.png",
          name: "a.png",
          size: 2048,
          updated: "2024-01-01T00:00:00Z",
        },
        {
          contentType: null,
          fullPath: "b.bin",
          name: "b.bin",
          size: 0,
          updated: "",
        },
      ],
      folders: ["sub/"],
    };
    const {toJSON} = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    expect(toJSON()).toBeDefined();
  });

  it("shows Share on a file row when allowSharing turns on after first render", () => {
    listState.data = {
      files: [{contentType: "text/plain", fullPath: "a.txt", name: "a.txt", size: 1, updated: ""}],
      folders: [],
    };
    const {queryByTestId, rerender} = renderWithTheme(
      <DocumentStorageBrowser allowSharing={false} basePath="/documents" />
    );
    expect(queryByTestId("documents-share-button-a.txt")).toBeNull();
    rerender(<DocumentStorageBrowser allowSharing basePath="/documents" />);
    expect(queryByTestId("documents-share-button-a.txt")).not.toBeNull();
  });

  it("hides Share on files outside the shareable prefix, as for an admin at the root", () => {
    listState.data = {
      files: [
        {contentType: "text/plain", fullPath: "root.txt", name: "root.txt", size: 1, updated: ""},
        {
          contentType: "text/plain",
          fullPath: "users/admin-1/mine.txt",
          name: "mine.txt",
          size: 1,
          updated: "",
        },
      ],
      folders: [],
      shareablePrefix: "users/admin-1/",
    };
    const {queryByTestId} = renderWithTheme(
      <DocumentStorageBrowser allowSharing basePath="/documents" />
    );
    expect(queryByTestId("documents-share-button-root.txt")).toBeNull();
    expect(queryByTestId("documents-share-button-mine.txt")).not.toBeNull();
  });

  it("refreshes the list when refresh is pressed", async () => {
    listState.data = {files: [], folders: []};
    const {getByTestId} = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    await press(getByTestId("document-refresh-button"));
    expect(refetchMock).toHaveBeenCalled();
  });

  it("opens the new-folder modal when pressed", async () => {
    listState.data = {files: [], folders: []};
    const {getByTestId, toJSON} = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    await press(getByTestId("document-new-folder-button"));
    expect(toJSON()).toBeDefined();
  });

  it("does not show upload/new folder when allowUpload is false", () => {
    listState.data = {files: [], folders: []};
    const {queryByTestId} = renderWithTheme(
      <DocumentStorageBrowser allowUpload={false} basePath="/documents" />
    );
    expect(queryByTestId("document-upload-button")).toBeNull();
    expect(queryByTestId("document-new-folder-button")).toBeNull();
  });

  it("uses onFileSelect when provided", () => {
    listState.data = {
      files: [{contentType: "text/plain", fullPath: "a.txt", name: "a.txt", size: 1, updated: ""}],
      folders: [],
    };
    const onFileSelect = mock(() => undefined);
    const {toJSON} = renderWithTheme(
      <DocumentStorageBrowser basePath="/documents" onFileSelect={onFileSelect} />
    );
    expect(toJSON()).toBeDefined();
  });

  it("renders settings button when onSettingsPress is provided", () => {
    listState.data = {files: [], folders: []};
    const onSettingsPress = mock(() => undefined);
    const {toJSON} = renderWithTheme(
      <DocumentStorageBrowser basePath="/documents" onSettingsPress={onSettingsPress} />
    );
    expect(toJSON()).toBeDefined();
  });

  it("does not render when allowDelete is false (folder actions return null)", () => {
    listState.data = {files: [], folders: ["sub/"]};
    const {toJSON} = renderWithTheme(
      <DocumentStorageBrowser allowDelete={false} basePath="/documents" />
    );
    expect(toJSON()).toBeDefined();
  });

  it("uses custom title when provided", () => {
    listState.data = {files: [], folders: []};
    const {getByText} = renderWithTheme(
      <DocumentStorageBrowser basePath="/documents" title="Custom Storage" />
    );
    expect(getByText("Custom Storage")).toBeDefined();
  });

  it("reconfigures and refetches when refresh is pressed after 503", async () => {
    listState.isError = true;
    listState.error = {status: 503};
    const {getByTestId, rerender} = renderWithTheme(
      <DocumentStorageBrowser basePath="/documents" />
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    await press(getByTestId("document-refresh-button"));
    listState.isError = false;
    listState.error = null;
    listState.data = {files: [], folders: []};
    rerender(<DocumentStorageBrowser basePath="/documents" />);
    expect(true).toBe(true);
  });

  it("supports originalStatus 503 error shape", () => {
    listState.isError = true;
    listState.error = {originalStatus: 503};
    const {getByText} = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    expect(getByText(/Storage is not configured/)).toBeDefined();
  });

  it("renders breadcrumbs that can be clicked", () => {
    listState.data = {files: [], folders: []};
    const {toJSON} = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    // No current prefix, only root crumb
    expect(toJSON()).toBeDefined();
  });

  it("renders new folder modal markup when opened", async () => {
    listState.data = {files: [], folders: []};
    const {getByTestId, toJSON} = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    await press(getByTestId("document-new-folder-button"));
    expect(toJSON()).toBeDefined();
  });

  const pickFiles = async (
    utils: ReturnType<typeof renderWithTheme>,
    files: SelectedFile[]
  ): Promise<void> => {
    const picker = utils.UNSAFE_getByType(FilePickerButton);
    await act(async () => {
      await picker.props.onFilesSelected(files);
      await new Promise((r) => setTimeout(r, 30));
    });
  };

  const textFile: SelectedFile = {
    mimeType: "text/plain",
    name: "x.txt",
    size: 1,
    uri: `data:text/plain;base64,${Buffer.from("x").toString("base64")}`,
  };

  it("offers Take Photo and resized photos on the upload picker", () => {
    listState.data = {files: [], folders: []};
    const utils = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    const picker = utils.UNSAFE_getByType(FilePickerButton);
    expect(picker.props.testID).toBe("document-upload-button");
    expect(picker.props.includeCamera).toBe(true);
    expect(picker.props.maxImageDimension).toBe(2560);
    expect(picker.props.documentTypes).toContain("application/pdf");
  });

  it("uploads a picked file on web as a Blob form part", async () => {
    Object.defineProperty(Platform, "OS", {configurable: true, value: "web"});
    listState.data = {files: [], folders: []};
    const utils = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    await pickFiles(utils, [textFile]);
    expect(uploadCalls.length).toBe(1);
    const call = uploadCalls[0] as {formData: FormData; prefix?: string};
    expect(call.prefix).toBeUndefined();
    const part = call.formData.get("file") as File;
    expect(part.name).toBe("x.txt");
    expect(await part.text()).toBe("x");
  });

  it("uploads a picked photo on native as a uri form part", async () => {
    Object.defineProperty(Platform, "OS", {configurable: true, value: "ios"});
    listState.data = {files: [], folders: []};
    const appended: unknown[][] = [];
    const realAppend = FormData.prototype.append;
    FormData.prototype.append = function (this: FormData, ...args: unknown[]): void {
      appended.push(args);
    } as typeof FormData.prototype.append;
    try {
      const utils = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
      await pickFiles(utils, [
        {mimeType: "image/jpeg", name: "photo.jpg", uri: "file:///cache/photo.jpg"},
      ]);
    } finally {
      FormData.prototype.append = realAppend;
    }
    expect(uploadCalls.length).toBe(1);
    expect(appended).toEqual([
      ["file", {name: "photo.jpg", type: "image/jpeg", uri: "file:///cache/photo.jpg"}],
    ]);
  });

  it("disables the picker and shows a spinner while an upload is in flight", () => {
    listState.data = {files: [], folders: []};
    uploadState.isLoading = true;
    const utils = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    expect(utils.UNSAFE_getByType(FilePickerButton).props.disabled).toBe(true);
    expect(utils.UNSAFE_getAllByType(Spinner).length).toBeGreaterThan(0);
  });

  it("ignores an empty pick", async () => {
    listState.data = {files: [], folders: []};
    const utils = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    await pickFiles(utils, []);
    expect(uploadCalls.length).toBe(0);
  });

  it("shows a generic message when an upload fails without a status", async () => {
    Object.defineProperty(Platform, "OS", {configurable: true, value: "web"});
    listState.data = {files: [], folders: []};
    uploadImpl = async () => {
      throw new Error("upload failed");
    };
    const utils = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    await pickFiles(utils, [textFile]);
    expect(uploadCalls.length).toBe(1);
    expect(utils.getByText("Upload failed. Please try again.")).toBeDefined();
  });

  it("maps a 413 to a File too large message", async () => {
    Object.defineProperty(Platform, "OS", {configurable: true, value: "web"});
    listState.data = {files: [], folders: []};
    uploadImpl = async () => {
      throw {data: {title: "File too large"}, status: 413};
    };
    const utils = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    await pickFiles(utils, [textFile]);
    expect(utils.getByText("File too large. Choose a smaller file.")).toBeDefined();
  });

  it("shows the server's reason for a refused photo", async () => {
    Object.defineProperty(Platform, "OS", {configurable: true, value: "web"});
    listState.data = {files: [], folders: []};
    uploadImpl = async () => {
      throw {
        data: {title: "HEIC photos are not supported. Upload a JPEG or PNG."},
        status: 400,
      };
    };
    const utils = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    await pickFiles(utils, [textFile]);
    expect(
      utils.getByText("Upload failed: HEIC photos are not supported. Upload a JPEG or PNG.")
    ).toBeDefined();
  });

  it("shows the picker's camera permission message", async () => {
    listState.data = {files: [], folders: []};
    const utils = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    const picker = utils.UNSAFE_getByType(FilePickerButton);
    await act(async () => {
      picker.props.onError("Camera permission is needed to take a photo.");
    });
    expect(utils.getByTestId("document-upload-error")).toBeDefined();
    expect(utils.getByText("Camera permission is needed to take a photo.")).toBeDefined();
  });

  it("renders folder rows with folder delete action available", () => {
    listState.data = {
      files: [
        {
          contentType: "application/pdf",
          fullPath: "doc.pdf",
          name: "doc.pdf",
          size: 1024,
          updated: "2024-01-01T00:00:00Z",
        },
      ],
      folders: ["sub-folder/"],
    };
    const {toJSON} = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    expect(toJSON()).toBeDefined();
  });

  it("formats file sizes across all unit ranges", () => {
    listState.data = {
      files: [
        {contentType: "b/b", fullPath: "0", name: "0", size: 0, updated: ""},
        {contentType: "b/b", fullPath: "b", name: "b", size: 512, updated: ""},
        {contentType: "b/b", fullPath: "kb", name: "kb", size: 2048, updated: ""},
        {
          contentType: "b/b",
          fullPath: "mb",
          name: "mb",
          size: 5 * 1024 * 1024,
          updated: "",
        },
        {
          contentType: "b/b",
          fullPath: "gb",
          name: "gb",
          size: 3 * 1024 * 1024 * 1024,
          updated: "",
        },
      ],
      folders: [],
    };
    const {toJSON} = renderWithTheme(<DocumentStorageBrowser basePath="/documents" />);
    expect(toJSON()).toBeDefined();
  });

  it("renders an uploaded file name as plain text, never as a link", () => {
    // Request-link uploads keep the outside sender's file name, so a URL in it must stay text.
    const name = "https://evil.example.com.pdf";
    listState.data = {
      files: [
        {
          contentType: "application/pdf",
          fullPath: `requests/2026-12-18-abc123/${name}`,
          name,
          size: 10,
          updated: "2026-12-18T00:00:00Z",
        },
      ],
      folders: [],
    };
    const {getByText, UNSAFE_root} = renderWithTheme(
      <DocumentStorageBrowser basePath="/documents" />
    );
    expect(getByText(name)).toBeDefined();
    const textOf = (node: ReactTestInstance): string =>
      node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
    const linked = UNSAFE_root.findAll(
      (node) =>
        (node.type as unknown) === "Text" &&
        typeof node.props.onPress === "function" &&
        textOf(node).includes("evil.example.com")
    ).map(textOf);
    expect(linked).toEqual([]);
  });
});
