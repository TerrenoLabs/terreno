import {describe, expect, it} from "bun:test";
import {svgMarkupIssues} from "@terreno/blocks";

import {
  declareUsedVariables,
  parseSvgTemplate,
  renderSvgTemplate,
  TemplateError,
} from "./svgTemplates";

interface TemplateVariable {
  name: string;
  label: string;
  kind: "text" | "color" | "image" | "character";
  default?: string;
}

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const buildTemplate = ({body, variables}: {body: string; variables: TemplateVariable[]}): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200">` +
  `<metadata data-terreno-template>${JSON.stringify({variables})}</metadata>` +
  `${body}</svg>`;

const textTemplate = (defaultValue?: string): string =>
  buildTemplate({
    body: `<text x="10" y="20">{{title}}</text>`,
    variables: [
      {
        kind: "text",
        label: "Title",
        name: "title",
        ...(defaultValue ? {default: defaultValue} : {}),
      },
    ],
  });

const colorTemplate = (): string =>
  buildTemplate({
    body: `<rect width="50" height="50" data-var="bg" fill="#000000"/>`,
    variables: [{kind: "color", label: "Background", name: "bg"}],
  });

const imageTemplate = (kind: "image" | "character" = "image"): string =>
  buildTemplate({
    body: `<image data-var="pic" x="0" y="0" width="10" height="10" href=""/>`,
    variables: [{kind, label: "Picture", name: "pic"}],
  });

const render = (svg: string, values: Record<string, string>): {svg: string} => {
  const {variables} = parseSvgTemplate(svg);
  return renderSvgTemplate({svg, values, variables});
};

const renderError = (svg: string, values: Record<string, string>): TemplateError => {
  try {
    render(svg, values);
  } catch (error) {
    expect(error).toBeInstanceOf(TemplateError);
    return error as TemplateError;
  }
  throw new Error("expected renderSvgTemplate to throw TemplateError");
};

describe("parseSvgTemplate", () => {
  it("returns the declared variables with no issues", () => {
    const result = parseSvgTemplate(textTemplate("Hello"));
    expect(result.issues).toEqual([]);
    expect(result.variables).toEqual([
      {default: "Hello", kind: "text", label: "Title", name: "title"},
    ]);
  });

  it("reports a placeholder in an attribute even when the same name is also in a text node", () => {
    const svg = buildTemplate({
      body: `<text x="{{t}}" y="1">{{t}}</text>`,
      variables: [{kind: "text", label: "T", name: "t"}],
    });
    expect(parseSvgTemplate(svg).issues).toContain("Placeholder {{t}} must be inside a text node");
  });

  it("reports an undeclared {{foo}} variable", () => {
    const svg = buildTemplate({
      body: `<text x="1" y="1">{{foo}}</text>`,
      variables: [{kind: "text", label: "Title", name: "title"}],
    });
    expect(parseSvgTemplate(svg).issues).toContain("Undeclared variable foo");
  });

  it("reports issues for <script>", () => {
    const svg = buildTemplate({
      body: `<script>alert(1)</script><text x="1" y="1">{{title}}</text>`,
      variables: [{kind: "text", label: "Title", name: "title"}],
    });
    expect(parseSvgTemplate(svg).issues.length).toBeGreaterThan(0);
  });

  it("reports issues for onload= handlers", () => {
    const svg = buildTemplate({
      body: `<rect width="5" height="5" onload="alert(1)"/><text x="1" y="1">{{title}}</text>`,
      variables: [{kind: "text", label: "Title", name: "title"}],
    });
    expect(parseSvgTemplate(svg).issues.length).toBeGreaterThan(0);
  });

  it("reports an issue for malformed metadata JSON", () => {
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">` +
      `<metadata data-terreno-template>{not json</metadata></svg>`;
    expect(parseSvgTemplate(svg).issues.length).toBeGreaterThan(0);
  });

  it("returns no variables and no issues for a plain SVG without metadata", () => {
    const result = parseSvgTemplate(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5"/></svg>`
    );
    expect(result.variables).toEqual([]);
    expect(result.issues).toEqual([]);
  });

  it("reports an issue for an unknown variable kind", () => {
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">` +
      `<metadata data-terreno-template>${JSON.stringify({
        variables: [{kind: "video", label: "V", name: "v"}],
      })}</metadata></svg>`;
    expect(parseSvgTemplate(svg).issues.length).toBeGreaterThan(0);
  });
});

describe("renderSvgTemplate text variables", () => {
  it("escapes XML in text values", () => {
    const {svg} = render(textTemplate(), {title: "Bake & Sale <2026>"});
    expect(svg).toContain("Bake &amp; Sale &lt;2026&gt;");
    expect(svg).not.toContain("{{title}}");
  });

  it("uses the default when the value is missing", () => {
    const {svg} = render(textTemplate("Fallback"), {});
    expect(svg).toContain(">Fallback<");
  });

  it("prefers a provided value over the default", () => {
    const {svg} = render(textTemplate("Fallback"), {title: "Given"});
    expect(svg).toContain(">Given<");
    expect(svg).not.toContain("Fallback");
  });

  it("throws TemplateError when the value is missing and there is no default", () => {
    const error = renderError(textTemplate(), {});
    expect(error.issues).toEqual(["Missing value for title"]);
  });

  it("fills every occurrence of a variable", () => {
    const svg = buildTemplate({
      body: `<text x="1" y="1">{{t}}</text><text x="1" y="9">{{t}}!</text>`,
      variables: [{kind: "text", label: "T", name: "t"}],
    });
    const out = render(svg, {t: "Hi"}).svg;
    expect(out).toContain(">Hi<");
    expect(out).toContain(">Hi!<");
  });

  it("output passes the blocks allow-list", () => {
    const {svg} = render(textTemplate(), {title: "Bake & Sale <2026>"});
    expect(svgMarkupIssues(svg, "x")).toEqual([]);
  });
});

describe("renderSvgTemplate color variables", () => {
  it("fills fill with a hex color", () => {
    const {svg} = render(colorTemplate(), {bg: "#ff0000"});
    expect(svg).toContain(`fill="#ff0000"`);
    expect(svg).not.toContain(`fill="#000000"`);
  });

  it("output passes the blocks allow-list", () => {
    const {svg} = render(colorTemplate(), {bg: "#ff0000"});
    expect(svgMarkupIssues(svg, "x")).toEqual([]);
  });

  it("rejects a named color", () => {
    expect(() => render(colorTemplate(), {bg: "red"})).toThrow(TemplateError);
  });

  it("rejects an injection attempt in a color value", () => {
    expect(() => render(colorTemplate(), {bg: `#fff" onload="x`})).toThrow(TemplateError);
  });

  it("fills stroke on a data-var element", () => {
    const svg = buildTemplate({
      body: `<circle cx="5" cy="5" r="4" data-var="ring" stroke="#000000"/>`,
      variables: [{kind: "color", label: "Ring", name: "ring"}],
    });
    expect(render(svg, {ring: "#00ff00"}).svg).toContain(`stroke="#00ff00"`);
  });
});

describe("renderSvgTemplate image and character variables", () => {
  it("fills href with a PNG data URL and passes the allow-list", () => {
    const {svg} = render(imageTemplate(), {pic: PNG});
    expect(svg).toContain(PNG);
    expect(svgMarkupIssues(svg, "x")).toEqual([]);
  });

  it("fills a character variable the same way", () => {
    const {svg} = render(imageTemplate("character"), {pic: PNG});
    expect(svg).toContain(PNG);
    expect(svgMarkupIssues(svg, "x")).toEqual([]);
  });

  it("rejects an https href", () => {
    const error = renderError(imageTemplate(), {pic: "https://x/y.png"});
    expect(error.issues).toEqual(["Image values must be PNG, JPEG or WebP data URLs"]);
  });

  it("rejects a data:text/html href", () => {
    const error = renderError(imageTemplate(), {pic: "data:text/html,<b>x</b>"});
    expect(error.issues).toEqual(["Image values must be PNG, JPEG or WebP data URLs"]);
  });

  it("rejects an SVG data URL", () => {
    const error = renderError(imageTemplate(), {pic: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="});
    expect(error.issues).toEqual(["Image values must be PNG, JPEG or WebP data URLs"]);
  });

  it("throws for a missing image value with no default", () => {
    expect(renderError(imageTemplate(), {}).issues).toEqual(["Missing value for pic"]);
  });
});

describe("renderSvgTemplate determinism and safety", () => {
  it("renders identical strings for identical input", () => {
    const svg = buildTemplate({
      body:
        `<rect width="5" height="5" data-var="bg" fill="#000000"/>` +
        `<text x="1" y="1">{{title}}</text>`,
      variables: [
        {kind: "text", label: "Title", name: "title"},
        {kind: "color", label: "BG", name: "bg"},
      ],
    });
    const values = {bg: "#123456", title: "Bake & Sale <2026>"};
    expect(render(svg, values).svg).toBe(render(svg, values).svg);
  });

  it("throws TemplateError for a template that fails parsing", () => {
    const svg = buildTemplate({
      body: `<script>alert(1)</script><text x="1" y="1">{{title}}</text>`,
      variables: [{kind: "text", label: "Title", name: "title"}],
    });
    const error = renderError(svg, {title: "x"});
    expect(error.issues.length).toBeGreaterThan(0);
  });

  it("does not re-expand placeholders inside values", () => {
    const svg = buildTemplate({
      body: `<text x="1" y="1">{{a}}</text><text x="1" y="9">{{b}}</text>`,
      variables: [
        {kind: "text", label: "A", name: "a"},
        {kind: "text", label: "B", name: "b"},
      ],
    });
    const out = render(svg, {a: "{{b}}", b: "real"}).svg;
    expect(out).toContain(">{{b}}<");
    expect(out).toContain(">real<");
  });
});

describe("declareUsedVariables", () => {
  const wrap = (body: string): string =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9">${body}</svg>`;

  it("declares text, color and image slots that have no metadata", () => {
    const svg = declareUsedVariables(
      wrap(
        `<rect fill="#1d4ed8" data-var="brandColor"/><image data-var="logo"/>` +
          `<text>{{event_title}} on {{ date }}</text>`
      )
    );
    expect(parseSvgTemplate(svg)).toEqual({
      issues: [],
      variables: [
        {kind: "text", label: "Event title", name: "event_title"},
        {kind: "text", label: "Date", name: "date"},
        {default: "#1d4ed8", kind: "color", label: "Brand color", name: "brandColor"},
        {kind: "image", label: "Logo", name: "logo"},
      ],
    });
  });

  it("keeps declared variables and adds only the missing ones", () => {
    const svg = declareUsedVariables(
      buildTemplate({
        body: `<text>{{title}} {{price}}</text>`,
        variables: [{default: "A & B", kind: "text", label: "Heading", name: "title"}],
      })
    );
    expect(parseSvgTemplate(svg)).toEqual({
      issues: [],
      variables: [
        {default: "A & B", kind: "text", label: "Heading", name: "title"},
        {kind: "text", label: "Price", name: "price"},
      ],
    });
  });

  it("leaves a complete template and one with unreadable metadata unchanged", () => {
    const broken = wrap(`<metadata data-terreno-template>{oops</metadata><text>{{a}}</text>`);
    expect(declareUsedVariables(textTemplate("Hi"))).toBe(textTemplate("Hi"));
    expect(declareUsedVariables(broken)).toBe(broken);
  });
});
