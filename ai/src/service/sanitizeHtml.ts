import {
  type Block,
  type BlocksDocument,
  isSafeSvgAttributeValue,
  parseBlocks,
  SVG_ALLOWED_ATTRIBUTES,
  SVG_ALLOWED_ELEMENTS,
  validateBlocks,
} from "@terreno/blocks";
import sanitizeHtml from "sanitize-html";

const DROPPED_TAGS = new Set([
  "base",
  "button",
  "embed",
  "form",
  "frame",
  "iframe",
  "input",
  "link",
  "meta",
  "object",
  "script",
  "select",
  "textarea",
]);

/** Removed with their contents, so a dropped script or foreignObject leaves no stray text. */
const NON_TEXT_TAGS = ["foreignObject", "foreignobject", "noscript", "script", "style", "textarea"];

const allowedTags = [
  ...sanitizeHtml.defaults.allowedTags.filter((tag) => !DROPPED_TAGS.has(tag)),
  "img",
];

const allowedAttributes: Record<string, string[]> = {};
for (const [tag, attributes] of Object.entries(sanitizeHtml.defaults.allowedAttributes)) {
  allowedAttributes[tag] = attributes.filter(
    (attribute) => attribute !== "href" && !attribute.startsWith("on")
  );
}
allowedAttributes.a = (allowedAttributes.a ?? []).filter((attribute) => attribute !== "href");
allowedAttributes.img = ["alt", "height", "src", "width"];

/** Drops attribute values that point outside the drawing: `href` not `#id`, `url()` not `url(#id)`. */
const safeSvgAttributes = (
  tagName: string,
  attribs: Record<string, string>
): Record<string, string> => {
  const next: Record<string, string> = {};
  for (const [name, value] of Object.entries(attribs)) {
    if (isSafeSvgAttributeValue(name, value, tagName)) {
      next[name] = value;
    }
  }
  return next;
};

const svgTransforms = (names: readonly string[]): Record<string, SvgTransform> =>
  Object.fromEntries(
    names.map((name) => [
      name,
      (tagName: string, attribs: Record<string, string>) => ({
        attribs: safeSvgAttributes(tagName, attribs),
        tagName,
      }),
    ])
  );

type SvgTransform = (
  tagName: string,
  attribs: Record<string, string>
) => {attribs: Record<string, string>; tagName: string};

/*
 * Inline SVG inside an html block. The HTML parser may report a name lowercased or as written, so
 * both forms are allowed; the browser's HTML parser restores SVG casing when the preview loads.
 */
const bothCasings = (names: readonly string[]): string[] => [
  ...new Set(names.flatMap((name) => [name, name.toLowerCase()])),
];
const htmlSvgElements = bothCasings(SVG_ALLOWED_ELEMENTS);
const htmlSvgAttributes = bothCasings(SVG_ALLOWED_ATTRIBUTES);
for (const name of htmlSvgElements) {
  allowedAttributes[name] = htmlSvgAttributes;
}

/**
 * Display-only HTML. Scripts, frames, forms, event handlers, and links are removed.
 * The only URL that remains is an image `data:` URL.
 * @internal Test seam. Callers store the document from `sanitizeBlocksText`.
 */
export const sanitizeHtmlFragment = (html: string): string =>
  sanitizeHtml(html, {
    allowedAttributes,
    allowedSchemes: ["data"],
    allowedSchemesByTag: {image: ["data"], img: ["data"]},
    allowedTags: [...allowedTags, ...htmlSvgElements],
    allowProtocolRelative: false,
    disallowedTagsMode: "discard",
    nonTextTags: NON_TEXT_TAGS,
    transformTags: {
      ...svgTransforms(htmlSvgElements),
      img: (_tagName, attribs) => {
        const src = attribs.src ?? "";
        const next: Record<string, string> = {};
        if (attribs.alt !== undefined) {
          next.alt = attribs.alt;
        }
        if (/^data:image\//i.test(src)) {
          next.src = src;
        }
        return {attribs: next, tagName: "img"};
      },
    },
  });

/**
 * An svg block's markup, kept to the drawing allowlist with its casing intact: the client renders
 * it as XML (an `<img>` data URL on web, `SvgXml` on native), where `viewBox` is case-sensitive.
 * @internal Test seam. Callers store the document from `sanitizeBlocksText`.
 */
export const sanitizeSvgMarkup = (svg: string): string =>
  sanitizeHtml(svg, {
    allowedAttributes: Object.fromEntries(
      SVG_ALLOWED_ELEMENTS.map((name) => [name, [...SVG_ALLOWED_ATTRIBUTES]])
    ),
    allowedSchemes: [],
    // Raster data URLs only; isSafeSvgAttributeValue refuses every other <image> href.
    allowedSchemesByTag: {image: ["data"]},
    allowedTags: [...SVG_ALLOWED_ELEMENTS],
    allowProtocolRelative: false,
    disallowedTagsMode: "discard",
    nonTextTags: NON_TEXT_TAGS,
    parser: {lowerCaseAttributeNames: false, lowerCaseTags: false},
    transformTags: svgTransforms(SVG_ALLOWED_ELEMENTS),
  });

const sanitizeBlock = (block: Block): {block: Block; changed: boolean} => {
  if (block.type === "svg") {
    const svg = sanitizeSvgMarkup(block.svg);
    return {block: svg === block.svg ? block : {...block, svg}, changed: svg !== block.svg};
  }
  if (block.type === "html") {
    const html = sanitizeHtmlFragment(block.html);
    return {block: html === block.html ? block : {...block, html}, changed: html !== block.html};
  }
  if (block.type === "columns" || block.type === "card") {
    let changed = false;
    const children = block.children.map((child) => {
      const next = sanitizeBlock(child);
      changed = changed || next.changed;
      return next.block;
    });
    return {block: changed ? {...block, children} : block, changed};
  }
  return {block, changed: false};
};

/** Rewrites `html` and `svg` fields in a block document. A non-document is returned unchanged. */
export const sanitizeBlocksText = (text: string): {changed: boolean; text: string} => {
  const parsed = parseBlocks(text);
  if (!parsed.ok) {
    return {changed: false, text};
  }
  const validated = validateBlocks(parsed.value, {allowHtml: true});
  if (!validated.ok) {
    return {changed: false, text};
  }
  let changed = false;
  const blocks = validated.doc.blocks.map((block) => {
    const next = sanitizeBlock(block);
    changed = changed || next.changed;
    return next.block;
  });
  if (!changed) {
    return {changed: false, text};
  }
  const doc: BlocksDocument = {blocks, v: 1};
  if (validated.doc.datasets !== undefined) {
    doc.datasets = validated.doc.datasets;
  }
  const ordered: Record<string, unknown> = {};
  ordered.v = doc.v;
  if (doc.datasets !== undefined) {
    ordered.datasets = doc.datasets;
  }
  ordered.blocks = doc.blocks;
  return {changed: true, text: JSON.stringify(ordered)};
};
