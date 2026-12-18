import {describe, expect, it} from "bun:test";
import {act, fireEvent} from "@testing-library/react-native";
import React from "react";
import {renderWithTheme} from "../../ui/src/test-utils";
import {AdminWidgetContext} from "./adminContext";
import {RequestFilesModal} from "./RequestFilesModal";

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

describe("RequestFilesModal", () => {
  it("shows the link and a warning when the email was not sent", async () => {
    const rpc = async (): Promise<unknown> => ({
      data: {link: {emailError: "Email could not be sent"}, url: "https://app.test/upload/tok"},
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
        <RequestFilesModal basePath="/documents" onDismiss={() => undefined} visible />
      </AdminWidgetContext.Provider>
    );
    fireEvent.changeText(utils.getByTestId("request-email-input"), "r@example.com");
    fireEvent.press(utils.getByTestId("request-create-button"));
    await flush();
    expect(utils.getByTestId("request-link-text")).toBeTruthy();
    expect(utils.getByTestId("request-link-text-email-warning")).toBeTruthy();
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
        <RequestFilesModal basePath="/documents" onDismiss={() => undefined} visible={visible} />
      </AdminWidgetContext.Provider>
    );
    const utils = renderWithTheme(tree(true));
    fireEvent.changeText(utils.getByTestId("request-email-input"), "r@example.com");
    fireEvent.press(utils.getByTestId("request-create-button"));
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
    expect(utils.queryByTestId("request-link-text")).toBeNull();
    expect(utils.getByTestId("request-create-button")).toBeTruthy();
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
          <RequestFilesModal basePath="/documents" onDismiss={() => undefined} visible />
        </AdminWidgetContext.Provider>
      );

    it("refuses an invalid email without calling the API", async () => {
      const sent: Sent[] = [];
      const utils = renderModal(async (args) => {
        sent.push(args);
        return {data: {url: "https://app.test/upload/tok"}};
      });
      fireEvent.changeText(utils.getByTestId("request-email-input"), "nobody");
      fireEvent.press(utils.getByTestId("request-create-button"));
      await flush();
      expect(utils.getByText("Enter a valid email")).toBeTruthy();
      expect(sent).toEqual([]);
    });

    for (const maxFiles of ["0", "2.5", "1000"]) {
      it(`refuses ${maxFiles} as the most files without calling the API`, async () => {
        const sent: Sent[] = [];
        const utils = renderModal(async (args) => {
          sent.push(args);
          return {data: {url: "https://app.test/upload/tok"}};
        });
        fireEvent.changeText(utils.getByTestId("request-email-input"), "r@example.com");
        fireEvent.changeText(utils.getByTestId("request-max-files-input"), maxFiles);
        fireEvent.press(utils.getByTestId("request-create-button"));
        await flush();
        expect(utils.getByTestId("request-error-text")).toBeTruthy();
        expect(sent).toEqual([]);
      });
    }

    it("sends the chosen limit, no email and the trimmed note", async () => {
      const sent: Sent[] = [];
      const utils = renderModal(async (args) => {
        sent.push(args);
        return {data: {link: {}, url: "https://app.test/upload/tok"}};
      });
      fireEvent.changeText(utils.getByTestId("request-email-input"), "r@example.com");
      fireEvent.changeText(utils.getByTestId("request-max-files-input"), "3");
      fireEvent.press(utils.getByTestId("request-send-email-checkbox"));
      fireEvent.changeText(utils.getByTestId("request-note-input"), " Tax forms ");
      fireEvent.press(utils.getByTestId("request-create-button"));
      await flush();
      expect(sent).toHaveLength(1);
      expect(sent[0].url).toBe("/document-links/request");
      expect(sent[0].body).toEqual({
        expiresInHours: 168,
        maxFiles: 3,
        note: "Tax forms",
        recipientEmail: "r@example.com",
        sendEmail: false,
      });
      expect(utils.getByTestId("request-link-text")).toBeTruthy();
    });

    it("shows the API title, or a generic message without one, when creating fails", async () => {
      const titled = renderModal(async () => {
        throw Object.assign(new Error("failed"), {data: {title: "Too many links"}, status: 429});
      });
      fireEvent.changeText(titled.getByTestId("request-email-input"), "r@example.com");
      fireEvent.press(titled.getByTestId("request-create-button"));
      await flush();
      expect(titled.getByText("Too many links")).toBeTruthy();
      titled.unmount();

      const untitled = renderModal(async () => {
        throw new Error("offline");
      });
      fireEvent.changeText(untitled.getByTestId("request-email-input"), "r@example.com");
      fireEvent.press(untitled.getByTestId("request-create-button"));
      await flush();
      expect(untitled.getByText("Could not create the link. Please try again.")).toBeTruthy();
    });
  });
});
