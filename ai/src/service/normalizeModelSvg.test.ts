import {describe, expect, it} from "bun:test";
import {svgMarkupIssues} from "@terreno/blocks";

import {normalizeModelSvg, toStandaloneSvg} from "./normalizeModelSvg";
import {parseSvgTemplate, templateMarkupIssues} from "./svgTemplates";

const wrap = (body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9">${body}</svg>`;

describe("normalizeModelSvg", () => {
  it("leaves allowed SVG unchanged", () => {
    const svg = wrap(`<rect width="5" height="5" fill="#fff"/><text x="1">a &gt; b</text>`);
    expect(normalizeModelSvg(svg)).toBe(svg);
  });

  it("removes the prolog, doctype and comments", () => {
    const svg = wrap(`<rect width="5"/>`);
    const raw = `<?xml version="1.0"?>\n<!-- an <svg> file -->\n<!DOCTYPE svg PUBLIC "a" "b">\n${svg}\n`;
    expect(normalizeModelSvg(raw)).toBe(svg);
  });

  it("turns style into presentation attributes, which win over existing ones", () => {
    const raw = wrap(
      `<text fill="red" style="fill: #123456 !important; font-family: &quot;Inter&quot;, serif; mix-blend-mode: multiply">x</text>`
    );
    expect(normalizeModelSvg(raw)).toBe(
      wrap(`<text fill="#123456" font-family="&quot;Inter&quot;, serif">x</text>`)
    );
  });

  it("drops inert attributes, filters and editor metadata", () => {
    const raw = wrap(
      `<metadata><rdf/></metadata><defs><filter id="s"><feGaussianBlur stdDeviation="2"/></filter></defs>` +
        `<rect class="card" aria-label="a > b" filter="url(#s)" width="5"/>`
    );
    expect(normalizeModelSvg(raw)).toBe(wrap(`<defs></defs><rect width="5"/>`));
  });

  it("inlines element and class style rules, then drops the <style> element", () => {
    const raw = wrap(
      `<style>.card{fill:#111;stroke:blue}rect{stroke:red;opacity:.5}</style>` +
        `<rect class="card" width="5"/>`
    );
    expect(normalizeModelSvg(raw)).toBe(
      wrap(`<rect width="5" stroke="blue" opacity=".5" fill="#111"/>`)
    );
  });

  it("applies CSS precedence: attribute, then element rule, then class rule, then inline style", () => {
    const raw = wrap(
      `<style>rect{fill:red}.hero{fill:green}</style>` +
        `<rect fill="black" class="hero" style="fill:blue" width="1"/>`
    );
    expect(normalizeModelSvg(raw)).toBe(wrap(`<rect fill="blue" width="1"/>`));
  });

  it("unwraps CDATA inside <style> and drops unsupported at-rules and properties", () => {
    const raw = wrap(
      `<style><![CDATA[@import url(https://x.test/a.css); /* c */ @media print{.t{fill:red}} .t{fill:#abc;font-family:"Inter";mix-blend-mode:screen}]]></style>` +
        `<text class="t">hi</text>`
    );
    expect(normalizeModelSvg(raw)).toBe(wrap(`<text fill="#abc" font-family="'Inter'">hi</text>`));
  });

  it("keeps template metadata and data-var slots", () => {
    const variables = [
      {default: "#ff0000", kind: "color", label: "Brand", name: "brand"},
      {default: "Hi", kind: "text", label: "Title", name: "title"},
    ];
    const svg = normalizeModelSvg(
      wrap(
        `<metadata data-terreno-template>${JSON.stringify({variables})}</metadata>` +
          `<rect data-var="brand" style="fill:#ff0000"/><text class="t">{{title}}</text>`
      )
    );
    const parsed = parseSvgTemplate(svg);
    expect(parsed.issues).toEqual([]);
    expect(parsed.variables.map(({name}) => name)).toEqual(["brand", "title"]);
  });

  it("keeps a variables block whose marker is missing or whose JSON is in CDATA", () => {
    const json = JSON.stringify({variables: [{kind: "text", label: "A & B", name: "title"}]});
    for (const metadata of [
      `<metadata>${json}</metadata>`,
      `<metadata data-terreno-template><![CDATA[${json}]]></metadata>`,
    ]) {
      const parsed = parseSvgTemplate(normalizeModelSvg(wrap(`${metadata}<text>{{title}}</text>`)));
      expect(parsed).toEqual({
        issues: [],
        variables: [{kind: "text", label: "A & B", name: "title"}],
      });
    }
  });

  it.each([
    `<script>alert(1)</script>`,
    `<rect onload="alert(1)"/>`,
    `<rect ONLOAD='alert(1)' class="a"/>`,
    `<foreignObject><div/></foreignObject>`,
    `<image href="https://x.test/a.png"/>`,
    `<rect style="fill:url(https://x.test/a)"/>`,
    `<use xlink:href="https://x.test/a.svg#b"/>`,
    `<scr<!-- -->ipt>alert(1)</script>`,
    `<scr<filter></filter>ipt>alert(1)</script>`,
    `<style>rect{fill:url(https://evil.test/a)}</style><rect/>`,
    `<scr<style></style>ipt>alert(1)</script>`,
  ])("still fails the allow-list: %s", (body) => {
    expect(svgMarkupIssues(normalizeModelSvg(wrap(body)), "svg").length).toBeGreaterThan(0);
  });
});

describe("toStandaloneSvg", () => {
  it("gives the template marker a value and adds missing namespaces", () => {
    expect(
      toStandaloneSvg(
        `<svg viewBox="0 0 1 1"><metadata data-terreno-template>{}</metadata><use xlink:href="#a"/></svg>`
      )
    ).toBe(
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 1 1">` +
        `<metadata data-terreno-template="">{}</metadata><use xlink:href="#a"/></svg>`
    );
  });

  // Revise hands the stored file back to the model, whose answer goes through these checks again.
  it("keeps a stored template passing the template checks", () => {
    const stored = toStandaloneSvg(
      `<svg viewBox="0 0 1 1"><metadata data-terreno-template>{"variables":[{"name":"title","label":"Title","kind":"text"}]}</metadata><text>{{title}}</text></svg>`
    );
    const redrawn = normalizeModelSvg(stored);
    expect(templateMarkupIssues(redrawn)).toEqual([]);
    const parsed = parseSvgTemplate(redrawn);
    expect(parsed.issues).toEqual([]);
    expect(parsed.variables.map((variable) => variable.name)).toEqual(["title"]);
  });

  it("leaves an SVG that is already standalone unchanged", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><metadata data-terreno-template="">{}</metadata></svg>`;
    expect(toStandaloneSvg(svg)).toBe(svg);
  });
});
