import {beforeAll, beforeEach, describe, expect, it, mock} from "bun:test";
import {act, fireEvent} from "@testing-library/react-native";
import React from "react";
import {renderWithTheme} from "../../../ui/src/test-utils";
import {
  createDocumentLinksApiDouble,
  documentLinksMock,
  resetDocumentLinksMock,
} from "../testing/documentLinksApiMock";

const listData = {
  files: [
    {contentType: "text/plain", fullPath: "note.txt", name: "note.txt", size: 12, updated: ""},
    {contentType: "text/plain", fullPath: "other.txt", name: "other.txt", size: 5, updated: ""},
  ],
  folders: [],
};

let DocumentStorageBrowser: typeof import("../DocumentStorageBrowser").DocumentStorageBrowser;

beforeAll(async () => {
  const WebView = (props: Record<string, unknown>) =>
    React.createElement("WebView", {...props, testID: "mock-webview"});
  mock.module("react-native-webview", () => ({default: WebView, WebView}));
  mock.module("../useDocumentStorageApi", () => ({
    useDocumentStorageApi: () => {
      const noop = () => [() => ({unwrap: async () => ({})}), {isLoading: false}];
      return {
        useCreateFolderMutation: noop,
        useDeleteFolderMutation: noop,
        useDeleteMutation: noop,
        useLazyDownloadQuery: noop,
        useListQuery: () => ({
          data: listData,
          error: null,
          isError: false,
          isLoading: false,
          refetch: () => {},
        }),
        useUploadMutation: noop,
      };
    },
  }));
  mock.module("../useDocumentLinksApi", () => createDocumentLinksApiDouble());
  ({DocumentStorageBrowser} = await import("../DocumentStorageBrowser"));
});

const press = async (el: Parameters<typeof fireEvent.press>[0]): Promise<void> => {
  await act(async () => {
    fireEvent.press(el);
  });
  // Lets the modal mount and any state updates from the press settle.
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

describe("DocumentStorageBrowser sharing", () => {
  beforeEach(() => {
    resetDocumentLinksMock();
  });

  it("hides Share and Request files when the backend has not opted into sharing", () => {
    const {queryAllByLabelText, queryByTestId} = renderWithTheme(
      <DocumentStorageBrowser basePath="/documents" />
    );
    expect(queryAllByLabelText("Share")).toHaveLength(0);
    expect(queryByTestId("document-request-files-button")).toBeNull();
  });

  it("shows a Share action on every file row", () => {
    const {getAllByLabelText} = renderWithTheme(
      <DocumentStorageBrowser allowSharing basePath="/documents" />
    );
    expect(getAllByLabelText("Share")).toHaveLength(2);
  });

  it("opens the share form from a file row", async () => {
    const {getAllByLabelText, getByTestId, queryByTestId} = renderWithTheme(
      <DocumentStorageBrowser allowSharing basePath="/documents" />
    );
    expect(queryByTestId("share-modal")).toBeNull();
    await press(getAllByLabelText("Share")[0]);
    expect(getByTestId("share-modal")).toBeDefined();
  });

  it("shows Request files in the header and opens its form", async () => {
    const {getByText, getByTestId, queryByTestId} = renderWithTheme(
      <DocumentStorageBrowser allowSharing basePath="/documents" />
    );
    expect(queryByTestId("request-modal")).toBeNull();
    await press(getByText("Request files"));
    expect(getByTestId("request-modal")).toBeDefined();
  });

  it("shows a fresh form for b.txt after sharing note.txt and closing", async () => {
    const {getAllByLabelText, getByTestId, getByText, queryByTestId} = renderWithTheme(
      <DocumentStorageBrowser allowSharing basePath="/documents" />
    );
    await press(getAllByLabelText("Share")[0]);
    fireEvent.changeText(getByTestId("share-email-input"), "recipient@example.com");
    await press(getByTestId("share-create-button"));
    expect(getByTestId("share-link-text")).toBeDefined();
    expect(documentLinksMock.shareCalls).toHaveLength(1);
    // Dismiss the modal through its own close control.
    await press(getByText("Done"));
    expect(queryByTestId("share-modal")).toBeNull();
    await press(getAllByLabelText("Share")[1]);
    expect(queryByTestId("share-link-text")).toBeNull();
    fireEvent.changeText(getByTestId("share-email-input"), "recipient@example.com");
    await press(getByTestId("share-create-button"));
    expect((documentLinksMock.shareCalls[1] as {key: string}).key).toBe("other.txt");
  });
});
