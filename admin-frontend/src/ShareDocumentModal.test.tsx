import {describe, expect, it, spyOn} from "bun:test";
import {Unifier} from "@terreno/ui";
import {act, fireEvent} from "@testing-library/react-native";
import React from "react";
import {renderWithTheme} from "../../ui/src/test-utils";
import {AdminWidgetContext} from "./adminContext";
import {ShareDocumentModal} from "./ShareDocumentModal";

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

describe("ShareDocumentModal", () => {
  it("shows the link and a warning when the email was not sent", async () => {
    const rpc = async (): Promise<unknown> => ({
      data: {link: {emailError: "Email could not be sent"}, url: "https://app.test/share/tok"},
    });
    const utils = renderWithTheme(
      <AdminWidgetContext.Provider
        value={
          {
            adminRpc: rpc,
            apiBase: "/admin",
            hostScreens: [],
            routeBase: "/admin",
            widgets: {fields: {}, home: {}, screens: {}},
          } as never
        }
      >
        <ShareDocumentModal
          basePath="/documents"
          fileKey="a.pdf"
          fileName="a.pdf"
          onDismiss={() => undefined}
          visible
        />
      </AdminWidgetContext.Provider>
    );
    fireEvent.changeText(utils.getByTestId("share-email-input"), "r@example.com");
    fireEvent.press(utils.getByTestId("share-create-button"));
    await flush();
    expect(utils.getByTestId("share-link-text")).toBeTruthy();
    expect(utils.getByTestId("share-link-text-email-warning")).toBeTruthy();
  });

  it("copies the created URL with the cross-platform clipboard helper", async () => {
    const copy = spyOn(Unifier.utils, "copyToClipboard").mockImplementation(() => undefined);
    const rpc = async (): Promise<unknown> => ({
      data: {link: {}, url: "https://app.test/share/tok"},
    });
    const utils = renderWithTheme(
      <AdminWidgetContext.Provider
        value={
          {
            adminRpc: rpc,
            apiBase: "/admin",
            hostScreens: [],
            routeBase: "/admin",
            widgets: {fields: {}, home: {}, screens: {}},
          } as never
        }
      >
        <ShareDocumentModal
          basePath="/documents"
          fileKey="a.pdf"
          fileName="a.pdf"
          onDismiss={() => undefined}
          visible
        />
      </AdminWidgetContext.Provider>
    );
    fireEvent.changeText(utils.getByTestId("share-email-input"), "r@example.com");
    fireEvent.press(utils.getByTestId("share-create-button"));
    await flush();
    fireEvent.press(utils.getByTestId("share-copy-button"));
    await flush();
    expect(copy).toHaveBeenCalledWith("https://app.test/share/tok");
    copy.mockRestore();
  });

  it("discards a reply that arrives after the dialog was closed and reopened", async () => {
    let resolveReply: (value: unknown) => void = () => undefined;
    const rpc = (): Promise<unknown> =>
      new Promise((resolve) => {
        resolveReply = resolve;
      });
    const tree = (visible: boolean): React.ReactElement => (
      <AdminWidgetContext.Provider
        value={
          {
            adminRpc: rpc,
            apiBase: "/admin",
            hostScreens: [],
            routeBase: "/admin",
            widgets: {fields: {}, home: {}, screens: {}},
          } as never
        }
      >
        <ShareDocumentModal
          basePath="/documents"
          fileKey="a.pdf"
          fileName="a.pdf"
          onDismiss={() => undefined}
          visible={visible}
        />
      </AdminWidgetContext.Provider>
    );
    const utils = renderWithTheme(tree(true));
    fireEvent.changeText(utils.getByTestId("share-email-input"), "r@example.com");
    fireEvent.press(utils.getByTestId("share-create-button"));
    await flush();
    utils.rerender(tree(false));
    await flush();
    utils.rerender(tree(true));
    await flush();
    await act(async () => {
      resolveReply({data: {link: {}, url: "https://app.test/old-token"}});
      await Promise.resolve();
    });
    await flush();
    expect(utils.queryByTestId("share-link-text")).toBeNull();
    expect(utils.getByTestId("share-create-button")).toBeTruthy();
  });
  describe("form", () => {
    interface Sent {
      body?: unknown;
      url: string;
    }

    const renderModal = (
      rpc: (args: Sent) => Promise<unknown>
    ): ReturnType<typeof renderWithTheme> =>
      renderWithTheme(
        <AdminWidgetContext.Provider
          value={
            {
              adminRpc: rpc,
              apiBase: "/admin",
              hostScreens: [],
              routeBase: "/admin",
              widgets: {fields: {}, home: {}, screens: {}},
            } as never
          }
        >
          <ShareDocumentModal
            basePath="/documents"
            fileKey="a.pdf"
            fileName="a.pdf"
            onDismiss={() => undefined}
            visible
          />
        </AdminWidgetContext.Provider>
      );

    const failWith = (status: number, title?: string): (() => Promise<unknown>) => {
      return async () => {
        throw Object.assign(new Error("failed"), {data: title ? {title} : {}, status});
      };
    };

    it("refuses an invalid email without calling the API", async () => {
      const sent: Sent[] = [];
      const utils = renderModal(async (args) => {
        sent.push(args);
        return {data: {url: "https://app.test/share/tok"}};
      });
      fireEvent.changeText(utils.getByTestId("share-email-input"), "not-an-email");
      fireEvent.press(utils.getByTestId("share-create-button"));
      await flush();
      expect(utils.getByText("Enter a valid email")).toBeTruthy();
      expect(sent).toEqual([]);
    });

    it("sends unlimited downloads, no email and the trimmed note when those are chosen", async () => {
      const sent: Sent[] = [];
      const utils = renderModal(async (args) => {
        sent.push(args);
        return {data: {link: {}, url: "https://app.test/share/tok"}};
      });
      fireEvent.changeText(utils.getByTestId("share-email-input"), " r@example.com ");
      fireEvent.press(utils.getByTestId("share-single-download-checkbox"));
      fireEvent.press(utils.getByTestId("share-send-email-checkbox"));
      fireEvent.changeText(utils.getByTestId("share-note-input"), "  Signed copy  ");
      fireEvent.press(utils.getByTestId("share-create-button"));
      await flush();
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toBe("/document-links/share");
      expect(sent[0].body).toEqual({
        expiresInHours: 168,
        key: "a.pdf",
        maxDownloads: null,
        note: "Signed copy",
        recipientEmail: "r@example.com",
        sendEmail: false,
      });
      expect(utils.queryByTestId("share-link-text-email-warning")).toBeNull();
    });

    it("says the file is gone when the API answers 404", async () => {
      const utils = renderModal(failWith(404, "Not found"));
      fireEvent.changeText(utils.getByTestId("share-email-input"), "r@example.com");
      fireEvent.press(utils.getByTestId("share-create-button"));
      await flush();
      expect(utils.getByText("That file is no longer available")).toBeTruthy();
    });

    it("shows the API title, or a generic message without one, on other failures", async () => {
      const titled = renderModal(failWith(400, "Recipient blocked"));
      fireEvent.changeText(titled.getByTestId("share-email-input"), "r@example.com");
      fireEvent.press(titled.getByTestId("share-create-button"));
      await flush();
      expect(titled.getByText("Recipient blocked")).toBeTruthy();
      titled.unmount();

      const untitled = renderModal(failWith(500));
      fireEvent.changeText(untitled.getByTestId("share-email-input"), "r@example.com");
      fireEvent.press(untitled.getByTestId("share-create-button"));
      await flush();
      expect(untitled.getByText("Could not create the link. Please try again.")).toBeTruthy();
    });
  });
});
