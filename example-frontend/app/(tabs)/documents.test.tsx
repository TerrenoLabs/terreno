import {afterEach, describe, it} from "bun:test";
import {createApiClient} from "@terreno/syncdb/api";
import {SessionProvider} from "@terreno/syncdb/auth";
import {ApiClientProvider} from "@terreno/syncdb/react";
import {TerrenoProvider} from "@terreno/ui";
import {act, fireEvent, type RenderResult, render} from "@testing-library/react-native";
import {assert} from "chai";
import {router, useLocalSearchParams} from "expo-router";
import type React from "react";
import type {ReactNode} from "react";
import {SafeAreaProvider} from "react-native-safe-area-context";

import DocumentsScreen from "./documents";

const SAFE_AREA_METRICS = {
  frame: {height: 844, width: 390, x: 0, y: 0},
  insets: {bottom: 0, left: 0, right: 0, top: 0},
};

const searchParams = useLocalSearchParams as unknown as {
  mockImplementation: (impl: () => {section?: string | string[]}) => void;
};

const setParams = router.setParams as unknown as {
  mockClear: () => void;
  mock: {calls: unknown[][]};
};
const push = router.push as unknown as {mockClear: () => void; mock: {calls: unknown[][]}};

// A signed-out session source: no user, nothing to sign out of.
const signedOutSession = {
  getSession: async (): Promise<null> => null,
  signOut: async (): Promise<void> => {},
};

// Signed out (userId null), so flag queries are skipped and this client sends nothing.
const apiClient = createApiClient({baseUrl: "http://localhost:4000"});

// A signed-in session whose backend either mounts the document links routes or answers 404.
const buildSignedInWrapper = ({
  hasSharing,
}: {
  hasSharing: boolean;
}): React.FC<{children: ReactNode}> => {
  const source = {
    getSession: async () => ({user: {id: "u1"}, userId: "u1"}),
    signOut: async (): Promise<void> => {},
  };
  const fetchImpl = async (input: string): Promise<Response> => {
    const isLinks = input.includes("/document-links");
    if (isLinks && !hasSharing) {
      return new Response(JSON.stringify({title: "Not found"}), {
        headers: {"content-type": "application/json"},
        status: 404,
      });
    }
    return new Response(
      JSON.stringify(isLinks ? {data: [], limit: 1, more: false, page: 1, total: 0} : {}),
      {
        headers: {"content-type": "application/json"},
        status: 200,
      }
    );
  };
  const client = createApiClient({baseUrl: "http://localhost:4000", fetchImpl});
  const SignedInWrapper: React.FC<{children: ReactNode}> = ({children}) => (
    <SessionProvider source={source as never}>
      <ApiClientProvider client={client}>
        <TerrenoProvider>
          <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>{children}</SafeAreaProvider>
        </TerrenoProvider>
      </ApiClientProvider>
    </SessionProvider>
  );
  return SignedInWrapper;
};

const Wrapper: React.FC<{children: ReactNode}> = ({children}) => (
  <SessionProvider source={signedOutSession}>
    <ApiClientProvider client={apiClient}>
      <TerrenoProvider>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>{children}</SafeAreaProvider>
      </TerrenoProvider>
    </ApiClientProvider>
  </SessionProvider>
);

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) {
    await act(async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
};

const renderDocuments = (): RenderResult => render(<DocumentsScreen />, {wrapper: Wrapper});

// lg segments render Heading. The UI test mock does not put Heading children on a
// host Text node, so press the segment by its label string.
const pressSegment = (view: RenderResult, label: string): void => {
  const labelNode = view.UNSAFE_root.findAll(
    (node) => Array.isArray(node.children) && node.children.some((child) => child === label)
  )[0];
  assert.exists(labelNode);
  let current: typeof labelNode | null = labelNode;
  while (current && typeof current.props.onPress !== "function") {
    current = current.parent;
  }
  assert.exists(current);
  fireEvent.press(current);
};

describe("DocumentsScreen", () => {
  afterEach((): void => {
    searchParams.mockImplementation(() => ({}));
    setParams.mockClear();
    push.mockClear();
  });

  it("opens on Files and switches sections from the control and the URL", (): void => {
    const view = renderDocuments();
    assert.exists(view.getByTestId("documents-screen"));
    assert.exists(view.getByTestId("document-refresh-button"));

    pressSegment(view, "Consents");
    assert.deepEqual(setParams.mock.calls[0]?.[0], {section: "consents"});

    searchParams.mockImplementation(() => ({section: "consents"}));
    view.rerender(<DocumentsScreen />);
    assert.exists(view.getByText("My Consents"));

    searchParams.mockImplementation(() => ({section: ["pdf"]}));
    view.rerender(<DocumentsScreen />);
    assert.exists(view.getByTestId("pdf-screen"));

    searchParams.mockImplementation(() => ({section: "not-a-section"}));
    view.rerender(<DocumentsScreen />);
    assert.exists(view.getByTestId("document-refresh-button"));
  });

  it("switches between Files and Links", async (): Promise<void> => {
    const view = render(<DocumentsScreen />, {wrapper: buildSignedInWrapper({hasSharing: true})});
    await settle();
    pressSegment(view, "Links");
    assert.deepEqual(setParams.mock.calls[0]?.[0], {section: "links"});

    searchParams.mockImplementation(() => ({section: "links"}));
    view.rerender(<DocumentsScreen />);
    assert.notExists(view.queryByTestId("document-refresh-button"));

    searchParams.mockImplementation(() => ({section: "files"}));
    view.rerender(<DocumentsScreen />);
    assert.exists(view.getByTestId("document-refresh-button"));
  });

  it("opens storage settings from the files browser", async (): Promise<void> => {
    const view = renderDocuments();
    await act(async (): Promise<void> => {
      fireEvent.press(view.getByLabelText("Storage settings"));
    });
    assert.equal(push.mock.calls[0]?.[0], "/gcs-settings");
  });
});

describe("DocumentsScreen sharing availability", () => {
  afterEach((): void => {
    searchParams.mockImplementation(() => ({}));
  });

  it("shows the Links section when the backend mounts sharing", async (): Promise<void> => {
    const view = render(<DocumentsScreen />, {wrapper: buildSignedInWrapper({hasSharing: true})});
    await settle();
    assert.exists(view.UNSAFE_root.findAll((n) => n.children?.includes?.("Links"))[0]);
  });

  it("hides the Links section when the links routes answer 404", async (): Promise<void> => {
    const view = render(<DocumentsScreen />, {wrapper: buildSignedInWrapper({hasSharing: false})});
    await settle();
    assert.notExists(view.UNSAFE_root.findAll((n) => n.children?.includes?.("Links"))[0]);
    assert.exists(view.UNSAFE_root.findAll((n) => n.children?.includes?.("Consents"))[0]);
  });
});
