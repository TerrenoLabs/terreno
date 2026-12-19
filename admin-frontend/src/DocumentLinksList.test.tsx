import {describe, expect, it} from "bun:test";
import {act, fireEvent} from "@testing-library/react-native";
import React from "react";
import type {ReactTestInstance} from "react-test-renderer";
import {renderWithTheme} from "../../ui/src/test-utils";
import {AdminWidgetContext} from "./adminContext";
import {DocumentLinksList} from "./DocumentLinksList";

interface RpcCall {
  method: string;
  url: string;
}

const baseLink = {
  created: "2026-12-17T10:00:00.000Z",
  downloadCount: 0,
  expiresAt: "2026-12-24T10:00:00.000Z",
  filesReceived: 0,
  kind: "share",
  maxDownloads: 1,
  maxFiles: null,
  note: null,
  revokedAt: null,
};

const makeLink = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  ...baseLink,
  ...overrides,
});

const activityRows = [
  {
    created: "2026-12-17T10:05:00.000Z",
    detail: {},
    ip: "1.2.3.4",
    recipientEmail: "r@example.com",
    shareAction: "downloaded",
    userAgent: "ua",
  },
  {
    created: "2026-12-17T10:04:00.000Z",
    detail: {},
    ip: "5.6.7.8",
    recipientEmail: "r@example.com",
    shareAction: "verified",
    userAgent: "ua",
  },
  {
    created: "2026-12-17T10:03:00.000Z",
    detail: {},
    ip: "9.9.9.9",
    recipientEmail: "r@example.com",
    shareAction: "codeSent",
    userAgent: "ua",
  },
];

interface Fake {
  calls: RpcCall[];
  rpc: (args: {method?: string; url: string}) => Promise<unknown>;
}

const makeFake = ({
  activity = activityRows,
  links,
  listError,
  listPending,
}: {
  activity?: unknown[];
  links: Record<string, unknown>[];
  listError?: boolean;
  listPending?: boolean;
}): Fake => {
  const calls: RpcCall[] = [];
  const rpc = async ({method = "GET", url}: {method?: string; url: string}): Promise<unknown> => {
    calls.push({method, url});
    const path = url.split("?")[0];
    if (method === "GET" && path === "/document-links") {
      if (listPending) {
        return new Promise(() => undefined);
      }
      if (listError) {
        throw Object.assign(new Error("Could not load links"), {
          data: {title: "Could not load links"},
          status: 500,
        });
      }
      const query = new URLSearchParams(url.split("?")[1] ?? "");
      const limit = Number(query.get("limit") ?? 100);
      const page = Number(query.get("page") ?? 1);
      const slice = links.slice((page - 1) * limit, page * limit);
      return {data: slice, limit, more: page * limit < links.length, page, total: links.length};
    }
    const activityMatch = path.match(/^\/document-links\/([^/]+)\/activity$/);
    if (method === "GET" && activityMatch) {
      return {data: activity};
    }
    const revokeMatch = path.match(/^\/document-links\/([^/]+)\/revoke$/);
    if (method === "POST" && revokeMatch) {
      const link = links.find((l) => l._id === revokeMatch[1]);
      return {data: {...link, revokedAt: "2026-12-17T11:00:00.000Z", status: "revoked"}};
    }
    throw new Error(`unexpected rpc ${method} ${url}`);
  };
  return {calls, rpc};
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

const renderList = async (fake: Fake) => {
  const utils = renderWithTheme(
    <AdminWidgetContext.Provider
      value={
        {
          adminRpc: fake.rpc,
          apiBase: "/admin",
          hostScreens: [],
          routeBase: "/admin",
          widgets: {fields: {}, home: {}, screens: {}},
        } as never
      }
    >
      <DocumentLinksList basePath="/documents" />
    </AdminWidgetContext.Provider>
  );
  await flush();
  return utils;
};

const press = async (el: unknown): Promise<void> => {
  await act(async () => {
    fireEvent.press(el as never);
  });
  await flush();
};

describe("DocumentLinksList", () => {
  it("shows the empty state when there are no links", async () => {
    const {getByTestId, getByText} = await renderList(makeFake({links: []}));
    expect(getByTestId("links-empty")).toBeDefined();
    expect(getByText("No links yet")).toBeDefined();
  });

  it("shows a spinner-only state while loading, with no empty text", async () => {
    const {queryByTestId} = await renderList(makeFake({links: [], listPending: true}));
    expect(queryByTestId("links-empty")).toBeNull();
    expect(queryByTestId("links-list")).toBeNull();
  });

  it("shows the API error text when the list fails", async () => {
    const {getByText, queryByTestId} = await renderList(makeFake({links: [], listError: true}));
    expect(getByText(/Could not load links/)).toBeDefined();
    expect(queryByTestId("links-empty")).toBeNull();
  });

  it("renders every status as a badge", async () => {
    const statuses: [string, string][] = [
      ["active", "Active"],
      ["expired", "Expired"],
      ["revoked", "Revoked"],
      ["used", "Used"],
      ["locked", "Locked"],
    ];
    const links = statuses.map(([status], i) =>
      makeLink({
        _id: `l${i}`,
        fileName: `f${i}.txt`,
        recipientEmail: `r${i}@example.com`,
        status,
      })
    );
    const {getByTestId} = await renderList(makeFake({links}));
    expect(getByTestId("links-list")).toBeDefined();
    statuses.forEach(([, label], i) => {
      const row = getByTestId(`links-row-l${i}`);
      expect(row).toBeDefined();
      expect(JSON.stringify(getByTestId(`links-status-l${i}`).props.children ?? "")).toContain(
        label
      );
    });
  });

  it("labels a share row with its file name and a request row as Request", async () => {
    const links = [
      makeLink({
        _id: "s1",
        fileName: "note.txt",
        recipientEmail: "a@example.com",
        status: "active",
      }),
      makeLink({
        _id: "q1",
        fileName: null,
        filesReceived: 2,
        kind: "request",
        maxDownloads: null,
        maxFiles: 5,
        recipientEmail: "family@example.com",
        status: "used",
      }),
    ];
    const {getByText} = await renderList(makeFake({links}));
    expect(getByText("note.txt")).toBeDefined();
    expect(getByText("a@example.com")).toBeDefined();
    expect(getByText("Request")).toBeDefined();
    expect(getByText("family@example.com")).toBeDefined();
    expect(getByText("0/1")).toBeDefined();
    expect(getByText("2/5")).toBeDefined();
  });

  it("opens the detail when the recipient email text is pressed", async () => {
    const fake = makeFake({
      links: [makeLink({_id: "l1", recipientEmail: "r@example.com", status: "active"})],
    });
    const {getByTestId, getByText} = await renderList(fake);
    await press(getByText("r@example.com"));
    expect(getByTestId("link-detail")).toBeDefined();
  });

  it("opens the detail with activity labels and IPs when a row is pressed", async () => {
    const fake = makeFake({
      links: [
        makeLink({
          _id: "l1",
          fileName: "note.txt",
          recipientEmail: "r@example.com",
          status: "active",
        }),
      ],
    });
    const {getByTestId, getByText} = await renderList(fake);
    await press(getByTestId("links-row-l1"));
    expect(getByTestId("link-detail")).toBeDefined();
    expect(
      fake.calls.some((c) => c.method === "GET" && c.url === "/document-links/l1/activity")
    ).toBe(true);
    expect(getByTestId("link-activity-row-0")).toBeDefined();
    expect(getByTestId("link-activity-row-1")).toBeDefined();
    expect(getByTestId("link-activity-row-2")).toBeDefined();
    expect(getByText("Downloaded")).toBeDefined();
    expect(getByText("Verified")).toBeDefined();
    expect(getByText("Code sent")).toBeDefined();
    expect(getByText(/1\.2\.3\.4/)).toBeDefined();
    expect(getByText(/5\.6\.7\.8/)).toBeDefined();
  });

  it("labels every shareAction", async () => {
    const actions: [string, string][] = [
      ["opened", "Opened"],
      ["codeSent", "Code sent"],
      ["verified", "Verified"],
      ["downloaded", "Downloaded"],
      ["fileReceived", "File received"],
      ["revoked", "Revoked"],
      ["refused", "Refused"],
      ["locked", "Locked"],
    ];
    const activity = actions.map(([shareAction], i) => ({
      created: "2026-12-17T10:00:00.000Z",
      detail: {},
      ip: `10.0.0.${i}`,
      recipientEmail: "r@example.com",
      shareAction,
      userAgent: "ua",
    }));
    const fake = makeFake({
      activity,
      links: [
        makeLink({
          _id: "l1",
          fileName: "note.txt",
          recipientEmail: "r@example.com",
          status: "active",
        }),
      ],
    });
    const {getByTestId, getAllByText} = await renderList(fake);
    await press(getByTestId("links-row-l1"));
    for (const [, label] of actions) {
      expect(getAllByText(label).length).toBeGreaterThan(0);
    }
  });

  it("reaches links beyond the first page and revokes one", async () => {
    const links = Array.from({length: 51}, (_, i) =>
      makeLink({
        _id: `l${i + 1}`,
        fileName: `file-${i + 1}.txt`,
        recipientEmail: "r@example.com",
        status: "active",
      })
    );
    const fake = makeFake({links});
    const {getByTestId, queryByTestId} = await renderList(fake);
    expect(queryByTestId("links-row-l51")).toBeNull();
    await press(getByTestId("links-next-page"));
    expect(fake.calls.some((c) => c.url.includes("page=2"))).toBe(true);
    await press(getByTestId("links-row-l51"));
    await press(getByTestId("link-revoke-button"));
    await press(getByTestId("link-revoke-confirm"));
    expect(fake.calls.filter((c) => c.method === "POST")).toEqual([
      {method: "POST", url: "/document-links/l51/revoke"},
    ]);
  });

  it("returns to the first page with Previous and to the list with Back", async () => {
    const links = Array.from({length: 51}, (_, i) =>
      makeLink({
        _id: `l${i + 1}`,
        fileName: `file-${i + 1}.txt`,
        recipientEmail: "r@example.com",
        status: "active",
      })
    );
    const fake = makeFake({links});
    const {getByTestId, queryByTestId} = await renderList(fake);
    await press(getByTestId("links-next-page"));
    expect(getByTestId("links-row-l51")).toBeDefined();
    await press(getByTestId("links-prev-page"));
    expect(queryByTestId("links-row-l51")).toBeNull();
    expect(getByTestId("links-row-l1")).toBeDefined();
    await press(getByTestId("links-row-l1"));
    expect(getByTestId("link-detail")).toBeDefined();
    await press(getByTestId("link-detail-back"));
    expect(queryByTestId("link-detail")).toBeNull();
    expect(getByTestId("links-list")).toBeDefined();
  });

  it("revokes only after the confirm, with one call, then shows Revoked and no button", async () => {
    const fake = makeFake({
      links: [
        makeLink({
          _id: "l1",
          fileName: "note.txt",
          recipientEmail: "r@example.com",
          status: "active",
        }),
      ],
    });
    const {getByTestId, getAllByText, queryByTestId} = await renderList(fake);
    await press(getByTestId("links-row-l1"));
    await press(getByTestId("link-revoke-button"));
    expect(fake.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    await press(getByTestId("link-revoke-confirm"));
    const posts = fake.calls.filter((c) => c.method === "POST");
    expect(posts).toEqual([{method: "POST", url: "/document-links/l1/revoke"}]);
    expect(getAllByText("Revoked").length).toBeGreaterThan(0);
    expect(queryByTestId("link-revoke-button")).toBeNull();
  });

  it("offers no Revoke button on a link that is already revoked", async () => {
    const fake = makeFake({
      links: [
        makeLink({
          _id: "l1",
          fileName: "note.txt",
          recipientEmail: "r@example.com",
          revokedAt: "2026-12-17T09:00:00.000Z",
          status: "revoked",
        }),
      ],
    });
    const {getByTestId, queryByTestId} = await renderList(fake);
    await press(getByTestId("links-row-l1"));
    expect(getByTestId("link-detail")).toBeDefined();
    expect(queryByTestId("link-revoke-button")).toBeNull();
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

    it("renders file names and recipient emails as plain text, never as links", async () => {
      const fake = makeFake({
        links: [
          makeLink({
            _id: "evil1",
            fileName: "https://evil.example.com.pdf",
            recipientEmail: "x@example.com",
            status: "active",
          }),
        ],
      });
      const utils = await renderList(fake);
      expect(utils.getByText("https://evil.example.com.pdf")).toBeDefined();
      expect(utils.getByText("x@example.com")).toBeDefined();
      expect(linkedTexts(utils.UNSAFE_root, "example.com")).toEqual([]);
    });

    it("shows no share URL or token even when a row carries one", async () => {
      const fake = makeFake({
        links: [
          makeLink({
            _id: "leaky1",
            fileName: "note.txt",
            recipientEmail: "r@example.com",
            status: "active",
            token: "tok-leaked",
            url: "http://localhost:8082/share/tok-leaked",
          }),
        ],
      });
      const utils = await renderList(fake);
      expect(JSON.stringify(utils.toJSON())).not.toContain("tok-leaked");
      await press(utils.getByTestId("links-row-leaky1"));
      expect(utils.getByTestId("link-detail")).toBeDefined();
      expect(JSON.stringify(utils.toJSON())).not.toContain("tok-leaked");
    });
  });
});
