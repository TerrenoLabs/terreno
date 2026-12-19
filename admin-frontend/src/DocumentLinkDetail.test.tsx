import {describe, expect, it} from "bun:test";
import {act, fireEvent} from "@testing-library/react-native";
import React from "react";
import type {ReactTestInstance} from "react-test-renderer";
import {renderWithTheme} from "../../ui/src/test-utils";
import {AdminWidgetContext} from "./adminContext";
import {DocumentLinkDetail, formatLinkTime} from "./DocumentLinkDetail";
import type {DocumentLinkRow} from "./useDocumentLinksApi";

type Rpc = (args: {method?: string; url: string}) => Promise<unknown>;

const link: DocumentLinkRow = {
  _id: "l1",
  created: "2026-12-17T10:00:00.000Z",
  downloadCount: 0,
  expiresAt: "2026-12-24T10:00:00.000Z",
  fileName: null,
  filesReceived: 0,
  kind: "share",
  maxDownloads: 1,
  maxFiles: null,
  recipientEmail: "r@example.com",
  revokedAt: null,
  status: "active",
};

const apiFailure = (title: string): Error =>
  Object.assign(new Error(title), {data: {title}, status: 500});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

const press = async (el: unknown): Promise<void> => {
  await act(async () => {
    fireEvent.press(el as never);
  });
  await flush();
};

const renderDetail = async ({
  onBack = (): void => undefined,
  onRevoked = (): void => undefined,
  row = link,
  rpc,
}: {
  onBack?: () => void;
  onRevoked?: (revoked: DocumentLinkRow) => void;
  row?: DocumentLinkRow;
  rpc: Rpc;
}): Promise<ReturnType<typeof renderWithTheme>> => {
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
      <DocumentLinkDetail basePath="/documents" link={row} onBack={onBack} onRevoked={onRevoked} />
    </AdminWidgetContext.Provider>
  );
  await flush();
  return utils;
};

describe("DocumentLinkDetail", () => {
  it("titles a share without a file name as File and a request as Request", async () => {
    const rpc: Rpc = async () => ({data: []});
    const share = await renderDetail({rpc});
    expect(share.getByText("File")).toBeDefined();
    share.unmount();
    const request = await renderDetail({row: {...link, kind: "request"}, rpc});
    expect(request.getByText("Request")).toBeDefined();
  });

  it("hides the confirmation again when Cancel is pressed, without revoking", async () => {
    const calls: string[] = [];
    const rpc: Rpc = async ({method = "GET", url}) => {
      calls.push(`${method} ${url}`);
      return {data: []};
    };
    const {getByTestId, queryByTestId} = await renderDetail({rpc});
    await press(getByTestId("link-revoke-button"));
    expect(getByTestId("link-revoke-confirm")).toBeDefined();
    await press(getByTestId("link-revoke-cancel"));
    expect(queryByTestId("link-revoke-confirm")).toBeNull();
    expect(getByTestId("link-revoke-button")).toBeDefined();
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([]);
  });

  it("shows the API error and keeps the link when revoking fails", async () => {
    const revoked: DocumentLinkRow[] = [];
    const rpc: Rpc = async ({method = "GET"}) => {
      if (method === "POST") {
        throw apiFailure("Link already used");
      }
      return {data: []};
    };
    const {getByTestId, getByText} = await renderDetail({
      onRevoked: (row) => revoked.push(row),
      rpc,
    });
    await press(getByTestId("link-revoke-button"));
    await press(getByTestId("link-revoke-confirm"));
    expect(getByText("Link already used")).toBeDefined();
    expect(getByTestId("link-revoke-confirm")).toBeDefined();
    expect(revoked).toEqual([]);
  });

  it("falls back to a generic message when the revoke error has no title", async () => {
    const rpc: Rpc = async ({method = "GET"}) => {
      if (method === "POST") {
        throw new Error("offline");
      }
      return {data: []};
    };
    const {getByTestId, getByText} = await renderDetail({rpc});
    await press(getByTestId("link-revoke-button"));
    await press(getByTestId("link-revoke-confirm"));
    expect(getByText("Could not revoke the link. Please try again.")).toBeDefined();
  });

  it("shows the API error when the activity cannot be loaded", async () => {
    const rpc: Rpc = async () => {
      throw apiFailure("Activity unavailable");
    };
    const {getByText} = await renderDetail({rpc});
    expect(getByText("Activity unavailable")).toBeDefined();
  });

  it("lists activity rows, keeping an unknown action's raw name", async () => {
    const rpc: Rpc = async () => ({
      data: [{created: "2026-12-17T10:05:00.000Z", shareAction: "archived"}],
    });
    const {getByTestId, getByText} = await renderDetail({rpc});
    expect(getByTestId("link-activity-row-0")).toBeDefined();
    expect(getByText("archived")).toBeDefined();
  });

  it("labels the link's created activity row", async () => {
    const rpc: Rpc = async () => ({
      data: [{created: "2026-12-17T10:00:00.000Z", shareAction: "created"}],
    });
    const {getByText, queryByText} = await renderDetail({rpc});
    expect(getByText("Created")).toBeDefined();
    expect(queryByText("created")).toBeNull();
  });

  it("calls onBack when Back is pressed", async () => {
    let backs = 0;
    const rpc: Rpc = async () => ({data: []});
    const {getByTestId} = await renderDetail({
      onBack: () => {
        backs += 1;
      },
      rpc,
    });
    await press(getByTestId("link-detail-back"));
    expect(backs).toBe(1);
  });

  it("formatLinkTime returns a value that is not an ISO time unchanged", () => {
    expect(formatLinkTime("not a time")).toBe("not a time");
  });

  describe("security", () => {
    const nodeText = (node: ReactTestInstance): string =>
      node.children.map((child) => (typeof child === "string" ? child : nodeText(child))).join("");

    // Text the Hyperlink wrapper turned into a pressable link (an RN Text with onPress).
    const linkedTexts = (root: ReactTestInstance, needle: string): string[] =>
      root
        .findAll(
          (node) =>
            (node.type as unknown) === "Text" &&
            typeof node.props.onPress === "function" &&
            nodeText(node).includes(needle)
        )
        .map(nodeText);

    it("renders the recipient email, IP and a raw action as plain text and leaves out user agents", async () => {
      const rpc: Rpc = async () => ({
        data: [
          {
            created: "2026-12-17T10:05:00.000Z",
            ip: "https://evil.example.com/ip",
            shareAction: "https://evil.example.com/action",
            userAgent: "Mozilla/5.0 https://evil.example.com/ua",
          },
        ],
      });
      const utils = await renderDetail({
        row: {...link, fileName: "https://evil.example.com.pdf", recipientEmail: "x@example.com"},
        rpc,
      });
      expect(utils.getByText("x@example.com")).toBeDefined();
      expect(utils.getByText("https://evil.example.com/ip")).toBeDefined();
      expect(utils.getByText("https://evil.example.com/action")).toBeDefined();
      expect(utils.getByText("https://evil.example.com.pdf")).toBeDefined();
      expect(utils.queryByText(/Mozilla/)).toBeNull();
      expect(linkedTexts(utils.UNSAFE_root, "example.com")).toEqual([]);
    });
  });
});
