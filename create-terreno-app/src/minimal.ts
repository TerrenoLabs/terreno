import type {TemplateFile} from "./template.js";

/** What `template/example.json` says about the Todo example (the part a minimal scaffold omits). */
interface ExampleManifest {
  /** Todo-only files, dropped from the minimal output. */
  files: string[];
  /** Per-file `package.json` edits applied to the minimal output. */
  packageJson: Record<string, {removeScripts?: string[]; setScripts?: Record<string, string>}>;
  /** Minimal output path -> template path whose content replaces it. */
  replace: Record<string, string>;
}

const MANIFEST_PATH = "example.json";
/** Template sources shipped by neither variant: the manifest and the minimal-only screens. */
const isTemplateOnly = (path: string): boolean =>
  path === MANIFEST_PATH || path.startsWith("frontend/minimal/");

const EXAMPLE_START = "// terreno:example-start";
const EXAMPLE_END = "// terreno:example-end";
const MINIMAL_START = "// terreno:minimal-start";
const MINIMAL_END = "// terreno:minimal-end";

/**
 * Resolves the markers in one file. `example` blocks hold Todo-only lines: kept in the full
 * scaffold, dropped in minimal. `minimal` blocks hold their lines commented out (`// `) so the
 * template still typechecks: dropped in the full scaffold, uncommented in minimal. The marker
 * lines themselves never reach an output.
 */
export const resolveMarkers = ({minimal, text}: {minimal: boolean; text: string}): string => {
  if (!text.includes("terreno:example-") && !text.includes("terreno:minimal-")) {
    return text;
  }
  const out: string[] = [];
  let block: "example" | "minimal" | undefined;
  for (const line of text.split("\n")) {
    const marker = line.trim();
    if (marker === EXAMPLE_START || marker === MINIMAL_START) {
      block = marker === EXAMPLE_START ? "example" : "minimal";
      continue;
    }
    if (marker === EXAMPLE_END || marker === MINIMAL_END) {
      block = undefined;
      continue;
    }
    if (block === "example" && minimal) {
      continue;
    }
    if (block === "minimal") {
      if (minimal) {
        out.push(line.replace(/^(\s*)\/\/ ?/, "$1"));
      }
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
};

const editPackageJson = ({
  edit,
  text,
}: {
  edit: ExampleManifest["packageJson"][string];
  text: string;
}): string => {
  const manifest = JSON.parse(text) as {scripts: Record<string, string>};
  for (const name of edit.removeScripts ?? []) {
    delete manifest.scripts[name];
  }
  Object.assign(manifest.scripts, edit.setScripts ?? {});
  return `${JSON.stringify(manifest, null, 2)}\n`;
};

/**
 * Template files for one variant. The full scaffold drops the template-only sources; minimal also
 * drops the Todo files, swaps in the replacement files, and edits the listed `package.json`s.
 */
export const selectVariant = ({
  files,
  minimal,
}: {
  files: Record<string, string>;
  minimal: boolean;
}): TemplateFile[] => {
  const manifest = JSON.parse(files[MANIFEST_PATH]) as ExampleManifest;
  const dropped = new Set(minimal ? manifest.files : []);
  return Object.keys(files)
    .filter((path) => !isTemplateOnly(path) && !dropped.has(path))
    .sort()
    .map((path) => {
      let text = files[path];
      const replacement = minimal ? manifest.replace[path] : undefined;
      if (replacement !== undefined) {
        text = files[replacement];
      }
      const edit = minimal ? manifest.packageJson[path] : undefined;
      if (edit) {
        text = editPackageJson({edit, text});
      }
      return {content: resolveMarkers({minimal, text}), path};
    });
};
