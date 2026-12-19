import {afterEach, describe, it} from "bun:test";
import {createApiClient} from "@terreno/syncdb/api";
import {SessionProvider} from "@terreno/syncdb/auth";
import {ApiClientProvider} from "@terreno/syncdb/react";
import {TerrenoProvider} from "@terreno/ui";
import {type RenderResult, render} from "@testing-library/react-native";
import {assert} from "chai";
import {useLocalSearchParams} from "expo-router";
import type React from "react";
import type {ReactNode} from "react";
import {Platform} from "react-native";
import {SafeAreaProvider} from "react-native-safe-area-context";

import DocumentsScreen from "./documents";

const SAFE_AREA_METRICS = {
  frame: {height: 844, width: 390, x: 0, y: 0},
  insets: {bottom: 0, left: 0, right: 0, top: 0},
};

const searchParams = useLocalSearchParams as unknown as {
  mockImplementation: (impl: () => {section?: string | string[]}) => void;
};

const signedOutSession = {
  getSession: async (): Promise<null> => null,
  signOut: async (): Promise<void> => {},
};
const apiClient = createApiClient({baseUrl: "http://localhost:4000"});

const Wrapper: React.FC<{children: ReactNode}> = ({children}) => (
  <SessionProvider source={signedOutSession}>
    <ApiClientProvider client={apiClient}>
      <TerrenoProvider>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>{children}</SafeAreaProvider>
      </TerrenoProvider>
    </ApiClientProvider>
  </SessionProvider>
);

const setPlatform = (os: string): void => {
  (Platform as unknown as {OS: string}).OS = os;
};
const originalOs = Platform.OS;

describe("DocumentsScreen signing section", () => {
  afterEach((): void => {
    setPlatform(originalOs);
    searchParams.mockImplementation(() => ({}));
  });

  it("offers a Signing section on web and opens it from the section param", (): void => {
    setPlatform("web");
    searchParams.mockImplementation(() => ({section: "signing"}));
    const view: RenderResult = render(<DocumentsScreen />, {wrapper: Wrapper});
    assert.exists(view.getByTestId("signing-section"));
  });

  it("hides Signing on native while web keeps it and the other sections", (): void => {
    setPlatform("web");
    searchParams.mockImplementation(() => ({section: "signing"}));
    const web = render(<DocumentsScreen />, {wrapper: Wrapper});
    assert.exists(web.getByTestId("signing-section"));
    web.unmount();

    setPlatform("ios");
    const native = render(<DocumentsScreen />, {wrapper: Wrapper});
    assert.isNull(native.queryByTestId("signing-section"));
    assert.exists(native.getByTestId("document-refresh-button"));
    native.unmount();

    setPlatform("web");
    searchParams.mockImplementation(() => ({section: "pdf"}));
    const pdf = render(<DocumentsScreen />, {wrapper: Wrapper});
    assert.exists(pdf.getByTestId("pdf-screen"));
    assert.isNull(pdf.queryByTestId("signing-section"));
  });
});
