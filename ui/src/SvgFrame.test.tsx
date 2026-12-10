import {describe, expect, it} from "bun:test";
import {Platform} from "react-native";
import {SvgFrame, svgAspectRatio, svgDataUrl} from "./SvgFrame";
import {renderWithTheme} from "./test-utils";

const withPlatform = (os: typeof Platform.OS, run: () => void): void => {
  const original = Platform.OS;
  Object.defineProperty(Platform, "OS", {configurable: true, value: os});
  try {
    run();
  } finally {
    Object.defineProperty(Platform, "OS", {configurable: true, value: original});
  }
};

describe("svgAspectRatio", () => {
  it("reads the viewBox, then width and height, then falls back to square", () => {
    expect(svgAspectRatio('<svg viewBox="0 0 120 80"></svg>')).toBe(1.5);
    expect(svgAspectRatio('<svg viewBox="0,0,50,100"></svg>')).toBe(0.5);
    expect(svgAspectRatio('<svg width="200" height="50"></svg>')).toBe(4);
    expect(svgAspectRatio('<svg viewBox="0 0 0 0"></svg>')).toBe(1);
    expect(svgAspectRatio("<svg></svg>")).toBe(1);
  });
});

describe("svgDataUrl", () => {
  it("adds the svg namespace a browser needs, once", () => {
    const decoded = (url: string): string =>
      decodeURIComponent(url.replace("data:image/svg+xml;charset=utf-8,", ""));
    expect(decoded(svgDataUrl(' <svg viewBox="0 0 1 1"></svg>'))).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>'
    );
    const named = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
    expect(decoded(svgDataUrl(named))).toBe(named);
  });
});

describe("SvgFrame", () => {
  it("renders an img with a data URL on web, so the drawing runs no script", () => {
    withPlatform("web", () => {
      const view = renderWithTheme(
        <SvgFrame alt="Dot" svg='<svg viewBox="0 0 2 1"><circle r="1"/></svg>' testID="dot" />
      );
      const img = view.UNSAFE_getByType("img" as never);
      expect(img.props.alt).toBe("Dot");
      expect(img.props.src.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
      expect(view.queryByTestId("dot-drawing")).toBeNull();
    });
  });

  it("draws with SvgXml on native", () => {
    withPlatform("ios", () => {
      const view = renderWithTheme(
        <SvgFrame alt="Dot" svg='<svg viewBox="0 0 2 1"><circle r="1"/></svg>' testID="dot" />
      );
      expect(view.getByTestId("dot-drawing").props.width).toBe("100%");
      expect(view.getByText("Dot")).toBeTruthy();
    });
  });
});

describe("SvgFrame with a PNG data-URL image", () => {
  const svg =
    '<svg viewBox="0 0 10 10"><image href="data:image/png;base64,iVBORw0KGgo=" width="10" height="10"/></svg>';

  it("keeps the image element in the data URL on web", () => {
    withPlatform("web", () => {
      const view = renderWithTheme(<SvgFrame alt="Photo" svg={svg} testID="photo" />);
      const img = view.UNSAFE_getByType("img" as never);
      const decoded = decodeURIComponent(
        img.props.src.replace("data:image/svg+xml;charset=utf-8,", "")
      );
      expect(decoded).toContain('<image href="data:image/png;base64,iVBORw0KGgo="');
    });
  });

  it("passes the image markup to SvgXml unchanged on native", () => {
    withPlatform("ios", () => {
      const view = renderWithTheme(<SvgFrame alt="Photo" svg={svg} testID="photo" />);
      expect(view.getByTestId("photo-drawing").props.xml).toBe(svg);
    });
  });
});
