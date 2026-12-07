import type {BootstrapArgs} from "./generate.js";
import {resolveMarkers, selectVariant} from "./minimal.js";
import templateJson from "./template.generated.json" with {type: "json"};

export interface TemplateFile {
  path: string;
  content: string;
}

const TEMPLATE_FILES: Record<string, string> = templateJson.files;

// Literal tokens the template is written with; the generator swaps each for the caller's value.
// Display name first: it contains neither of the other two.
const DISPLAY_TOKEN = "Terreno Template App";
const DB_TOKEN = "terreno_template_app";
const NAME_TOKEN = "terreno-template-app";

const isEscaped = (text: string, index: number): boolean => {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) {
    slashes++;
  }
  return slashes % 2 === 1;
};

// Whether the end of `before` sits inside an open template literal on the same line.
const insideTemplateLiteral = (before: string): boolean => {
  const line = before.slice(before.lastIndexOf("\n") + 1);
  let open = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "`" && !isEscaped(line, i)) {
      open = !open;
    }
  }
  return open;
};

// A display name lands inside a quoted source literal, so it is escaped the way JSON escapes it.
// Inside a template literal a backtick and `${` would also end or open it, so they are escaped too.
const escapeLiteral = ({inTemplate, value}: {inTemplate: boolean; value: string}): string => {
  const json = JSON.stringify(value).slice(1, -1);
  if (!inTemplate) {
    return json;
  }
  return json.split("`").join("\\`").split("${").join("\\${");
};

const replaceDisplayName = ({text, value}: {text: string; value: string}): string => {
  const parts = text.split(DISPLAY_TOKEN);
  let out = parts[0];
  for (let i = 1; i < parts.length; i++) {
    out += escapeLiteral({inTemplate: insideTemplateLiteral(out), value}) + parts[i];
  }
  return out;
};

// Prose files show the display name as written; only source and config files hold it in a literal.
const isProse = (path: string): boolean => path.endsWith(".md") || path.endsWith(".cursorrules");

const applyTokens = ({
  args,
  path,
  text,
}: {
  args: BootstrapArgs;
  path: string;
  text: string;
}): string =>
  (isProse(path)
    ? text.split(DISPLAY_TOKEN).join(args.appDisplayName)
    : replaceDisplayName({text, value: args.appDisplayName})
  )
    .split(DB_TOKEN)
    .join(args.appName.replace(/-/g, "_"))
    .split(NAME_TOKEN)
    .join(args.appName);

/** One template file with the caller's names substituted, by its path under `template/`. */
export const renderTemplateFile = ({
  args,
  path,
  transform,
}: {
  args: BootstrapArgs;
  path: string;
  /** Edits the raw template text, before the caller's names are substituted. */
  transform?: (text: string) => string;
}): string => {
  const text = TEMPLATE_FILES[path];
  if (text === undefined) {
    throw new Error(`Template file not found: ${path}`);
  }
  const resolved = resolveMarkers({minimal: args.minimal === true, text});
  return applyTokens({args, path, text: transform ? transform(resolved) : resolved});
};

/** Every template file under a top-level directory (e.g. `backend`), tokens substituted. */
export const renderTemplateDir = ({
  args,
  dir,
}: {
  args: BootstrapArgs;
  dir: string;
}): TemplateFile[] =>
  selectVariant({files: TEMPLATE_FILES, minimal: args.minimal === true})
    .filter(({path}) => path.startsWith(`${dir}/`))
    .map(({content, path}) => ({content: applyTokens({args, path, text: content}), path}));
