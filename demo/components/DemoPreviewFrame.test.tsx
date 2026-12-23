import {afterEach, describe, expect, it} from "bun:test";
import {Text} from "@terreno/ui";
import * as expoFont from "expo-font";
import {Platform} from "react-native";

import {renderWithTheme} from "../../ui/src/test-utils";
import {PREVIEW_FONTS} from "../previewFonts";
import {DemoPreviewFrame} from "./DemoPreviewFrame";

type FontsResult = [boolean, Error | null];
type MockableUseFonts = typeof expoFont.useFonts & {
  mockImplementation: (impl: () => FontsResult) => void;
  mock: {calls: unknown[][]};
};

const useFontsMock = expoFont.useFonts as MockableUseFonts;

const setFonts = (result: FontsResult): void => {
  useFontsMock.mockImplementation(() => result);
};

const renderFrame = (): ReturnType<typeof renderWithTheme> =>
  renderWithTheme(
    <DemoPreviewFrame>
      <Text testID="story-child">Story</Text>
    </DemoPreviewFrame>
  );

describe("DemoPreviewFrame", () => {
  afterEach(() => {
    setFonts([true, null]);
  });

  it("holds back the story and demo-preview-root until every preview font has loaded", () => {
    setFonts([false, null]);
    const {queryByTestId} = renderFrame();
    expect(queryByTestId("demo-preview-loading")).toBeTruthy();
    expect(queryByTestId("demo-preview-root")).toBeNull();
    expect(queryByTestId("story-child")).toBeNull();
  });

  it("renders the story inside demo-preview-root once fonts load", () => {
    const {queryByTestId} = renderFrame();
    expect(queryByTestId("demo-preview-root")).toBeTruthy();
    expect(queryByTestId("story-child")).toBeTruthy();
    expect(queryByTestId("demo-preview-loading")).toBeNull();
  });

  it("does not hold the story back on web, where CSS fonts already gate paint", () => {
    setFonts([false, null]);
    const original = Platform.OS;
    Object.defineProperty(Platform, "OS", {configurable: true, value: "web"});
    try {
      const {queryByTestId} = renderFrame();
      expect(queryByTestId("demo-preview-root")).toBeTruthy();
    } finally {
      Object.defineProperty(Platform, "OS", {configurable: true, value: original});
    }
  });

  it("still renders the story when a font fails to load", () => {
    setFonts([false, new Error("font missing")]);
    const {queryByTestId} = renderFrame();
    expect(queryByTestId("demo-preview-root")).toBeTruthy();
  });

  it("waits on the ui text, heading, and signature families", () => {
    renderFrame();
    const requested = useFontsMock.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(requested).toBe(PREVIEW_FONTS);
    for (const family of ["text", "heading", "signature-caveat", "signature-sacramento"]) {
      expect(Object.keys(requested)).toContain(family);
    }
  });
});
