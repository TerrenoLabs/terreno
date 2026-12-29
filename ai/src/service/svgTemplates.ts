import {isSafeSvgAttributeValue, svgMarkupIssues} from "@terreno/blocks";

/**
 * SVG templates: an SVG with a `<metadata data-terreno-template>` JSON block declaring variables.
 * `text` variables fill `{{name}}` in text nodes, `color` variables fill `fill`/`stroke` on
 * elements marked `data-var="name"`, and `image`/`character` variables fill `href` on a marked
 * `<image>`. Rendering is pure and deterministic, and every rendered template must pass the
 * `@terreno/blocks` SVG allow-list so it also renders as an `svg` block.
 */

export const SVG_TEMPLATE_VARIABLE_KINDS = ["text", "color", "image", "character"] as const;

export type SvgTemplateVariableKind = (typeof SVG_TEMPLATE_VARIABLE_KINDS)[number];

export interface SvgTemplateVariable {
  name: string;
  label: string;
  kind: SvgTemplateVariableKind;
  default?: string;
}

export interface ParseSvgTemplateResult {
  variables: SvgTemplateVariable[];
  issues: string[];
}

export interface RenderSvgTemplateOptions {
  svg: string;
  variables: SvgTemplateVariable[];
  values: Record<string, string | undefined>;
}

/** Thrown when a template cannot be rendered; `issues` lists every problem found. */
export class TemplateError extends Error {
  issues: string[];

  constructor(issues: string[]) {
    super(`Invalid SVG template: ${issues.join("; ")}`);
    this.name = "TemplateError";
    this.issues = issues;
  }
}

const IMAGE_VALUE_ISSUE = "Image values must be PNG, JPEG or WebP data URLs";
const METADATA_PATTERN = /<metadata\b[^>]*\bdata-terreno-template\b[^>]*>([\s\S]*?)<\/metadata>/;
const ANY_METADATA_PATTERN = /<metadata\b[\s\S]*?<\/metadata>/g;
const PLACEHOLDER_PATTERN = /\{\{\s*([A-Za-z_][\w-]*)\s*\}\}/g;
const TEXT_NODE_PATTERN = />([^<]*)</g;
const START_TAG_PATTERN = /<([a-zA-Z][\w:.-]*)(\s[^<>]*?)?(\/?)>/g;
const DATA_VAR_PATTERN = /\sdata-var\s*=\s*("([^"]*)"|'([^']*)')/;
const VARIABLE_NAME_PATTERN = /^[A-Za-z_][\w-]*$/;
const HEX_COLOR_PATTERN = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
/** Stands in for an unfilled image slot so the allow-list can check the rest of the template. */
const PLACEHOLDER_IMAGE = "data:image/png;base64,AA==";
const IMAGE_KINDS = new Set<SvgTemplateVariableKind>(["image", "character"]);

const escapeXml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

const decodeXmlText = (value: string): string =>
  value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isImageDataUrl = (value: string): boolean => isSafeSvgAttributeValue("href", value, "image");

const isHexColor = (value: string): boolean => HEX_COLOR_PATTERN.test(value);

/** Validates one declared variable, returning the normalized variable or an issue. */
const parseVariable = ({
  raw,
  index,
}: {
  raw: unknown;
  index: number;
}): {variable?: SvgTemplateVariable; issue?: string} => {
  if (!isRecord(raw)) {
    return {issue: `Variable ${index} must be an object`};
  }
  const {name, label, kind} = raw;
  if (typeof name !== "string" || !VARIABLE_NAME_PATTERN.test(name)) {
    return {issue: `Variable ${index} needs a name of letters, digits, _ or -`};
  }
  if (typeof label !== "string") {
    return {issue: `Variable ${name} needs a string label`};
  }
  if (
    typeof kind !== "string" ||
    !(SVG_TEMPLATE_VARIABLE_KINDS as readonly string[]).includes(kind)
  ) {
    return {issue: `Variable ${name} has unknown kind ${String(kind)}`};
  }
  const variable: SvgTemplateVariable = {kind: kind as SvgTemplateVariableKind, label, name};
  if (raw.default === undefined) {
    return {variable};
  }
  if (typeof raw.default !== "string") {
    return {issue: `Variable ${name} default must be a string`};
  }
  return {variable: {...variable, default: raw.default}};
};

/** Reads the declared variables out of the template metadata. */
const readDeclaredVariables = (svg: string): ParseSvgTemplateResult => {
  const match = METADATA_PATTERN.exec(svg);
  if (!match) {
    return {issues: [], variables: []};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeXmlText(match[1]));
  } catch {
    return {issues: ["Template metadata is not valid JSON"], variables: []};
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.variables)) {
    return {issues: ["Template metadata must be {variables: [...]}"], variables: []};
  }
  const issues: string[] = [];
  const variables: SvgTemplateVariable[] = [];
  const seen = new Set<string>();
  parsed.variables.forEach((raw, index) => {
    const result = parseVariable({index, raw});
    if (result.issue) {
      issues.push(result.issue);
      return;
    }
    if (!result.variable) {
      return;
    }
    if (seen.has(result.variable.name)) {
      issues.push(`Variable ${result.variable.name} is declared twice`);
      return;
    }
    seen.add(result.variable.name);
    variables.push(result.variable);
  });
  return {issues, variables};
};

/** Escapes every regex metacharacter, backslash included, so a name matches literally. */
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const readDataVar = (attributes: string): string | undefined => {
  const match = DATA_VAR_PATTERN.exec(attributes);
  if (!match) {
    return undefined;
  }
  return match[2] ?? match[3] ?? "";
};

const hasAttribute = (attributes: string, name: string): boolean =>
  new RegExp(`\\s${escapeRegExp(name)}\\s*=`).test(attributes);

/** Sets (or appends) an attribute in a start tag's attribute string. */
const setAttribute = ({
  attributes,
  name,
  value,
}: {
  attributes: string;
  name: string;
  value: string;
}): string => {
  const pattern = new RegExp(`(\\s${escapeRegExp(name)}\\s*=\\s*)("[^"]*"|'[^']*')`, "g");
  const escaped = `"${escapeXml(value)}"`;
  if (hasAttribute(attributes, name)) {
    return attributes.replace(pattern, (_whole, prefix: string) => `${prefix}${escaped}`);
  }
  return `${attributes} ${name}=${escaped}`;
};

/**
 * Fills every `data-var` start tag through `fill` and strips the `data-var` marker, so the output
 * holds only allow-listed attributes. The callback gets the element name, the variable name and
 * the attributes without the marker, and returns the new attributes.
 */
const rewriteDataVarTags = ({
  svg,
  fill,
}: {
  svg: string;
  fill: (tag: {element: string; name: string; attributes: string}) => string;
}): string =>
  svg.replace(START_TAG_PATTERN, (whole, element: string, attributes = "", selfClose: string) => {
    const name = readDataVar(attributes);
    if (name === undefined) {
      return whole;
    }
    const stripped = (attributes as string).replace(DATA_VAR_PATTERN, "");
    return `<${element}${fill({attributes: stripped, element, name})}${selfClose}>`;
  });

/** Replaces `{{name}}` placeholders in text nodes in one pass, so values are never re-expanded. */
const fillTextNodes = ({svg, replace}: {svg: string; replace: (name: string) => string}): string =>
  svg.replace(
    TEXT_NODE_PATTERN,
    (_whole, text: string) =>
      `>${text.replace(PLACEHOLDER_PATTERN, (_placeholder, name: string) => replace(name))}<`
  );

/** Checks placeholders and `data-var` markers against the declared variables. */
const usageIssues = ({
  body,
  variables,
}: {
  body: string;
  variables: SvgTemplateVariable[];
}): string[] => {
  const byName = new Map(variables.map((variable) => [variable.name, variable]));
  const issues = new Set<string>();
  // Each occurrence is checked on its own: a name used in a text node can still be misused in an attribute.
  const textRanges = [...body.matchAll(TEXT_NODE_PATTERN)].map((textMatch) => {
    const start = (textMatch.index ?? 0) + 1;
    return {end: start + textMatch[1].length, start};
  });
  const isInTextNode = (index: number): boolean =>
    textRanges.some((range) => index >= range.start && index < range.end);
  for (const placeholder of body.matchAll(PLACEHOLDER_PATTERN)) {
    const name = placeholder[1];
    const variable = byName.get(name);
    if (!variable) {
      issues.add(`Undeclared variable ${name}`);
    } else if (!isInTextNode(placeholder.index ?? 0)) {
      issues.add(`Placeholder {{${name}}} must be inside a text node`);
    } else if (variable.kind !== "text") {
      issues.add(`Variable ${name} is a ${variable.kind} variable; use data-var, not {{${name}}}`);
    }
  }
  for (const tag of body.matchAll(START_TAG_PATTERN)) {
    const name = readDataVar(tag[2] ?? "");
    if (name === undefined) {
      continue;
    }
    const variable = byName.get(name);
    if (!variable) {
      issues.add(`Undeclared variable ${name}`);
    } else if (variable.kind === "text") {
      issues.add(`Variable ${name} is a text variable; use {{${name}}}, not data-var`);
    } else if (IMAGE_KINDS.has(variable.kind) && tag[1] !== "image") {
      issues.add(`Variable ${name} is an ${variable.kind} variable; put data-var on an <image>`);
    }
  }
  return [...issues];
};

const SVG_START_TAG_PATTERN = /<svg\b(?:[^>"']|"[^"]*"|'[^']*')*>/i;
const FILL_PATTERN = /\s(?:fill|stroke)\s*=\s*["'](#[0-9a-fA-F]+)["']/;

/** A form label from a variable name: `eventTitle` and `event_title` become `Event title`. */
const labelFromName = (name: string): string => {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words ? `${words[0].toUpperCase()}${words.slice(1)}` : name;
};

/**
 * Declares the slots a model used but forgot to declare: `{{name}}` in text becomes a text
 * variable, and `data-var` a color, or an image on `<image>`. Without this a drawn template could
 * be refused, or saved with no fields to fill in. Unreadable metadata is left for
 * `parseSvgTemplate` to report.
 */
export const declareUsedVariables = (svg: string): string => {
  const {issues, variables} = readDeclaredVariables(svg);
  if (issues.length > 0) {
    return svg;
  }
  const body = svg.replace(ANY_METADATA_PATTERN, "");
  const declared = new Set(variables.map((variable) => variable.name));
  const added = new Map<string, SvgTemplateVariable>();
  const add = (variable: SvgTemplateVariable): void => {
    if (!declared.has(variable.name) && !added.has(variable.name)) {
      added.set(variable.name, variable);
    }
  };
  for (const [, text] of body.matchAll(TEXT_NODE_PATTERN)) {
    for (const [, name] of text.matchAll(PLACEHOLDER_PATTERN)) {
      add({kind: "text", label: labelFromName(name), name});
    }
  }
  for (const [, element, attributes = ""] of body.matchAll(START_TAG_PATTERN)) {
    const name = readDataVar(attributes);
    if (name === undefined || !VARIABLE_NAME_PATTERN.test(name)) {
      continue;
    }
    if (element === "image") {
      add({kind: "image", label: labelFromName(name), name});
      continue;
    }
    const color = FILL_PATTERN.exec(attributes)?.[1];
    add({
      kind: "color",
      label: labelFromName(name),
      name,
      ...(color && isHexColor(color) ? {default: color} : {}),
    });
  }
  if (added.size === 0) {
    return svg;
  }
  const json = JSON.stringify({variables: [...variables, ...added.values()]});
  const metadata = `<metadata data-terreno-template>${escapeXml(json)}</metadata>`;
  return body.replace(SVG_START_TAG_PATTERN, (startTag) => `${startTag}${metadata}`);
};

/** Fills data-var slots; shared by parse (with stand-in values) and render (with real values). */
const fillDataVars = ({
  svg,
  variables,
  valueFor,
}: {
  svg: string;
  variables: SvgTemplateVariable[];
  valueFor: (variable: SvgTemplateVariable) => string;
}): string => {
  const byName = new Map(variables.map((variable) => [variable.name, variable]));
  return rewriteDataVarTags({
    fill: ({attributes, name}) => {
      const variable = byName.get(name);
      if (!variable || variable.kind === "text") {
        return attributes;
      }
      const value = valueFor(variable);
      if (IMAGE_KINDS.has(variable.kind)) {
        const withHref = setAttribute({attributes, name: "href", value});
        return hasAttribute(withHref, "xlink:href")
          ? setAttribute({attributes: withHref, name: "xlink:href", value})
          : withHref;
      }
      const hasFill = hasAttribute(attributes, "fill");
      const hasStroke = hasAttribute(attributes, "stroke");
      let filled = attributes;
      if (hasFill || !hasStroke) {
        filled = setAttribute({attributes: filled, name: "fill", value});
      }
      if (hasStroke) {
        filled = setAttribute({attributes: filled, name: "stroke", value});
      }
      return filled;
    },
    svg,
  });
};

const STAND_IN_VALUES: Record<SvgTemplateVariableKind, string> = {
  character: PLACEHOLDER_IMAGE,
  color: "#000000",
  image: PLACEHOLDER_IMAGE,
  text: "",
};

/** Allow-list issues in a template's markup, with each declared slot filled by a stand-in. */
const markupIssuesOf = ({
  body,
  variables,
}: {
  body: string;
  variables: SvgTemplateVariable[];
}): string[] => {
  const checkable = fillDataVars({
    svg: body,
    valueFor: (variable) => STAND_IN_VALUES[variable.kind],
    variables,
  });
  return svgMarkupIssues(checkable, "svg").map((issue) => `${issue.message} ${issue.fix}`);
};

/**
 * Only the `@terreno/blocks` allow-list issues of a template (scripts, handlers, unsafe hrefs),
 * without its variable-declaration issues. Callers use it to tell unsafe markup apart from a
 * template that is merely malformed.
 */
export const templateMarkupIssues = (svg: string): string[] =>
  markupIssuesOf({
    body: svg.replace(ANY_METADATA_PATTERN, ""),
    variables: readDeclaredVariables(svg).variables,
  });

/** Returns the declared variables of an SVG template and every problem found in it. */
export const parseSvgTemplate = (svg: string): ParseSvgTemplateResult => {
  const declared = readDeclaredVariables(svg);
  const body = svg.replace(ANY_METADATA_PATTERN, "");
  const issues = [
    ...declared.issues,
    ...usageIssues({body, variables: declared.variables}),
    ...markupIssuesOf({body, variables: declared.variables}),
  ];
  return {issues, variables: declared.variables};
};

/** Resolves each variable to its provided value or default, collecting value problems. */
const resolveValues = ({
  variables,
  values,
}: {
  variables: SvgTemplateVariable[];
  values: Record<string, string | undefined>;
}): {resolved: Map<string, string>; issues: string[]} => {
  const resolved = new Map<string, string>();
  const issues: string[] = [];
  for (const variable of variables) {
    const value = values[variable.name] ?? variable.default;
    if (value === undefined) {
      issues.push(`Missing value for ${variable.name}`);
      continue;
    }
    if (variable.kind === "color" && !isHexColor(value)) {
      issues.push(`Color values must be hex (#rgb, #rrggbb or #rrggbbaa); got ${variable.name}`);
      continue;
    }
    if (IMAGE_KINDS.has(variable.kind) && !isImageDataUrl(value)) {
      issues.push(IMAGE_VALUE_ISSUE);
      continue;
    }
    resolved.set(variable.name, value);
  }
  return {issues, resolved};
};

/**
 * Fills a template with values and returns the rendered SVG, with metadata and `data-var`
 * markers removed. Throws `TemplateError` when the template or any value is invalid.
 */
export const renderSvgTemplate = ({
  svg,
  variables,
  values,
}: RenderSvgTemplateOptions): {svg: string} => {
  const parsed = parseSvgTemplate(svg);
  if (parsed.issues.length > 0) {
    throw new TemplateError(parsed.issues);
  }
  const {resolved, issues} = resolveValues({values, variables});
  if (issues.length > 0) {
    throw new TemplateError([...new Set(issues)]);
  }
  const body = svg.replace(ANY_METADATA_PATTERN, "");
  const withAttributes = fillDataVars({
    svg: body,
    valueFor: (variable) => resolved.get(variable.name) ?? "",
    variables,
  });
  const rendered = fillTextNodes({
    replace: (name) => escapeXml(resolved.get(name) ?? ""),
    svg: withAttributes,
  });
  const markupIssues = svgMarkupIssues(rendered, "svg");
  if (markupIssues.length > 0) {
    throw new TemplateError(markupIssues.map((issue) => `${issue.message} ${issue.fix}`));
  }
  return {svg: rendered};
};
