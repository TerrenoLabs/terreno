import {describe, expect, it} from "bun:test";
import {act, renderHook, waitFor} from "@testing-library/react-native";
import React from "react";

import {AdminWidgetContext} from "./adminContext";
import {LINKS_PAGE_SIZE, useDocumentLinksApi} from "./useDocumentLinksApi";

interface Sent {
  body?: unknown;
  method?: string;
  url: string;
}

const makeWrapper = (
  rpc: (args: Sent) => Promise<unknown>
): React.FC<{children: React.ReactNode}> => {
  const Wrapper: React.FC<{children: React.ReactNode}> = ({children}) => (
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
      {children}
    </AdminWidgetContext.Provider>
  );
  return Wrapper;
};

describe("useDocumentLinksApi", () => {
  it("lists a page of links from a list envelope", async () => {
    const sent: Sent[] = [];
    const wrapper = makeWrapper(async (args) => {
      sent.push(args);
      return {data: [{_id: "l1"}], page: 2};
    });
    const {result} = renderHook(() => useDocumentLinksApi("/documents").useLinksQuery(2), {
      wrapper,
    });
    await waitFor(() => expect(result.current.data).toEqual([{_id: "l1"}] as never));
    expect(sent[0].url).toBe(`/document-links?limit=${LINKS_PAGE_SIZE}&page=2`);
  });

  it("reads a bare activity array and skips the request without a link id", async () => {
    const sent: Sent[] = [];
    const wrapper = makeWrapper(async (args) => {
      sent.push(args);
      return [{created: "2026-12-17T10:00:00.000Z", shareAction: "opened"}];
    });
    const {result, rerender} = renderHook(
      ({id}: {id: string | null}) => useDocumentLinksApi("/documents").useActivityQuery(id),
      {initialProps: {id: null as string | null}, wrapper}
    );
    expect(sent).toEqual([]);
    rerender({id: "l1"});
    await waitFor(() => expect(result.current.data?.[0]?.shareAction).toBe("opened"));
    expect(sent[0].url).toBe("/document-links/l1/activity");
  });

  it("answers an empty list when the response holds no rows", async () => {
    const wrapper = makeWrapper(async () => ({data: {unexpected: true}}));
    const {result} = renderHook(() => useDocumentLinksApi("/documents").useLinksQuery(), {
      wrapper,
    });
    await waitFor(() => expect(result.current.data).toEqual([]));
  });

  it("posts share, request and revoke calls and unwraps their data", async () => {
    const sent: Sent[] = [];
    const wrapper = makeWrapper(async (args) => {
      sent.push(args);
      return {data: {url: `https://app.test${args.url}`}};
    });
    const {result} = renderHook(
      () => {
        const api = useDocumentLinksApi("/documents");
        return {
          request: api.useCreateRequestMutation(),
          revoke: api.useRevokeMutation(),
          share: api.useCreateShareMutation(),
        };
      },
      {wrapper}
    );
    const shareBody = {
      expiresInHours: 24,
      key: "a.pdf",
      maxDownloads: 1,
      recipientEmail: "r@example.com",
      sendEmail: true,
    };
    const requestBody = {
      expiresInHours: 24,
      maxFiles: 2,
      recipientEmail: "r@example.com",
      sendEmail: false,
    };
    let replies: unknown[] = [];
    await act(async () => {
      replies = [
        await result.current.share[0](shareBody).unwrap(),
        await result.current.request[0](requestBody).unwrap(),
        await result.current.revoke[0]("l1").unwrap(),
      ];
    });
    expect(sent.map(({body, method, url}) => ({body, method, url}))).toEqual([
      {body: shareBody, method: "POST", url: "/document-links/share"},
      {body: requestBody, method: "POST", url: "/document-links/request"},
      {body: undefined, method: "POST", url: "/document-links/l1/revoke"},
    ]);
    expect(replies).toEqual([
      {url: "https://app.test/document-links/share"},
      {url: "https://app.test/document-links/request"},
      {url: "https://app.test/document-links/l1/revoke"},
    ]);
  });
});
