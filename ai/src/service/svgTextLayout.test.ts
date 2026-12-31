import {describe, expect, it} from "bun:test";
import {svgMarkupIssues} from "@terreno/blocks";

import {fillTemplateText} from "./svgTextLayout";

const LONG = "Riverside Elementary annual community picnic and playground fundraiser";

const wrap = (body: string, attributes = `viewBox="0 0 400 300"`): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>${body}</svg>`;

const fill = (svg: string, values: Record<string, string>): string =>
  fillTemplateText({svg, valueFor: (name) => values[name] ?? ""});

interface Line {
  size: number;
  text: string;
  x: number;
  y: number;
}

/** The positioned lines of the wrapped output, in order. */
const linesOf = (svg: string): Line[] =>
  [
    ...svg.matchAll(
      /<tspan([^>]*\sy="[^"]*"[^>]*)>((?:[^<]|<tspan(?![^>]*\sy=)[^>]*>[^<]*<\/tspan>)*)/g
    ),
  ].map(([, attributes, content]) => {
    const read = (name: string): number =>
      Number(new RegExp(`\\s${name}="([^"]*)"`).exec(attributes)?.[1]);
    return {
      size: read("font-size"),
      text: content.replace(/<[^>]*>/g, ""),
      x: read("x"),
      y: read("y"),
    };
  });

describe("fillTemplateText", () => {
  it("leaves text that fits exactly as written", () => {
    const svg = wrap(`<text x="20" y="40" dy="2">{{t}} </text>`);
    expect(fill(svg, {t: "Hi & bye"})).toBe(svg.replace("{{t}}", "Hi &amp; bye"));
  });

  it("wraps a long value into allowed tspan lines and keeps every word", () => {
    const out = fill(wrap(`<text x="20" y="40" font-size="24">{{t}}</text>`), {t: LONG});
    const lines = linesOf(out);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.map(({text}) => text).join(" ")).toBe(LONG);
    expect(lines.every(({x}) => x === 20)).toBe(true);
    expect(lines[0].y).toBe(40);
    expect(lines[1].y - lines[0].y).toBeCloseTo(28.8);
    expect(svgMarkupIssues(out, "svg")).toEqual([]);
  });

  it("keeps the anchor of centered text given as a percentage", () => {
    const out = fill(wrap(`<text x="50%" y="40" text-anchor="middle">{{t}}</text>`), {t: LONG});
    expect(linesOf(out).length).toBeGreaterThan(1);
    expect(linesOf(out).every(({x}) => x === 200)).toBe(true);
  });

  it("wraps end-anchored text", () => {
    const out = fill(wrap(`<text x="380" y="40" text-anchor="end">{{t}}</text>`), {t: LONG});
    expect(linesOf(out).length).toBeGreaterThan(1);
  });

  it("escapes each line and never re-expands a value", () => {
    const out = fill(wrap(`<text x="20" y="40" font-size="30">{{a}}</text>`), {
      a: "Tom & Ann <proudly> present {{b}} tonight",
      b: "LEAK",
    });
    const text = linesOf(out).map((line) => line.text);
    expect(text.join(" ")).toBe("Tom &amp; Ann &lt;proudly&gt; present {{b}} tonight");
  });

  it("starts a new line at a line break in the value, keeping blank lines", () => {
    const out = fill(wrap(`<text x="20" y="40">{{t}}</text>`), {t: "One\r\n\nTwo\n"});
    expect(linesOf(out).map(({text}) => text)).toEqual(["One", "", "Two"]);
  });

  it("stays inside the shape behind it, through group transforms", () => {
    const button =
      `<g transform="translate(20 100) scale(2)"><rect width="80" height="30"/>` +
      `<text x="40" y="18" font-size="10" text-anchor="middle">{{t}}</text></g>`;
    const lines = linesOf(fill(wrap(button), {t: "Reserve your table"}));
    expect(lines.map(({text}) => text)).toEqual(["Reserve your", "table"]);
    // Centered in the button before, and after.
    expect((lines[0].y + lines[1].y) / 2).toBeCloseTo(18);
  });

  it("stops at an image beside it", () => {
    const text = `<text x="20" y="50">{{t}}</text>`;
    const image = `<image x="200" y="20" width="150" height="150"/>`;
    const value = {t: "Bake sale at the old library"};
    expect(linesOf(fill(wrap(text), value))).toEqual([]);
    expect(linesOf(fill(wrap(text + image), value)).length).toBeGreaterThan(1);
  });

  it("shrinks instead of running into the text below, to half size at most", () => {
    const body = `<text x="20" y="40" font-size="30">{{t}}</text><text x="20" y="100">Below</text>`;
    const lines = linesOf(fill(wrap(body), {t: LONG}));
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0].size).toBeLessThan(30);
    expect(lines[lines.length - 1].y).toBeLessThan(88);
    const huge = linesOf(fill(wrap(body), {t: `${LONG} `.repeat(20)}));
    expect(huge[0].size).toBe(15);
  });

  it("moves up when the text sits at the bottom of the artwork", () => {
    const out = fill(wrap(`<text x="20" y="290" font-size="20">{{t}}</text>`), {t: LONG});
    const lines = linesOf(out);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[lines.length - 1].y).toBeLessThanOrEqual(300);
  });

  it("wraps lines placed with tspans and keeps inline styles", () => {
    const body =
      `<text font-size="20"><tspan x="20" y="40">{{a}}</tspan>` +
      `<tspan x="20" dy="80" fill="#ff0000">By <tspan>x</tspan></tspan></text>`;
    // Nested tspans are left on one line rather than guessed at.
    expect(linesOf(fill(wrap(body), {a: LONG}))[0].text).toBe(LONG);

    const placed = `<text><tspan x="20" y="40">{{a}}</tspan><tspan x="20" dy="80">{{b}}</tspan></text>`;
    const lines = linesOf(fill(wrap(placed), {a: LONG, b: "Second"}));
    expect(lines.at(-1)).toMatchObject({text: "Second", y: 120});
    expect(lines.length).toBeGreaterThan(2);

    const inline = `<text x="20" y="40">Hosted by <tspan font-weight="bold">{{h}}</tspan>!</text>`;
    const out = fill(wrap(inline), {h: LONG});
    expect(out).toContain(`Hosted by <tspan font-weight="bold">Riverside`);
    expect(
      linesOf(out)
        .map(({text}) => text)
        .join(" ")
    ).toBe(`Hosted by ${LONG}!`);
  });

  it("breaks text without spaces", () => {
    const t = "日本語のとても長いテキストは単語の間に空白がありません折り返し";
    const cjk = linesOf(fill(wrap(`<text x="20" y="40" font-size="20">{{t}}</text>`), {t}));
    expect(cjk.length).toBeGreaterThan(1);
    expect(cjk.map(({text}) => text).join("")).toBe(t);
    const word = linesOf(fill(wrap(`<text x="20" y="40">{{t}}</text>`), {t: "x".repeat(200)}));
    expect(word.map(({text}) => text).join("")).toBe("x".repeat(200));
  });

  it("fills without wrapping when the room can't be known", () => {
    const text = `<text x="20" y="40">{{t}}</text>`;
    for (const svg of [
      wrap(text, ""),
      wrap(`<g transform="rotate(20)">${text}</g>`),
      wrap(`<defs>${text}</defs>`),
      wrap(`<text x="20 30" y="40">{{t}}</text>`),
      wrap(`<text x="20" y="40" textLength="90">{{t}}</text>`),
      wrap(`<text x="20" y="40" rotate="15">{{t}}</text>`),
      wrap(`<text x="20" y="40"><tspan rotate="15">{{t}}</tspan></text>`),
    ]) {
      expect(fill(svg, {t: LONG})).toBe(svg.replace("{{t}}", LONG));
    }
  });

  it("gives the same output for the same input", () => {
    const svg = wrap(`<text x="20" y="40" font-size="24">{{t}}</text>`);
    expect(fill(svg, {t: LONG})).toBe(fill(svg, {t: LONG}));
  });
});
