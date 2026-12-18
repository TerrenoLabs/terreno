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
});
