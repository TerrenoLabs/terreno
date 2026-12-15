import {describe, expect, it} from "bun:test";
import {parseBlocks, validateBlocks} from "@terreno/blocks";

import {sanitizeBlocksText, sanitizeHtmlFragment, sanitizeSvgMarkup} from "./sanitizeHtml";

describe("sanitizeHtmlFragment", () => {
  it("strips scripts, handlers, frames, forms, and links", () => {
    const cleaned = sanitizeHtmlFragment(
      `<h1 onclick="alert(1)">Invoice</h1><script>alert(1)</script><a href="https://evil.test">pay</a><form action="https://evil.test"><input></form><iframe src="https://evil.test"></iframe><frame src="https://evil.test"></frame><object data="https://evil.test"></object><embed src="https://evil.test"><meta charset="utf-8"><base href="https://evil.test"><link rel="stylesheet" href="https://evil.test/a.css"><img src="https://evil.test/pixel.png" alt="pixel"><img src="javascript:alert(1)" alt="x"><img src="//evil.test/x.png" alt="y"><img src="data:image/png;base64,aaaa" alt="logo" onerror="alert(1)">`
    );

    expect(cleaned).toBe(
      '<h1>Invoice</h1><a>pay</a><img alt="pixel" /><img alt="x" /><img alt="y" /><img alt="logo" src="data:image/png;base64,aaaa" />'
    );
  });
});

const HOSTILE_SVG =
  '<svg viewBox="0 0 10 10" onload="x()"><linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient><circle cx="5" cy="5" r="4" fill="url(#g)" stroke="url(https://t.example.com/p)"/><use href="#g"/><use href="other.svg#a"/><foreignObject><b>hi</b></foreignObject><script>alert(1)</script><image href="data:image/png;base64,AA"/><text x="1">Hi</text></svg>';

describe("sanitizeHtmlFragment with inline svg", () => {
  it("keeps the drawing and drops handlers, outside references, and non-drawing elements", () => {
    expect(sanitizeHtmlFragment(`<div>${HOSTILE_SVG}</div>`)).toBe(
      '<div><svg viewbox="0 0 10 10"><linearGradient id="g"><stop offset="0" stop-color="red"></stop></linearGradient><circle cx="5" cy="5" r="4" fill="url(#g)"></circle><use href="#g"></use><use></use><image href="data:image/png;base64,AA"></image><text x="1">Hi</text></svg></div>'
    );
  });
});

// D5 (ai-artifacts-studio): a PNG data-URL <image> is now part of the drawing allowlist.
describe("sanitizeSvgMarkup", () => {
  it("keeps the drawing with its casing and drops everything else", () => {
    expect(sanitizeSvgMarkup(HOSTILE_SVG)).toBe(
      '<svg viewBox="0 0 10 10"><linearGradient id="g"><stop offset="0" stop-color="red"></stop></linearGradient><circle cx="5" cy="5" r="4" fill="url(#g)"></circle><use href="#g"></use><use></use><image href="data:image/png;base64,AA"></image><text x="1">Hi</text></svg>'
    );
  });
});

describe("sanitizeSvgMarkup with raster data-URL images", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=";

  it("keeps an <image> whose href is a PNG, JPEG or WebP base64 data URL", () => {
    for (const href of [
      png,
      "data:image/jpeg;base64,/9j/4AAQ",
      "data:image/webp;base64,UklGRg==",
    ]) {
      const svg = `<svg viewBox="0 0 10 10"><image href="${href}" width="10" height="10"></image></svg>`;
      expect(sanitizeSvgMarkup(svg)).toBe(svg);
    }
  });

  it("keeps an xlink:href data URL", () => {
    const svg = `<svg viewBox="0 0 10 10"><image xlink:href="${png}" width="10" height="10"></image></svg>`;
    expect(sanitizeSvgMarkup(svg)).toBe(svg);
  });

  it("drops every other <image> href", () => {
    for (const href of [
      "https://example.com/a.png",
      "data:image/svg+xml;base64,PHN2Zz4=",
      "data:text/html,<b>x</b>",
      "javascript:alert(1)",
      "a.png",
    ]) {
      expect(
        sanitizeSvgMarkup(
          `<svg viewBox="0 0 10 10"><image href="${href}" width="10"></image></svg>`
        )
      ).toBe('<svg viewBox="0 0 10 10"><image width="10"></image></svg>');
    }
  });
});

describe("sanitizeBlocksText", () => {
  it("rewrites an svg block nested in a card and leaves a document lint refuses", () => {
    const svg: Record<string, string> = {};
    svg.type = "svg";
    svg.alt = "Dot";
    svg.svg = '<svg viewBox="0 0 2 2"><circle r="1"/></svg>';
    const card: Record<string, unknown> = {};
    card.type = "card";
    card.children = [svg];
    const document: Record<string, unknown> = {};
    document.v = 1;
    document.blocks = [card];

    const sanitized = sanitizeBlocksText(JSON.stringify(document));
    const parsed = parseBlocks(sanitized.text);
    const checked = parsed.ok ? validateBlocks(parsed.value) : undefined;
    const nested =
      checked?.ok === true && checked.doc.blocks[0]?.type === "card"
        ? checked.doc.blocks[0].children[0]
        : undefined;

    expect(sanitized.changed).toBe(true);
    expect(nested).toMatchObject({
      svg: '<svg viewBox="0 0 2 2"><circle r="1"></circle></svg>',
      type: "svg",
    });

    svg.svg = '<svg viewBox="0 0 2 2" style="background:red"><circle r="1"/></svg>';
    expect(sanitizeBlocksText(JSON.stringify(document)).changed).toBe(false);
  });

  it("replaces a document whose html changed and leaves a clean document", () => {
    const block: Record<string, string> = {};
    block.type = "html";
    block.html = "<p>Hi</p><script>alert(1)</script>";
    const document: Record<string, unknown> = {};
    document.v = 1;
    document.blocks = [block];
    const dirty = JSON.stringify(document);
    const sanitized = sanitizeBlocksText(dirty);
    const parsed = parseBlocks(sanitized.text);
    const checked = parsed.ok ? validateBlocks(parsed.value, {allowHtml: true}) : undefined;

    expect(sanitized.changed).toBe(true);
    expect(sanitized.text).not.toContain("<script");
    expect(checked?.ok).toBe(true);

    const clean = sanitizeBlocksText(`v: 1\nblocks:\n  - type: text\n    markdown: Hello\n`);
    expect(clean.changed).toBe(false);
  });

  it("sanitizes html nested in a card", () => {
    const html: Record<string, string> = {};
    html.type = "html";
    html.html = "<p>Hi</p><script>alert(1)</script>";
    const card: Record<string, unknown> = {};
    card.type = "card";
    card.children = [html];
    const document: Record<string, unknown> = {};
    document.v = 1;
    document.blocks = [card];

    const sanitized = sanitizeBlocksText(JSON.stringify(document));
    const parsed = parseBlocks(sanitized.text);
    const checked = parsed.ok ? validateBlocks(parsed.value, {allowHtml: true}) : undefined;
    const nested =
      checked?.ok === true && checked.doc.blocks[0]?.type === "card"
        ? checked.doc.blocks[0].children[0]
        : undefined;

    expect(sanitized.changed).toBe(true);
    expect(nested).toMatchObject({html: "<p>Hi</p>", type: "html"});
  });
});
