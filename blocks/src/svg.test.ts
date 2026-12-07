import {describe, expect, it} from "bun:test";

import {BLOCK_LIMITS} from "./limits";
import {isSafeSvgAttributeValue, svgMarkupIssues} from "./svg";
import {validateBlocks} from "./validate";

const codes = (svg: string): string[] => svgMarkupIssues(svg, "blocks[0].svg").map((e) => e.code);

describe("svgMarkupIssues", () => {
  it("accepts shapes, text, gradients, and in-document references", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><radialGradient id="g"><stop offset="0" stop-color="red"/></radialGradient></defs><circle cx="5" cy="5" r="4" fill="url(#g)"/><use xlink:href="#g"/><text x="1" y="9">Hi</text></svg>';
    expect(svgMarkupIssues(svg, "blocks[0].svg")).toEqual([]);
  });

  it("refuses markup that is not one svg element", () => {
    expect(codes("<p>no drawing</p>")).toEqual(["SVG_INVALID"]);
    expect(codes('<svg viewBox="0 0 1 1">')).toEqual(["SVG_INVALID"]);
  });

  it("refuses svg over the byte limit before reading it", () => {
    const big = `<svg>${"<g/>".repeat(BLOCK_LIMITS.svgMaxBytes / 4)}</svg>`;
    const [error] = svgMarkupIssues(big, "blocks[0].svg");
    expect(error.code).toBe("SVG_TOO_LARGE");
    expect(error.fix).toContain(String(BLOCK_LIMITS.svgMaxBytes));
  });

  it("refuses elements that are not drawing, naming each one", () => {
    const issues = svgMarkupIssues(
      '<svg><foreignObject><div>x</div></foreignObject><image href="#a"/></svg>',
      "blocks[0].svg"
    );
    expect(issues.map((issue) => issue.code)).toEqual(["SVG_UNSAFE", "SVG_UNSAFE", "SVG_UNSAFE"]);
    expect(issues[0].fix).toContain("<foreignObject>");
    expect(issues[1].fix).toContain("<div>");
    expect(issues[2].fix).toContain("<image>");
  });

  it("refuses event handlers, outside references, and DOCTYPE", () => {
    expect(codes('<svg onclick="x()"></svg>')).toEqual(["SVG_UNSAFE"]);
    expect(codes('<svg><use href="https://evil.example.com/a.svg#x"/></svg>')).toEqual([
      "SVG_UNSAFE",
    ]);
    expect(codes("<svg><rect fill='url(http://t.example.com/p)'/></svg>")).toEqual(["SVG_UNSAFE"]);
    expect(codes('<!DOCTYPE svg [<!ENTITY x "y">]><svg></svg>')).toEqual(["SVG_INVALID"]);
    expect(codes('<svg><!ENTITY x "y"></svg>')).toEqual(["SVG_UNSAFE"]);
  });
});

describe("svgMarkupIssues names and casing", () => {
  it("refuses attributes outside the allowlist", () => {
    const issues = svgMarkupIssues(
      '<svg viewBox="0 0 1 1" style="fill:red"><rect class="x"/></svg>',
      "blocks[0].svg"
    );
    expect(issues.map((issue) => issue.fix)).toEqual([
      "Remove the style attribute. Use geometry and presentation attributes only; no style or class.",
      "Remove the class attribute. Use geometry and presentation attributes only; no style or class.",
    ]);
  });

  it("names the right casing, as the sanitizer and renderers need it", () => {
    const issues = svgMarkupIssues(
      '<svg viewbox="0 0 1 1"><lineargradient id="g"/></svg>',
      "blocks[0].svg"
    );
    expect(issues.map((issue) => issue.fix)).toEqual([
      "Write <lineargradient> as <linearGradient>. SVG names are case-sensitive.",
      "Write viewbox as viewBox. SVG names are case-sensitive.",
    ]);
  });
});

describe("isSafeSvgAttributeValue", () => {
  it("allows in-document references only", () => {
    expect(isSafeSvgAttributeValue("href", "#tick")).toBe(true);
    expect(isSafeSvgAttributeValue("xlink:href", "other.svg#tick")).toBe(false);
    expect(isSafeSvgAttributeValue("fill", "url(#g)")).toBe(true);
    expect(isSafeSvgAttributeValue("fill", "url( 'data:image/png;base64,AA')")).toBe(false);
    expect(isSafeSvgAttributeValue("fill", "#2b6072")).toBe(true);
    expect(isSafeSvgAttributeValue("fill", 'URL( " #g")')).toBe(true);
    expect(isSafeSvgAttributeValue("fill", "url(#a) url(https://t.example.com/p)")).toBe(false);
  });

  it("checks a long run of spaces quickly", () => {
    const started = performance.now();
    expect(isSafeSvgAttributeValue("fill", `url(${" ".repeat(100_000)}`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

/** A document with `v` first, as the key-order check requires. */
const documentOf = (block: Record<string, unknown>): Record<string, unknown> => {
  const doc: Record<string, unknown> = {};
  doc.v = 1;
  doc.blocks = [block];
  return doc;
};

describe("svg block validation", () => {
  it("needs no host option, unlike html", () => {
    const result = validateBlocks(
      documentOf({alt: "Dot", svg: '<svg viewBox="0 0 2 2"><circle r="1"/></svg>', type: "svg"})
    );
    expect(result.ok).toBe(true);
  });

  it("requires alt", () => {
    const result = validateBlocks(documentOf({svg: '<svg viewBox="0 0 2 2"></svg>', type: "svg"}));
    expect(result.ok ? [] : result.errors.map((error) => error.code)).toEqual(["MISSING_REQUIRED"]);
  });
});
