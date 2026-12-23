import {existsSync, readdirSync, readFileSync, statSync} from "node:fs";
import {join, relative, sep} from "node:path";

/**
 * Helpers for docSnippets.compile.test.ts: pull `title="<path>"` code blocks out of Markdown and
 * find the doc pages whose `backend/`-titled blocks should type-check inside a generated app.
 */

export interface TitledBlock {
  path: string;
  code: string;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const TITLE_ATTRIBUTE = /(?:^|\s)title="([^"]+)"/;
const SNIPPET_DOC_DIRS = ["docs/how-to", "docs/tutorials", "docs/reference"];
const SKIPPED_DIRS = new Set([".git", "dist", "node_modules", "website"]);

/** True when `line` closes a fence opened with `marker` (same character, at least as long). */
const closesFence = (line: string, marker: string): boolean => {
  const trimmed = line.trim();
  return (
    trimmed.length >= marker.length &&
    trimmed[0] === marker[0] &&
    [...trimmed].every((char) => char === marker[0])
  );
};

/**
 * Every fenced block whose info string carries `title="<path>"`, in document order. A later block
 * with the same path replaces the earlier one's code, so a page can show a file, then show it
 * again with more added.
 */
export const extractTitledBlocks = ({markdown}: {markdown: string}): TitledBlock[] => {
  const blocks = new Map<string, string>();
  const lines = markdown.split("\n");
  let index = 0;
  while (index < lines.length) {
    const open = FENCE_OPEN.exec(lines[index]);
    index += 1;
    if (!open) {
      continue;
    }
    const [, marker, info] = open;
    const body: string[] = [];
    while (index < lines.length && !closesFence(lines[index], marker)) {
      body.push(lines[index]);
      index += 1;
    }
    // Skip the closing fence line.
    index += 1;
    const title = TITLE_ATTRIBUTE.exec(info)?.[1];
    if (!title) {
      continue;
    }
    // Delete first so a replaced path keeps the position of its last appearance.
    blocks.delete(title);
    blocks.set(title, body.map((line) => `${line}\n`).join(""));
  }
  return [...blocks].map(([path, code]) => ({code, path}));
};

const listMarkdownFiles = (dir: string): string[] => {
  if (!existsSync(dir)) {
    return [];
  }
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (SKIPPED_DIRS.has(entry)) {
      continue;
    }
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      files.push(...listMarkdownFiles(full));
    } else if (entry.endsWith(".md")) {
      files.push(full);
    }
  }
  return files;
};

/** `README.md` in each top-level directory of the repository (`api/README.md`, `ui/README.md`). */
const listPackageReadmes = (repoRoot: string): string[] =>
  readdirSync(repoRoot)
    .filter((entry) => !SKIPPED_DIRS.has(entry) && !entry.startsWith("."))
    .map((entry) => join(repoRoot, entry, "README.md"))
    .filter((path) => existsSync(path));

const hasBackendBlock = (file: string): boolean =>
  extractTitledBlocks({markdown: readFileSync(file, "utf8")}).some((block) =>
    block.path.startsWith("backend/")
  );

/**
 * Repository-relative paths, sorted, of the how-to, tutorial, and reference pages and package
 * READMEs that hold at least one `backend/`-titled block.
 */
export const findSnippetPages = ({repoRoot}: {repoRoot: string}): string[] => {
  const candidates = [
    ...SNIPPET_DOC_DIRS.flatMap((dir) => listMarkdownFiles(join(repoRoot, dir))),
    ...listPackageReadmes(repoRoot),
  ];
  return candidates
    .filter(hasBackendBlock)
    .map((file) => relative(repoRoot, file).split(sep).join("/"))
    .sort();
};
