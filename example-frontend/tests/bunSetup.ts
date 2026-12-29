import {mock} from "bun:test";
import {randomUUID as nodeRandomUUID} from "node:crypto";
import React from "react";

// Loaded after tests/testPreload.ts registers the @terreno/test Expo environment (which mocks
// react-native). Static imports would be evaluated too early and parse react-native's Flow entry.
// @expo/ui's native views need a Host and its web build needs react-native-web internals the bun
// environment does not provide, so stub the bottom sheet before @terreno/ui loads it.
mock.module("@expo/ui/community/bottom-sheet", () => ({
  BottomSheetView: ({children}: {children?: React.ReactNode}): React.ReactElement =>
    React.createElement("BottomSheetView", null, children),
  default: ({children}: {children?: React.ReactNode}): React.ReactElement =>
    React.createElement("BottomSheet", null, children),
}));
const actualUi = await import("@terreno/ui");
const actualSyncDbSdk = await import("@/store/syncDbSdk");

(
  globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean;
  }
).IS_REACT_ACT_ENVIRONMENT = true;

interface MockUiProps {
  children?: React.ReactNode;
  disabled?: boolean;
  onClick?: () => void;
  testID?: string;
  text?: string;
  title?: string;
}

const createUiElement = (name: string): React.FC<MockUiProps> => {
  return ({children, text, title, ...props}): React.ReactElement => {
    const ReactNativeText = require("react-native").Text as React.ComponentType<{
      children?: React.ReactNode;
    }>;
    return React.createElement(
      name,
      props,
      title ? React.createElement(ReactNativeText, null, title) : null,
      text ? React.createElement(ReactNativeText, null, text) : null,
      children
    );
  };
};

const uiMocks = {
  AreaChart: createUiElement("AreaChart"),
  BarChart: createUiElement("BarChart"),
  Box: createUiElement("Box"),
  Button: ({disabled, onClick, testID, text}: MockUiProps): React.ReactElement =>
    React.createElement(
      "Button",
      {
        accessibilityState: {disabled: Boolean(disabled)},
        disabled,
        onPress: disabled ? undefined : onClick,
        testID,
      },
      // A host Text child so getByText finds a button by its label, as with the real Button.
      React.createElement(require("react-native").Text, null, text)
    ),
  Card: createUiElement("Card"),
  DashboardGrid: createUiElement("DashboardGrid"),
  DashboardGridItem: createUiElement("DashboardGridItem"),
  DonutChart: createUiElement("DonutChart"),
  Heading: createUiElement("Heading"),
  LineChart: createUiElement("LineChart"),
  NotificationBell: createUiElement("NotificationBell"),
  NotificationInbox: createUiElement("NotificationInbox"),
  NotificationPreferences: createUiElement("NotificationPreferences"),
  Page: createUiElement("Page"),
  resolveAskFilesAsDataUrls: async (): Promise<[]> => [],
  Scorecard: createUiElement("Scorecard"),
  SideDrawer: ({
    children,
    renderContent,
    ...props
  }: MockUiProps & {renderContent?: () => React.ReactNode}): React.ReactElement =>
    React.createElement("SideDrawer", props, children, renderContent?.()),
  selectedFileMimeType: (file: {mimeType?: string; name: string}): string => {
    if (file.name.endsWith(".csv")) {
      return "text/csv";
    }
    return file.mimeType ?? "application/octet-stream";
  },
  TerrenoProvider: createUiElement("TerrenoProvider"),
  Text: createUiElement("Text"),
  useStoredState: () => ["", async (): Promise<void> => undefined, false],
};

// Chart and notification stand-ins stay mocked. Other UI exports stay real so
// screens such as Documents can render SegmentedControl.
const uiModuleMock = {
  ...actualUi,
  ...uiMocks,
  TerrenoProvider: actualUi.TerrenoProvider,
};

mock.module("@terreno/ui", () => uiModuleMock);
mock.module("../../ui/dist/index.js", () => uiModuleMock);
mock.module("../../ui/src/index.tsx", () => uiModuleMock);

const syncDbSdkMocks = {
  ...actualSyncDbSdk,
  useTodos: () => ({data: []}),
};

// expo-crypto's native module does not load under Bun; Node's crypto is the same secure source.
mock.module("expo-crypto", () => ({randomUUID: nodeRandomUUID}));

mock.module("@/store/syncDbSdk", () => syncDbSdkMocks);
mock.module("../store/syncDbSdk.ts", () => syncDbSdkMocks);
mock.module("../store/syncDbSdk", () => syncDbSdkMocks);
