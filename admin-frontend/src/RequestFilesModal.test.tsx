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
});
