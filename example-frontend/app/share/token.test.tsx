import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {SharedDocumentScreen} from "@terreno/admin-frontend";
import {TerrenoProvider} from "@terreno/ui";
import {act, type RenderResult, render} from "@testing-library/react-native";
import {useLocalSearchParams} from "expo-router";
import type React from "react";
import type {ReactNode} from "react";

import SharedDocument from "./[token]";

const searchParams = useLocalSearchParams as unknown as {
  mockImplementation: (impl: () => {token?: string | string[]}) => void;
};

const Wrapper: React.FC<{children: ReactNode}> = ({children}) => (
  <TerrenoProvider>{children}</TerrenoProvider>
);

interface Call {
  body: string;
  url: string;
}

let realFetch: typeof globalThis.fetch;
let calls: Call[] = [];

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) {
    await act(async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
};

const renderRoute = async (): Promise<RenderResult> => {
  const view = render(<SharedDocument />, {wrapper: Wrapper});
  await settle();
  return view;
};

describe("share route", () => {
  beforeEach((): void => {
    realFetch = globalThis.fetch;
    calls = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
      calls.push({body: typeof init?.body === "string" ? init.body : "", url: String(input)});
      return new Response(JSON.stringify({data: {kind: "share", status: "active"}}), {
        headers: {"content-type": "application/json"},
        status: 200,
      });
    }) as typeof globalThis.fetch;
  });

  afterEach((): void => {
    globalThis.fetch = realFetch;
    searchParams.mockImplementation(() => ({}));
  });

  it("hands the path token to the screen, which posts it in the body and never shows it", async (): Promise<void> => {
    searchParams.mockImplementation(() => ({token: "tok-route-1"}));
    const view = await renderRoute();
    expect(view.UNSAFE_getByType(SharedDocumentScreen).props.token).toBe("tok-route-1");
    expect(calls).toHaveLength(1);
    expect(calls[0].url.endsWith("/document-links/access/status")).toBe(true);
    expect(calls[0].url).not.toContain("tok-route-1");
    expect(JSON.parse(calls[0].body)).toEqual({token: "tok-route-1"});
    expect(view.getByTestId("share-email-input")).toBeDefined();
    expect(JSON.stringify(view.toJSON())).not.toContain("tok-route-1");
  });

  it("uses only the first token when the path repeats the parameter", async (): Promise<void> => {
    searchParams.mockImplementation(() => ({token: ["tok-first", "tok-second"]}));
    const view = await renderRoute();
    expect(view.UNSAFE_getByType(SharedDocumentScreen).props.token).toBe("tok-first");
    expect(calls.map((call) => JSON.parse(call.body))).toEqual([{token: "tok-first"}]);
  });

  it("passes an empty token when the path has none", async (): Promise<void> => {
    searchParams.mockImplementation(() => ({}));
    const view = await renderRoute();
    expect(view.UNSAFE_getByType(SharedDocumentScreen).props.token).toBe("");
  });
});
