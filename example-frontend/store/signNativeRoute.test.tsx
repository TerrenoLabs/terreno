/**
 * T12: the /sign route inside the iOS app. A universal link carries the one-time invitation in
 * its fragment. The route reads it on entry, uses it only for the code exchange, and scrubs it:
 * it never lands in navigation state, persistent storage or a request URL.
 */
import {afterEach, beforeEach, describe, expect, it, mock} from "bun:test";
import {asyncStorage, secureStore} from "@terreno/test/expo/authTokenStorage";
import {TerrenoProvider} from "@terreno/ui";
import {fireEvent, render, waitFor} from "@testing-library/react-native";
import * as Linking from "expo-linking";
import {router, useRouter} from "expo-router";
import type React from "react";
import type {ReactNode} from "react";
import {SafeAreaProvider} from "react-native-safe-area-context";

const INVITATION = "Q".repeat(43);
const LINK = `https://app.example.test/sign#${INVITATION}`;
const METRICS = {
  frame: {height: 844, width: 390, x: 0, y: 0},
  insets: {bottom: 0, left: 0, right: 0, top: 0},
};

interface MockFn {
  mock: {calls: unknown[][]; results: {value: unknown}[]};
  mockImplementation: (impl: () => unknown) => void;
}

const linkingUrlMock = Linking.useLinkingURL as unknown as MockFn;
const useRouterMock = useRouter as unknown as MockFn;

const fetchCalls: {body: string; url: string}[] = [];
const originalFetch = globalThis.fetch;

const Wrapper: React.FC<{children: ReactNode}> = ({children}) => (
  <TerrenoProvider>
    <SafeAreaProvider initialMetrics={METRICS}>{children}</SafeAreaProvider>
  </TerrenoProvider>
);

const renderRoute = async (): Promise<ReturnType<typeof render>> => {
  const {default: SignRoute} = (await import("../app/sign/index")) as {default: React.FC};
  return render(<SignRoute />, {wrapper: Wrapper});
};

/** Every argument any router handle (static or from useRouter) was called with, as text. */
const routerArguments = (): string => {
  const handles = [
    router as unknown as Record<string, unknown>,
    ...useRouterMock.mock.results.map((r) => r.value as Record<string, unknown>),
  ];
  const seen: unknown[] = [];
  for (const handle of handles) {
    for (const method of Object.values(handle ?? {})) {
      const calls = (method as Partial<MockFn>)?.mock?.calls ?? [];
      seen.push(...calls);
    }
  }
  return JSON.stringify(seen);
};

/**
 * Press a button whatever @terreno/ui is at the moment. Bun's mock.module is process-global, so a
 * sibling suite (NotificationCenter.test.tsx) can leave a host stub that passes `onClick` straight
 * through instead of wiring `onPress`. Fire whichever handler the rendered element carries.
 */
const pressButton = (element: ReturnType<ReturnType<typeof render>["getByTestId"]>): void => {
  const props = element.props as {onClick?: unknown; onPress?: unknown};
  if (typeof props.onPress !== "function" && typeof props.onClick === "function") {
    fireEvent(element, "click");
    return;
  }
  fireEvent.press(element);
};

describe("sign route on iOS: invitation from a universal link", () => {
  beforeEach(() => {
    fetchCalls.length = 0;
    linkingUrlMock.mockImplementation(() => LINK);
    globalThis.fetch = mock(async (input: unknown, init?: RequestInit): Promise<Response> => {
      fetchCalls.push({body: String(init?.body ?? ""), url: String(input)});
      return new Response(JSON.stringify({data: {}}), {
        headers: {"content-type": "application/json"},
        status: 200,
      });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    linkingUrlMock.mockImplementation(() => null);
    globalThis.fetch = originalFetch;
  });

  it("opens the request-code screen without a login", async () => {
    const view = await renderRoute();
    await waitFor(() => expect(view.getByTestId("sign-request-root")).toBeTruthy());
    expect(view.getByTestId("sign-request-code-button")).toBeTruthy();
    expect(view.queryByTestId("signing-placement")).toBeNull();
  });

  it("uses the invitation only in the body of the code request", async () => {
    const view = await renderRoute();
    await waitFor(() => expect(view.getByTestId("sign-request-code-button")).toBeTruthy());
    pressButton(view.getByTestId("sign-request-code-button"));
    await waitFor(() =>
      expect(fetchCalls.some((c) => c.url.endsWith("/signing/challenge"))).toBe(true)
    );
    const challenge = fetchCalls.find((c) => c.url.endsWith("/signing/challenge"));
    expect(challenge?.body).toContain(INVITATION);
    for (const call of fetchCalls) {
      expect(call.url).not.toContain(INVITATION);
    }
  });

  it("scrubs the invitation on entry: no navigation call or stored value carries it", async () => {
    const view = await renderRoute();
    await waitFor(() => expect(view.getByTestId("sign-request-code-button")).toBeTruthy());
    pressButton(view.getByTestId("sign-request-code-button"));
    await waitFor(() => expect(fetchCalls.length).toBeGreaterThan(0));
    expect(routerArguments()).not.toContain(INVITATION);
    expect(JSON.stringify(secureStore)).not.toContain(INVITATION);
    expect(JSON.stringify(asyncStorage)).not.toContain(INVITATION);
  });
});
