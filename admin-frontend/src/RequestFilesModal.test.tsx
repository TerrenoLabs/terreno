// biome-ignore-all lint/suspicious/noExplicitAny: test mock typing
import {beforeAll, beforeEach, describe, expect, it, mock} from "bun:test";
import {act, fireEvent, within} from "@testing-library/react-native";
import React from "react";
import {renderWithTheme} from "../../ui/src/test-utils";
import {
  createDocumentLinksApiDouble,
  documentLinksMock,
  resetDocumentLinksMock,
} from "./testing/documentLinksApiMock";

let RequestFilesModal: typeof import("./RequestFilesModal").RequestFilesModal;

beforeAll(async () => {
  mock.module("./useDocumentLinksApi", () => createDocumentLinksApiDouble());
  ({RequestFilesModal} = await import("./RequestFilesModal"));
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

const renderModal = (visible = true) =>
  renderWithTheme(
    <RequestFilesModal basePath="/documents" onDismiss={() => undefined} visible={visible} />
  );

describe("RequestFilesModal", () => {
  beforeEach(() => {
    resetDocumentLinksMock();
  });

  it("shows the form fields", () => {
    const {getByTestId} = renderModal();
    expect(getByTestId("request-modal")).toBeDefined();
    expect(getByTestId("request-email-input")).toBeDefined();
    expect(getByTestId("request-expiry-select")).toBeDefined();
    expect(getByTestId("request-max-files-input")).toBeDefined();
    expect(getByTestId("request-send-email-checkbox")).toBeDefined();
    expect(getByTestId("request-note-input")).toBeDefined();
    expect(getByTestId("request-create-button")).toBeDefined();
  });

  it("rejects an empty email without a request", async () => {
    const {getByTestId, getByText} = renderModal();
    await settle(() => fireEvent.press(getByTestId("request-create-button")));
    expect(getByTestId("request-error-text")).toBeDefined();
    expect(getByText("Enter a valid email")).toBeDefined();
    expect(documentLinksMock.requestCalls).toHaveLength(0);
  });

  it("rejects a malformed email without a request", async () => {
    const {getByTestId, getByText} = renderModal();
    fireEvent.changeText(getByTestId("request-email-input"), "family@");
    await settle(() => fireEvent.press(getByTestId("request-create-button")));
    expect(getByText("Enter a valid email")).toBeDefined();
    expect(documentLinksMock.requestCalls).toHaveLength(0);
  });

  it("sends the default options and shows the link", async () => {
    const {getByTestId, queryByTestId, getByText} = renderModal();
    fireEvent.changeText(getByTestId("request-email-input"), "family@example.com");
    await settle(() => fireEvent.press(getByTestId("request-create-button")));
    expect(documentLinksMock.requestCalls).toEqual([
      {expiresInHours: 168, maxFiles: 10, recipientEmail: "family@example.com", sendEmail: true},
    ]);
    expect(getByText("http://localhost:8082/upload/req-token")).toBeDefined();
    expect(getByTestId("request-link-text")).toBeDefined();
    expect(getByTestId("request-copy-button")).toBeDefined();
    expect(queryByTestId("request-email-input")).toBeNull();
  });

  it("sends sendEmail false and the note when Email the link is turned off", async () => {
    const {getByTestId} = renderModal();
    fireEvent.changeText(getByTestId("request-email-input"), "family@example.com");
    fireEvent.changeText(getByTestId("request-note-input"), "Please send the forms");
    fireEvent.press(getByTestId("request-send-email-checkbox"));
    await settle(() => fireEvent.press(getByTestId("request-create-button")));
    expect(documentLinksMock.requestCalls).toHaveLength(1);
    expect(documentLinksMock.requestCalls[0]).toMatchObject({
      expiresInHours: 168,
      maxFiles: 10,
      note: "Please send the forms",
      recipientEmail: "family@example.com",
      sendEmail: false,
    });
  });

  it("copies the request link url and labels the button Copied", async () => {
    const originalNavigator = (globalThis as any).navigator;
    const written: string[] = [];
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        ...(originalNavigator ?? {}),
        clipboard: {
          writeText: async (text: string): Promise<void> => {
            written.push(text);
          },
        },
      },
      writable: true,
    });
    try {
      const {getByTestId} = renderModal();
      fireEvent.changeText(getByTestId("request-email-input"), "family@example.com");
      await settle(() => fireEvent.press(getByTestId("request-create-button")));
      expect(within(getByTestId("request-copy-button")).getByText("Copy")).toBeDefined();
      await settle(() => fireEvent.press(getByTestId("request-copy-button")));
      expect(written).toEqual(["http://localhost:8082/upload/req-token"]);
      expect(within(getByTestId("request-copy-button")).getByText("Copied")).toBeDefined();
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: originalNavigator,
        writable: true,
      });
    }
  });

  it("shows a server error without hiding the form", async () => {
    documentLinksMock.requestImpl = async () => {
      throw {data: {title: "Sharing is off"}, status: 403};
    };
    const {getByTestId} = renderModal();
    fireEvent.changeText(getByTestId("request-email-input"), "family@example.com");
    await settle(() => fireEvent.press(getByTestId("request-create-button")));
    expect(getByTestId("request-error-text")).toBeDefined();
    expect(getByTestId("request-email-input")).toBeDefined();
  });

  it("shows a spinner on a disabled create button while a request is loading", () => {
    documentLinksMock.isLoading = true;
    const {getByTestId} = renderModal();
    const button = getByTestId("request-create-button");
    expect(button.props.accessibilityState?.disabled).toBe(true);
    expect(within(button).getByLabelText("Loading")).toBeDefined();
  });

  it("shows an enabled create button without a spinner when idle", () => {
    const {getByTestId} = renderModal();
    const button = getByTestId("request-create-button");
    expect(button.props.accessibilityState?.disabled).toBe(false);
    expect(within(button).queryByLabelText("Loading")).toBeNull();
  });

  it("does not submit while a request is loading", async () => {
    documentLinksMock.isLoading = true;
    const {getByTestId} = renderModal();
    fireEvent.changeText(getByTestId("request-email-input"), "family@example.com");
    await settle(() => fireEvent.press(getByTestId("request-create-button")));
    expect(documentLinksMock.requestCalls).toHaveLength(0);
  });

  it("renders nothing when not visible", () => {
    const {queryByTestId} = renderModal(false);
    expect(queryByTestId("request-modal")).toBeNull();
  });

  it("shows a fresh form after a link was created and the modal reopened", async () => {
    const props = {basePath: "/documents", onDismiss: () => undefined};
    const {getByTestId, queryByTestId, rerender} = renderWithTheme(
      <RequestFilesModal {...props} visible />
    );
    fireEvent.changeText(getByTestId("request-email-input"), "person@example.com");
    await settle(() => fireEvent.press(getByTestId("request-create-button")));
    expect(queryByTestId("request-create-button")).toBeNull();
    rerender(<RequestFilesModal {...props} visible={false} />);
    rerender(<RequestFilesModal {...props} visible />);
    expect(getByTestId("request-create-button")).toBeDefined();
    expect(getByTestId("request-email-input").props.value ?? "").toBe("");
  });

  it("clears an error when reopened", async () => {
    const props = {basePath: "/documents", onDismiss: () => undefined};
    const {getByTestId, queryByTestId, rerender} = renderWithTheme(
      <RequestFilesModal {...props} visible />
    );
    await settle(() => fireEvent.press(getByTestId("request-create-button")));
    expect(getByTestId("request-error-text")).toBeDefined();
    rerender(<RequestFilesModal {...props} visible={false} />);
    rerender(<RequestFilesModal {...props} visible />);
    expect(queryByTestId("request-error-text")).toBeNull();
  });
});
