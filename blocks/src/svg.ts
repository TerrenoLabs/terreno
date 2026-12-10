import {BLOCK_ERROR_CODES, type BlockError} from "./errors";
import {BLOCK_LIMITS} from "./limits";

/**
 * SVG elements an agent may draw with: shapes, text, gradients, in-document reuse, and `image`
 * holding embedded raster data. Anything else (`script`, `foreignObject`, `a`, `style`,
 * animation) is not drawing and is refused by lint and removed by host sanitizers.
 */
export const SVG_ALLOWED_ELEMENTS = [
  "circle",
  "clipPath",
  "defs",
  "desc",
  "ellipse",
  "g",
  "image",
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

/**
 * A base64 PNG, JPEG, or WebP data URL. Raster only: an SVG data URL would nest a second document
 * the allowlist never checked, and any other URL would make the drawing fetch from the network.
 */
const RASTER_DATA_URL = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** True when the value is a base64 PNG, JPEG, or WebP data URL an `<image>` may embed. */
const isRasterDataUrl = (value: string): boolean => RASTER_DATA_URL.test(value.trim());

/**
 * True when an attribute value is safe: `href` points inside the document (`#id`), except on
 * `<image>`, where it must be a raster data URL; and `url(...)` is only `url(#id)`. Pass the
 * owning `element` name so `<image>` gets its rule.
 */
export const isSafeSvgAttributeValue = (name: string, value: string, element?: string): boolean => {
  const lowered = name.toLowerCase();
  if (lowered === "href" || lowered === "xlink:href") {
    const trimmed = value.trim();
    if (element === "image") {
      return isRasterDataUrl(trimmed);
    }
    if (!trimmed.startsWith("#")) {
      return false;
    }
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

/** The name of the last element opened before `index`, which owns an attribute found there. */
const enclosingElement = (
  starts: Array<{index: number; name: string}>,
  index: number
): string | undefined => {
  let owner: string | undefined;
  for (const start of starts) {
    if (start.index > index) {
      break;
    }
    owner = start.name;
  }
  return owner;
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
  const elementStarts: Array<{index: number; name: string}> = [];
  for (const match of trimmed.matchAll(/<\s*([a-zA-Z][\w:.-]*)/g)) {
    const name = match[1];
    elementStarts.push({index: match.index ?? 0, name});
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
    const element = enclosingElement(elementStarts, match.index ?? 0);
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
    } else if (!isSafeSvgAttributeValue(name, value, element)) {
      issues.push(
        unsafe(
          path,
          element === "image" && /href$/i.test(name)
            ? `Set ${name} on <image> to a base64 PNG, JPEG, or WebP data URL (data:image/png;base64,...). An svg block loads nothing from outside itself and nests no other svg.`
            : `Point ${name} inside the svg (#id). An svg block loads nothing from outside itself.`
        )
      );
    }
  }
  return issues;
};
