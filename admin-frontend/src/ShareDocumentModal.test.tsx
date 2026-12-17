// biome-ignore-all lint/suspicious/noExplicitAny: test mock typing
import {afterEach, beforeAll, beforeEach, describe, expect, it, mock} from "bun:test";
import {act, fireEvent, within} from "@testing-library/react-native";
import React from "react";
import {renderWithTheme} from "../../ui/src/test-utils";
import {
  createDocumentLinksApiDouble,
  documentLinksMock,
  resetDocumentLinksMock,
} from "./testing/documentLinksApiMock";

let ShareDocumentModal: typeof import("./ShareDocumentModal").ShareDocumentModal;

beforeAll(async () => {
  mock.module("./useDocumentLinksApi", () => createDocumentLinksApiDouble());
  ({ShareDocumentModal} = await import("./ShareDocumentModal"));
});

const settle = async (fn: () => void): Promise<void> => {
  await act(async () => {
    fn();
  });
  // Lets the mocked mutation's promise chain and the resulting state updates settle.
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

const renderModal = () =>
  renderWithTheme(
    <ShareDocumentModal
      basePath="/documents"
      fileKey="users/u1/note.txt"
      fileName="note.txt"
      onDismiss={() => undefined}
      visible
    />
  );

describe("ShareDocumentModal", () => {
  beforeEach(() => {
    resetDocumentLinksMock();
  });

  it("shows the form fields", () => {
    const {getByTestId} = renderModal();
    expect(getByTestId("share-modal")).toBeDefined();
    expect(getByTestId("share-email-input")).toBeDefined();
    expect(getByTestId("share-expiry-select")).toBeDefined();
    expect(getByTestId("share-single-download-checkbox")).toBeDefined();
    expect(getByTestId("share-send-email-checkbox")).toBeDefined();
    expect(getByTestId("share-note-input")).toBeDefined();
    expect(getByTestId("share-create-button")).toBeDefined();
  });

  it("rejects an empty email without a request", async () => {
    const {getByTestId, getByText} = renderModal();
    await settle(() => fireEvent.press(getByTestId("share-create-button")));
    expect(getByTestId("share-error-text")).toBeDefined();
    expect(getByText("Enter a valid email")).toBeDefined();
    expect(documentLinksMock.shareCalls).toHaveLength(0);
  });

  it("rejects a malformed email without a request", async () => {
    const {getByTestId, getByText} = renderModal();
    fireEvent.changeText(getByTestId("share-email-input"), "not-an-email");
    await settle(() => fireEvent.press(getByTestId("share-create-button")));
    expect(getByText("Enter a valid email")).toBeDefined();
    expect(documentLinksMock.shareCalls).toHaveLength(0);
  });

  it("creates a link with the default options and shows it", async () => {
    const {getByTestId, queryByTestId, getByText} = renderModal();
    fireEvent.changeText(getByTestId("share-email-input"), "recipient@example.com");
    await settle(() => fireEvent.press(getByTestId("share-create-button")));
    expect(documentLinksMock.shareCalls).toEqual([
      {
        expiresInHours: 168,
        key: "users/u1/note.txt",
        maxDownloads: 1,
        recipientEmail: "recipient@example.com",
        sendEmail: true,
      },
    ]);
    expect(getByText("http://localhost:8082/share/abc123")).toBeDefined();
    expect(getByTestId("share-link-text")).toBeDefined();
    expect(getByTestId("share-copy-button")).toBeDefined();
    expect(queryByTestId("share-email-input")).toBeNull();
    expect(queryByTestId("share-create-button")).toBeNull();
  });

  it("sends maxDownloads null and sendEmail false when both checkboxes are turned off", async () => {
    const {getByTestId} = renderModal();
    fireEvent.changeText(getByTestId("share-email-input"), "recipient@example.com");
    fireEvent.changeText(getByTestId("share-note-input"), "Your report");
    fireEvent.press(getByTestId("share-single-download-checkbox"));
    fireEvent.press(getByTestId("share-send-email-checkbox"));
    await settle(() => fireEvent.press(getByTestId("share-create-button")));
    expect(documentLinksMock.shareCalls).toHaveLength(1);
    expect(documentLinksMock.shareCalls[0]).toMatchObject({
      expiresInHours: 168,
      key: "users/u1/note.txt",
      maxDownloads: null,
      note: "Your report",
      recipientEmail: "recipient@example.com",
      sendEmail: false,
    });
  });

  it("turns a checkbox back on when pressed twice", async () => {
    const {getByTestId} = renderModal();
    fireEvent.changeText(getByTestId("share-email-input"), "recipient@example.com");
    fireEvent.press(getByTestId("share-single-download-checkbox"));
    fireEvent.press(getByTestId("share-single-download-checkbox"));
    await settle(() => fireEvent.press(getByTestId("share-create-button")));
    expect(documentLinksMock.shareCalls[0]).toMatchObject({maxDownloads: 1, sendEmail: true});
  });

  describe("Copy", () => {
    const originalNavigator = (globalThis as any).navigator;
    let written: string[];

    const stubClipboard = (writeText: (text: string) => Promise<void>): void => {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {...(originalNavigator ?? {}), clipboard: {writeText}},
        writable: true,
      });
    };

    beforeEach(() => {
      written = [];
      stubClipboard(async (text: string) => {
        written.push(text);
      });
    });

    afterEach(() => {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: originalNavigator,
        writable: true,
      });
    });

    const createLink = async () => {
      const utils = renderModal();
      fireEvent.changeText(utils.getByTestId("share-email-input"), "recipient@example.com");
      await settle(() => fireEvent.press(utils.getByTestId("share-create-button")));
      return utils;
    };

    it("copies the link url and labels the button Copied", async () => {
      const {getByTestId} = await createLink();
      const copy = getByTestId("share-copy-button");
      expect(within(copy).getByText("Copy")).toBeDefined();
      await settle(() => fireEvent.press(copy));
      expect(written).toEqual(["http://localhost:8082/share/abc123"]);
      expect(within(getByTestId("share-copy-button")).getByText("Copied")).toBeDefined();
    });

    it("keeps the Copy label when the clipboard refuses", async () => {
      stubClipboard(async () => {
        throw new Error("denied");
      });
      const originalWarn = console.warn;
      console.warn = (): void => undefined;
      try {
        const {getByTestId} = await createLink();
        await settle(() => fireEvent.press(getByTestId("share-copy-button")));
        expect(within(getByTestId("share-copy-button")).getByText("Copy")).toBeDefined();
        expect(within(getByTestId("share-copy-button")).queryByText("Copied")).toBeNull();
      } finally {
        console.warn = originalWarn;
      }
    });
  });

  it("shows a missing-file message on a 404", async () => {
    documentLinksMock.shareImpl = async () => {
      throw {data: {title: "Not found"}, status: 404};
    };
    const {getByTestId, getByText} = renderModal();
    fireEvent.changeText(getByTestId("share-email-input"), "recipient@example.com");
    await settle(() => fireEvent.press(getByTestId("share-create-button")));
    expect(getByText("That file is no longer available")).toBeDefined();
    expect(getByTestId("share-error-text")).toBeDefined();
  });

  it("shows a spinner on a disabled create button while a request is loading", () => {
    documentLinksMock.isLoading = true;
    const {getByTestId} = renderModal();
    const button = getByTestId("share-create-button");
    expect(button.props.accessibilityState?.disabled).toBe(true);
    expect(within(button).getByLabelText("Loading")).toBeDefined();
  });

  it("shows an enabled create button without a spinner when idle", () => {
    const {getByTestId} = renderModal();
    const button = getByTestId("share-create-button");
    expect(button.props.accessibilityState?.disabled).toBe(false);
    expect(within(button).queryByLabelText("Loading")).toBeNull();
  });

  it("does not submit while a request is loading", async () => {
    documentLinksMock.isLoading = true;
    const {getByTestId} = renderModal();
    fireEvent.changeText(getByTestId("share-email-input"), "recipient@example.com");
    await settle(() => fireEvent.press(getByTestId("share-create-button")));
    expect(documentLinksMock.shareCalls).toHaveLength(0);
  });

  it("shows a fresh form for another file after close and reopen", async () => {
    const props = {basePath: "/documents", fileName: "a.txt", onDismiss: () => undefined};
    const {getByTestId, queryByTestId, rerender} = renderWithTheme(
      <ShareDocumentModal {...props} fileKey="a.txt" visible />
    );
    fireEvent.changeText(getByTestId("share-email-input"), "recipient@example.com");
    await settle(() => fireEvent.press(getByTestId("share-create-button")));
    expect(getByTestId("share-link-text")).toBeDefined();
    rerender(<ShareDocumentModal {...props} fileKey="a.txt" visible={false} />);
    rerender(<ShareDocumentModal {...props} fileKey="b.txt" fileName="b.txt" visible />);
    expect(queryByTestId("share-link-text")).toBeNull();
    expect(getByTestId("share-email-input").props.value ?? "").toBe("");
    expect(getByTestId("share-create-button")).toBeDefined();
  });

  it("clears an error and the typed fields when reopened", async () => {
    const props = {
      basePath: "/documents",
      fileKey: "a.txt",
      fileName: "a.txt",
      onDismiss: () => undefined,
    };
    const {getByTestId, queryByTestId, rerender} = renderWithTheme(
      <ShareDocumentModal {...props} visible />
    );
    await settle(() => fireEvent.press(getByTestId("share-create-button")));
    expect(getByTestId("share-error-text")).toBeDefined();
    rerender(<ShareDocumentModal {...props} visible={false} />);
    rerender(<ShareDocumentModal {...props} visible />);
    expect(queryByTestId("share-error-text")).toBeNull();
  });

  it("clears the link when fileKey changes while open", async () => {
    const props = {basePath: "/documents", fileName: "a.txt", onDismiss: () => undefined};
    const {getByTestId, queryByTestId, rerender} = renderWithTheme(
      <ShareDocumentModal {...props} fileKey="a.txt" visible />
    );
    fireEvent.changeText(getByTestId("share-email-input"), "recipient@example.com");
    await settle(() => fireEvent.press(getByTestId("share-create-button")));
    rerender(<ShareDocumentModal {...props} fileKey="b.txt" visible />);
    expect(queryByTestId("share-link-text")).toBeNull();
  });

  it("renders nothing when not visible", () => {
    const {queryByTestId} = renderWithTheme(
      <ShareDocumentModal
        basePath="/documents"
        fileKey="k"
        fileName="note.txt"
        onDismiss={() => undefined}
        visible={false}
      />
    );
    expect(queryByTestId("share-modal")).toBeNull();
  });
});
