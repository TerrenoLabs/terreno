import {SVG_ALLOWED_ATTRIBUTES} from "@terreno/blocks";

/**
 * Tidies the harmless extras models add to SVG (an XML prolog, comments, `style`, `class`, drop
 * shadows) so a safe drawing is not refused over them. This is not a sanitizer: scripts, event
 * handlers, outside links, and unknown elements are left in place for the `@terreno/blocks`
 * allow-list, which must still check the result.
 */

const SVG_DOCUMENT_PATTERN = /<svg[\s>][\s\S]*<\/svg>/i;
const COMMENT_PATTERN = /<!--[\s\S]*?-->/g;
const FILTER_PATTERN = /<filter\b[^>]*\/>|<filter\b[^>]*>[\s\S]*?<\/filter\s*>/g;
const METADATA_PATTERN = /<metadata\b[^>]*\/>|<metadata\b[^>]*>[\s\S]*?<\/metadata\s*>/g;
const STYLE_ELEMENT_PATTERN = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi;
const CDATA_PATTERN = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
const CSS_COMMENT_PATTERN = /\/\*[\s\S]*?\*\//g;
/** `@import ...;` statements and `@media {...}` style blocks, with one level of rules inside. */
const CSS_AT_RULE_PATTERN = /@[^{};]*(?:;|\{(?:[^{}]*\{[^{}]*\})*[^{}]*\})/g;
/** One CSS rule; braces must not nest, which plain `.class` or `tag` rules never need. */
const CSS_RULE_PATTERN = /([^{}]+)\{([^{}]*)\}/g;
const TEMPLATE_METADATA_PATTERN = /^<metadata\b[^>]*\bdata-terreno-template\b/;
/** A start tag whose attributes are all quoted; `>` may appear inside a quoted value. */
const START_TAG_PATTERN =
  /<([a-zA-Z][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)(\s*\/?)>/g;
const ATTRIBUTE_PATTERN = /\s+([\w:.-]+)\s*=\s*("[^"<]*"|'[^'<]*')/g;
/** One CSS declaration; an XML entity such as `&quot;` does not end it at its semicolon. */
const DECLARATION_PATTERN = /(?:&#?\w+;|[^;])+/g;

const ALLOWED_BY_LOWERCASE = new Map<string, string>(
  SVG_ALLOWED_ATTRIBUTES.map((name) => [name.toLowerCase(), name])
);
/** The template marker, which rendering fills and removes. */
const TEMPLATE_MARKER = "data-var";
/** CSS transforms use units and functions the `transform` attribute cannot read. */
const CSS_ONLY_SYNTAX = new Set(["transform"]);

interface SvgAttribute {
  name: string;
  /** The value with its original quotes. */
  quoted: string;
}

type CssRules = Map<string, Map<string, string>>;

/** Presentation attributes equivalent to a `style` value; other CSS properties are dropped. */
const styleToAttributes = (quotedStyle: string): SvgAttribute[] => {
  const quote = quotedStyle[0];
  const declarations = quotedStyle.slice(1, -1).match(DECLARATION_PATTERN) ?? [];
  return declarations.flatMap((declaration) => {
    const colon = declaration.indexOf(":");
    const name = ALLOWED_BY_LOWERCASE.get(declaration.slice(0, colon).trim().toLowerCase());
    if (colon === -1 || !name || CSS_ONLY_SYNTAX.has(name)) {
      return [];
    }
    const value = declaration
      .slice(colon + 1)
      .replace(/!important/i, "")
      .trim();
    return [{name, quoted: `${quote}${value}${quote}`}];
  });
};

/** `tag` and `.class` rules from every `<style>` block, last one wins; anything else is dropped. */
const parseStyleRules = (svg: string): CssRules => {
  const rules: CssRules = new Map();
  for (const [, block] of svg.matchAll(STYLE_ELEMENT_PATTERN)) {
    const css = block
      .replace(CDATA_PATTERN, "$1")
      .replace(CSS_COMMENT_PATTERN, "")
      .replace(CSS_AT_RULE_PATTERN, "")
      // Declarations become double-quoted attributes, so their own quotes must be single.
      .replace(/"/g, "'");
    for (const [, selectorList, declarations] of css.matchAll(CSS_RULE_PATTERN)) {
      for (const selector of selectorList.split(",").map((part) => part.trim())) {
        if (!/^\.?[A-Za-z][\w-]*$/.test(selector)) {
          continue;
        }
        const key = selector.startsWith(".") ? selector : selector.toLowerCase();
        const properties = rules.get(key) ?? new Map<string, string>();
        for (const {name, quoted} of styleToAttributes(`"${declarations}"`)) {
          properties.set(name, quoted);
        }
        rules.set(key, properties);
      }
    }
  }
  return rules;
};

const normalizeAttributes = (attributes: string, element: string, cssRules: CssRules): string => {
  const normalized = new Map<string, string>();
  const styled: SvgAttribute[] = [];
  let classNames: string[] = [];
  for (const [, name, quoted] of attributes.matchAll(ATTRIBUTE_PATTERN)) {
    const lowered = name.toLowerCase();
    if (lowered === "style") {
      styled.push(...styleToAttributes(quoted));
      continue;
    }
    if (lowered === "class") {
      classNames = quoted.slice(1, -1).trim().split(/\s+/).filter(Boolean);
      continue;
    }
    const allowedName = ALLOWED_BY_LOWERCASE.get(lowered);
    // Event handlers stay so the allow-list refuses the whole drawing.
    if (allowedName || lowered === TEMPLATE_MARKER || lowered.startsWith("on")) {
      normalized.set(allowedName ?? lowered, quoted);
    }
  }
  // CSS precedence: attribute < element rule < class rule < inline style.
  for (const [name, quoted] of cssRules.get(element.toLowerCase()) ?? []) {
    normalized.set(name, quoted);
  }
  for (const className of classNames) {
    for (const [name, quoted] of cssRules.get(`.${className}`) ?? []) {
      normalized.set(name, quoted);
    }
  }
  for (const {name, quoted} of styled) {
    normalized.set(name, quoted);
  }
  return [...normalized].map(([name, quoted]) => ` ${name}=${quoted}`).join("");
};

/** The first `<svg>...</svg>` document in model output, or undefined. */
export const extractSvg = (text: string | undefined): string | undefined =>
  text ? SVG_DOCUMENT_PATTERN.exec(text)?.[0] : undefined;

/** Model SVG without its harmless extras. The caller must still run the allow-list on it. */
export const normalizeModelSvg = (svg: string): string => {
  const document = extractSvg(svg.replace(COMMENT_PATTERN, "")) ?? svg;
  const cssRules = parseStyleRules(document);
  return document
    .replace(STYLE_ELEMENT_PATTERN, "")
    .replace(FILTER_PATTERN, "")
    .replace(METADATA_PATTERN, (metadata) =>
      TEMPLATE_METADATA_PATTERN.test(metadata) ? metadata : ""
    )
    .replace(START_TAG_PATTERN, (whole, element: string, attributes: string, close: string) =>
      element === "metadata"
        ? whole
        : `<${element}${normalizeAttributes(attributes, element, cssRules)}${close}>`
    );
};
