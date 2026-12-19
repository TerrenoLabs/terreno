import {describe, it} from "bun:test";
import {createApiClient} from "@terreno/syncdb/api";
import {SessionProvider} from "@terreno/syncdb/auth";
import {ApiClientProvider} from "@terreno/syncdb/react";
import {TerrenoProvider} from "@terreno/ui";
import {render, waitFor} from "@testing-library/react-native";
import {assert} from "chai";
import type React from "react";
import type {ReactNode} from "react";
import {SafeAreaProvider} from "react-native-safe-area-context";

import {SigningSection} from "./SigningSection";

const METRICS = {
  frame: {height: 844, width: 390, x: 0, y: 0},
  insets: {bottom: 0, left: 0, right: 0, top: 0},
};
const session = {
  getSession: async (): Promise<null> => null,
  signOut: async (): Promise<void> => {},
};

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}, status});

const renderWith = (fetchImpl: typeof fetch, props: {allowUpload: boolean}) => {
  const client = createApiClient({baseUrl: "http://localhost:4000", fetchImpl});
  const Wrapper: React.FC<{children: ReactNode}> = ({children}) => (
    <SessionProvider source={session}>
      <ApiClientProvider client={client}>
        <TerrenoProvider>
          <SafeAreaProvider initialMetrics={METRICS}>{children}</SafeAreaProvider>
        </TerrenoProvider>
      </ApiClientProvider>
    </SessionProvider>
  );
  return render(<SigningSection {...props} />, {wrapper: Wrapper});
};

describe("SigningSection", () => {
  it("shows a loading indicator while the owner's envelopes load", (): void => {
    const view = renderWith((() => new Promise<Response>(() => {})) as unknown as typeof fetch, {
      allowUpload: true,
    });
    assert.exists(view.getByTestId("signing-section"));
    assert.exists(view.getByTestId("signing-loading"));
  });

  it("shows the empty state with an Upload PDF action", async (): Promise<void> => {
    const view = renderWith(
      (async () => jsonResponse(200, {data: []})) as unknown as typeof fetch,
      {
        allowUpload: true,
      }
    );
    await waitFor(() => assert.exists(view.getByTestId("signing-empty")));
    assert.exists(view.getByTestId("signing-upload-button"));
  });

  it("explains that uploads are off and offers no upload action", async (): Promise<void> => {
    const view = renderWith(
      (async () => jsonResponse(200, {data: []})) as unknown as typeof fetch,
      {
        allowUpload: false,
      }
    );
    await waitFor(() => assert.exists(view.getByTestId("signing-upload-disabled")));
    assert.isNull(view.queryByTestId("signing-upload-button"));
  });

  it("shows an error with a retry action when loading fails", async (): Promise<void> => {
    const view = renderWith(
      (async () => jsonResponse(500, {title: "Server error"})) as unknown as typeof fetch,
      {allowUpload: true}
    );
    await waitFor(() => assert.exists(view.getByTestId("signing-error")));
    assert.exists(view.getByTestId("signing-retry-button"));
  });
});
