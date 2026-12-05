import {BLOCK_ERROR_CODES, type BlockError} from "./errors";
import {BLOCK_LIMITS} from "./limits";

/**
 * SVG elements an agent may draw with: shapes, text, gradients, and in-document reuse. Anything
 * else (`script`, `foreignObject`, `image`, `a`, `style`, animation) is not drawing and is
 * refused by lint and removed by host sanitizers.
 */
export const SVG_ALLOWED_ELEMENTS = [
  "circle",
  "clipPath",
  "defs",
  "desc",
  "ellipse",
  "g",
  "line",
  "linearGradient",
  "marker",
  "mask",
  "path",
  "pattern",
  "polygon",
  "polyline",
  "radialGradient",
  "rect",
  "stop",
  "svg",
  "symbol",
  "text",
  "title",
  "tspan",
  "use",
] as const;

/**
 * Geometry and presentation attributes, allowed on every element in `SVG_ALLOWED_ELEMENTS`.
 * No event handlers and no `style`. `href` and `xlink:href` may only point inside the document
 * (`#id`), and a `url(...)` value may only be `url(#id)`.
 */
export const SVG_ALLOWED_ATTRIBUTES = [
  "clip-path",
  "clip-rule",
  "clipPathUnits",
  "color",
  "cx",
  "cy",
  "d",
  "display",
  "dominant-baseline",
  "dx",
  "dy",
  "fill",
  "fill-opacity",
  "fill-rule",
  "font-family",
  "font-size",
  "font-style",
  "font-weight",
  "fr",
  "fx",
  "fy",
  "gradientTransform",
  "gradientUnits",
  "height",
  "href",
  "id",
  "lengthAdjust",
  "letter-spacing",
  "marker-end",
  "marker-mid",
  "marker-start",
  "markerHeight",
  "markerUnits",
  "markerWidth",
  "mask",
  "maskContentUnits",
  "maskUnits",
  "offset",
  "opacity",
  "orient",
  "paint-order",
  "pathLength",
  "patternContentUnits",
  "patternTransform",
  "patternUnits",
  "points",
  "preserveAspectRatio",
  "r",
  "refX",
  "refY",
  "rotate",
  "rx",
  "ry",
  "shape-rendering",
  "spreadMethod",
  "stop-color",
  "stop-opacity",
  "stroke",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-opacity",
  "stroke-width",
  "text-anchor",
  "textLength",
  "transform",
  "vector-effect",
  "viewBox",
  "visibility",
  "width",
  "x",
  "x1",
  "x2",
  "xlink:href",
  "xmlns",
  "xmlns:xlink",
  "y",
  "y1",
  "y2",
] as const;

const ALLOWED_ELEMENT_NAMES = new Set<string>(SVG_ALLOWED_ELEMENTS);
const ALLOWED_ATTRIBUTE_NAMES = new Set<string>(SVG_ALLOWED_ATTRIBUTES);

/** The allowlisted spelling of a name written in the wrong case, such as `viewBox` for `viewbox`. */
const correctCasing = (name: string, allowed: readonly string[]): string | undefined =>
  allowed.find((candidate) => candidate.toLowerCase() === name.toLowerCase());

/** True when an attribute value is safe: in-document `href`, and only `url(#id)` references. */
export const isSafeSvgAttributeValue = (name: string, value: string): boolean => {
  const lowered = name.toLowerCase();
  if ((lowered === "href" || lowered === "xlink:href") && !value.trim().startsWith("#")) {
    return false;
  }
  return !hasOutsideUrlReference(value);
};

const isSpace = (char: string): boolean => char.trim() === "" && char !== "";

/**
 * True when a `url(...)` in the value points anywhere but `#id`. A linear scan rather than a
 * regex, so a long run of spaces cannot make the check slow.
 */
const hasOutsideUrlReference = (value: string): boolean => {
  const lowered = value.toLowerCase();
  let start = lowered.indexOf("url(");
  while (start !== -1) {
    let index = start + "url(".length;
    while (index < value.length && isSpace(value[index])) {
      index += 1;
    }
    if (value[index] === "'" || value[index] === '"') {
      index += 1;
    }
    while (index < value.length && isSpace(value[index])) {
      index += 1;
    }
    if (index < value.length && value[index] !== "#") {
      return true;
    }
    start = lowered.indexOf("url(", index);
  }
  return false;
};

const unsafe = (path: string, fix: string): BlockError => ({
  code: "SVG_UNSAFE",
  fix,
  message: BLOCK_ERROR_CODES.SVG_UNSAFE,
  path,
});

/**
 * Problems with an svg block's markup, in the order an author should fix them: size, shape (one
 * `<svg>` root), then anything outside the drawing allowlist.
 */
export const svgMarkupIssues = (svg: string, path: string): BlockError[] => {
  const bytes = new TextEncoder().encode(svg).length;
  if (bytes > BLOCK_LIMITS.svgMaxBytes) {
    return [
      {
        code: "SVG_TOO_LARGE",
        fix: `Keep the svg field at or under ${BLOCK_LIMITS.svgMaxBytes} bytes. Simplify paths or drop detail.`,
        message: BLOCK_ERROR_CODES.SVG_TOO_LARGE,
        path,
      },
    ];
  }
  const trimmed = svg.trim();
  if (!/^<svg[\s>]/i.test(trimmed) || !/<\/svg>$/i.test(trimmed)) {
    return [
      {
        code: "SVG_INVALID",
        fix: "Make the svg field one <svg> element with a viewBox: start with <svg and end with </svg>.",
        message: BLOCK_ERROR_CODES.SVG_INVALID,
        path,
      },
    ];
  }
  const issues: BlockError[] = [];
  if (/<!(DOCTYPE|ENTITY|\[CDATA)/i.test(trimmed)) {
    issues.push(unsafe(path, "Remove DOCTYPE, ENTITY, and CDATA sections from the svg."));
  }
  for (const match of trimmed.matchAll(/<\s*([a-zA-Z][\w:.-]*)/g)) {
    const name = match[1];
    if (ALLOWED_ELEMENT_NAMES.has(name)) {
      continue;
    }
    const spelled = correctCasing(name, SVG_ALLOWED_ELEMENTS);
    issues.push(
      unsafe(
        path,
        spelled
          ? `Write <${name}> as <${spelled}>. SVG names are case-sensitive.`
          : `Remove the <${name}> element. Use only ${SVG_ALLOWED_ELEMENTS.join(", ")}.`
      )
    );
  }
  for (const match of trimmed.matchAll(/\s([a-zA-Z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
    const name = match[1];
    const value = match[3] ?? match[4] ?? "";
    if (/^on/i.test(name)) {
      issues.push(unsafe(path, `Remove the ${name} event handler. An svg block runs no script.`));
    } else if (!ALLOWED_ATTRIBUTE_NAMES.has(name)) {
      const spelled = correctCasing(name, SVG_ALLOWED_ATTRIBUTES);
      issues.push(
        unsafe(
          path,
          spelled
            ? `Write ${name} as ${spelled}. SVG names are case-sensitive.`
            : `Remove the ${name} attribute. Use geometry and presentation attributes only; no style or class.`
        )
      );
    } else if (!isSafeSvgAttributeValue(name, value)) {
      issues.push(
        unsafe(
          path,
          `Point ${name} inside the svg (#id). An svg block loads nothing from outside itself.`
        )
      );
    }
  }
  return issues;
};
