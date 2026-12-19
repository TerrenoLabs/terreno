// Runs in its own process: the modal tests replace `useDocumentLinksApi` with a double through
// `mock.module`, which would leak into this file if it shared their process.
import {afterEach, describe, expect, it} from "bun:test";
import {act, renderHook} from "@testing-library/react-native";
import React from "react";

import {AdminProvider} from "../AdminProvider";
import {useDocumentLinksApi} from "../useDocumentLinksApi";

const originalFetch = globalThis.fetch;

interface FetchCall {
  body: unknown;
  method?: string;
  url: string;
}

const stubFetch = (responseBody: unknown, status = 201): FetchCall[] => {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      method: init?.method,
      url: String(url),
    });
    return new Response(JSON.stringify(responseBody), {
      headers: {"Content-Type": "application/json"},
      status,
    });
  }) as typeof fetch;
  return calls;
};

const wrapper: React.FC<{children: React.ReactNode}> = ({children}) =>
  React.createElement(AdminProvider, {
    apiBase: "/admin",
    apiOrigin: "http://api.test",
    children,
    routeBase: "/admin",
  });

describe("useDocumentLinksApi", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("POSTs a share body to /document-links/share and resolves the unwrapped data", async () => {
    const calls = stubFetch({
      data: {link: {_id: "l1"}, url: "http://localhost:8082/share/abc123"},
    });
    const {result} = renderHook(() => useDocumentLinksApi("/documents").useCreateShareMutation(), {
      wrapper,
    });
    const [createShare] = result.current;
    const body = {
      expiresInHours: 168,
      key: "users/u1/note.txt",
      maxDownloads: 1,
      recipientEmail: "recipient@example.com",
      sendEmail: true,
    };
    let response: unknown;
    await act(async () => {
      response = await createShare(body).unwrap();
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://api.test/document-links/share");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].body).toEqual(body);
    expect(response).toMatchObject({url: "http://localhost:8082/share/abc123"});
  });

  it("POSTs a request body to /document-links/request and resolves the unwrapped data", async () => {
    const calls = stubFetch({
      data: {link: {_id: "l2"}, url: "http://localhost:8082/upload/req-token"},
    });
    const {result} = renderHook(
      () => useDocumentLinksApi("/documents").useCreateRequestMutation(),
      {wrapper}
    );
    const [createRequest] = result.current;
    const body = {
      expiresInHours: 168,
      maxFiles: 10,
      recipientEmail: "family@example.com",
      sendEmail: true,
    };
    let response: unknown;
    await act(async () => {
      response = await createRequest(body).unwrap();
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://api.test/document-links/request");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].body).toEqual(body);
    expect(response).toMatchObject({url: "http://localhost:8082/upload/req-token"});
  });

  it("rejects with the status when the server answers 404", async () => {
    stubFetch({title: "File not found"}, 404);
    const {result} = renderHook(() => useDocumentLinksApi("/documents").useCreateShareMutation(), {
      wrapper,
    });
    const [createShare] = result.current;
    let caught: {status?: number} | undefined;
    await act(async () => {
      try {
        await createShare({
          expiresInHours: 168,
          key: "missing.txt",
          maxDownloads: 1,
          recipientEmail: "recipient@example.com",
          sendEmail: true,
        }).unwrap();
      } catch (error) {
        caught = error as {status?: number};
      }
    });
    expect(caught).toBeDefined();
    expect(caught?.status).toBe(404);
  });
});
