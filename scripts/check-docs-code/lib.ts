/**
 * Checks that the `@terreno/*` imports in fenced markdown code blocks name real exports.
 *
 * Exports are read from each workspace package's source entry points (mapped from the
 * `package.json` `exports` map) with one TypeScript program, so no export list is hand-kept.
 */
import {existsSync, readFileSync, statSync} from "node:fs";
import {join, relative} from "node:path";

import ts from "typescript";

export interface DocImport {
  specifier: string;
  name: string | null;
  line: number;
}

type ViolationKind =
  | "unknown-package"
  | "unknown-subpath"
  | "unknown-export"
  | "removed-name"
  | "ignore-without-reason";

export interface Violation {
  file: string;
  line: number;
  kind: ViolationKind;
  specifier: string;
  name: string | null;
  message: string;
}

/** An API that no longer exists, with what to use instead. */
export interface RemovedName {
  name: string;
  replacement: string;
}

/** Lets a path (a repo-relative glob) name the listed removed names or imports. */
export interface AllowEntry {
  path: string;
  names: string[];
  reason: string;
}

/** Thrown when an `exports` entry maps to a source file that does not exist. */
export class DocsCodeConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`check-docs-code configuration errors:\n${problems.join("\n")}`);
    this.name = "DocsCodeConfigError";
    this.problems = problems;
  }
}

const CODE_LANGUAGES = new Set(["ts", "tsx", "typescript", "js", "jsx", "javascript"]);
const JSX_LANGUAGES = new Set(["tsx", "jsx"]);
const FENCE_PATTERN = /^\s*(`{3,}|~{3,})(.*)$/;
const IGNORE_PATTERN = /^<!--\s*docs-code:\s*ignore\b(.*?)-->$/;
const TS_SOURCE_EXTENSIONS = [".ts", ".tsx"];
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "__tests__", "coverage"]);

interface CodeBlock {
  language: string;
  code: string;
  /** 1-based markdown line of the block's first code line. */
  firstLine: number;
}

interface ScanResult {
  blocks: CodeBlock[];
  ignoresWithoutReason: number[];
  /** 1-based markdown lines inside blocks a docs-code ignore comment covers. */
  ignoredLines: Set<number>;
}

const parseIgnoreComment = (line: string): {isIgnore: boolean; hasReason: boolean} => {
  const match = IGNORE_PATTERN.exec(line.trim());
  if (!match) {
    return {hasReason: false, isIgnore: false};
  }
  const reason = match[1].trim().replace(/^--/, "").trim();
  return {hasReason: reason.length > 0, isIgnore: true};
};

/** Finds fenced code blocks in a code language, honouring docs-code ignore comments. */
const scanMarkdown = (markdown: string): ScanResult => {
  const lines = markdown.split("\n");
  const blocks: CodeBlock[] = [];
  const ignoresWithoutReason: number[] = [];
  const ignoredLines = new Set<number>();

  let index = 0;
  while (index < lines.length) {
    const ignore = parseIgnoreComment(lines[index]);
    if (ignore.isIgnore && !ignore.hasReason) {
      ignoresWithoutReason.push(index + 1);
    }

    const open = FENCE_PATTERN.exec(lines[index]);
    if (!open) {
      index++;
      continue;
    }

    const fence = open[1];
    const language = open[2].trim().split(/[\s{]/)[0].toLowerCase();
    const previous = index > 0 ? parseIgnoreComment(lines[index - 1]) : undefined;
    const isIgnored = previous?.isIgnore === true && previous.hasReason;

    let end = index + 1;
    while (end < lines.length) {
      const trimmed = lines[end].trim();
      if (
        trimmed.startsWith(fence[0].repeat(fence.length)) &&
        trimmed.replace(/[`~]/g, "") === ""
      ) {
        break;
      }
      end++;
    }

    if (isIgnored) {
      for (let line = index + 1; line <= Math.min(end + 1, lines.length); line++) {
        ignoredLines.add(line);
      }
    }
    if (CODE_LANGUAGES.has(language) && !isIgnored) {
      blocks.push({code: lines.slice(index + 1, end).join("\n"), firstLine: index + 2, language});
    }
    index = end + 1;
  }

  return {blocks, ignoredLines, ignoresWithoutReason};
};

const isCheckedSpecifier = (specifier: string): boolean =>
  specifier.startsWith("@terreno/") ||
  specifier === "create-terreno-app" ||
  specifier.startsWith("create-terreno-app/");

const importsInBlock = (block: CodeBlock): DocImport[] => {
  const sourceFile = ts.createSourceFile(
    JSX_LANGUAGES.has(block.language) ? "block.tsx" : "block.ts",
    block.code,
    ts.ScriptTarget.Latest,
    true,
    JSX_LANGUAGES.has(block.language) ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const lineOf = (node: ts.Node): number =>
    block.firstLine + sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;

  const imports: DocImport[] = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const specifier = statement.moduleSpecifier.text;
    if (!isCheckedSpecifier(specifier)) {
      continue;
    }
    const clause = statement.importClause;
    if (!clause) {
      imports.push({line: lineOf(statement), name: null, specifier});
      continue;
    }
    if (clause.name) {
      imports.push({line: lineOf(clause.name), name: null, specifier});
    }
    const bindings = clause.namedBindings;
    if (!bindings) {
      continue;
    }
    if (ts.isNamespaceImport(bindings)) {
      imports.push({line: lineOf(bindings), name: null, specifier});
      continue;
    }
    for (const element of bindings.elements) {
      const exported = element.propertyName ?? element.name;
      imports.push({line: lineOf(element), name: exported.text, specifier});
    }
  }
  return imports;
};

export const extractImports = ({markdown}: {markdown: string}): DocImport[] =>
  scanMarkdown(markdown).blocks.flatMap(importsInBlock);

const packageNameOf = (specifier: string): string => {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
};

/** Matches a removed name as a whole token: not inside a longer identifier or package name. */
const removedNamePattern = (name: string): RegExp =>
  new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$-])`);

const removedNameViolations = ({
  file,
  removedNames,
  isAllowed,
  ignoredLines,
}: {
  file: {path: string; markdown: string};
  removedNames: RemovedName[];
  isAllowed: (name: string) => boolean;
  ignoredLines: Set<number>;
}): Violation[] => {
  const checked = removedNames
    .filter((removed) => !isAllowed(removed.name))
    .map((removed) => ({...removed, pattern: removedNamePattern(removed.name)}));
  if (checked.length === 0) {
    return [];
  }
  const violations: Violation[] = [];
  file.markdown.split("\n").forEach((text, index) => {
    if (ignoredLines.has(index + 1)) {
      return;
    }
    for (const {name, pattern, replacement} of checked) {
      if (!pattern.test(text)) {
        continue;
      }
      violations.push({
        file: file.path,
        kind: "removed-name",
        line: index + 1,
        message: `"${name}" was removed; use ${replacement}`,
        name,
        specifier: "",
      });
    }
  });
  return violations;
};

export const checkDocsCode = ({
  files,
  exportsBySpecifier,
  removedNames,
  allow,
}: {
  files: {path: string; markdown: string}[];
  exportsBySpecifier: Map<string, Set<string>>;
  removedNames: RemovedName[];
  allow: AllowEntry[];
}): Violation[] => {
  const knownPackages = new Set([...exportsBySpecifier.keys()].map(packageNameOf));
  const allowMatchers = allow.map((entry) => ({
    glob: new Bun.Glob(entry.path),
    names: entry.names,
  }));
  const violations: Violation[] = [];

  for (const file of files) {
    const allowedNames = new Set(
      allowMatchers.filter(({glob}) => glob.match(file.path)).flatMap(({names}) => names)
    );
    const isAllowed = (name: string | null): boolean => name !== null && allowedNames.has(name);
    const {blocks, ignoredLines, ignoresWithoutReason} = scanMarkdown(file.markdown);

    for (const line of ignoresWithoutReason) {
      violations.push({
        file: file.path,
        kind: "ignore-without-reason",
        line,
        message: "docs-code ignore needs a reason: <!-- docs-code: ignore -- <reason> -->",
        name: null,
        specifier: "",
      });
    }

    const reportedMissing = new Set<string>();
    for (const docImport of blocks.flatMap(importsInBlock)) {
      const {line, name, specifier} = docImport;
      const exported = exportsBySpecifier.get(specifier);

      const isAllowedImport = isAllowed(name) || isAllowed(specifier);

      if (!exported) {
        const key = `${line}:${specifier}`;
        if (reportedMissing.has(key)) {
          continue;
        }
        reportedMissing.add(key);
        const packageName = packageNameOf(specifier);
        const isKnownPackage = knownPackages.has(packageName);
        if (!isKnownPackage && isAllowedImport) {
          continue;
        }
        violations.push({
          file: file.path,
          kind: isKnownPackage ? "unknown-subpath" : "unknown-package",
          line,
          message: isKnownPackage
            ? `"${specifier}" is not an exported subpath of ${packageName}`
            : `"${packageName}" is not a workspace package`,
          name,
          specifier,
        });
        continue;
      }

      // An empty set is a non-TypeScript target, whose names cannot be checked.
      if (name === null || exported.size === 0 || exported.has(name) || isAllowedImport) {
        continue;
      }
      violations.push({
        file: file.path,
        kind: "unknown-export",
        line,
        message: `"${name}" is not exported by ${specifier}`,
        name,
        specifier,
      });
    }

    violations.push(...removedNameViolations({file, ignoredLines, isAllowed, removedNames}));
  }

  return violations;
};

// --- package export resolution ---

interface PackageManifest {
  name?: string;
  exports?: unknown;
  types?: string;
  main?: string;
  workspaces?: string[] | {packages?: string[]};
}

const readManifest = (path: string): PackageManifest =>
  JSON.parse(readFileSync(path, "utf8")) as PackageManifest;

/** Picks the `types` target of a conditional export, then `default`. */
const selectTarget = (value: unknown): string | undefined => {
  if (typeof value === "string") {
    return value;
  }
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const conditions = value as Record<string, unknown>;
  return selectTarget(conditions.types) ?? selectTarget(conditions.default);
};

const exportEntries = (manifest: PackageManifest): [string, string][] => {
  const {exports} = manifest;
  if (exports === undefined) {
    const target = manifest.types ?? manifest.main;
    return target ? [[".", target]] : [];
  }
  const isSubpathMap =
    typeof exports === "object" &&
    exports !== null &&
    Object.keys(exports).some((key) => key.startsWith("."));
  const subpaths: Record<string, unknown> = isSubpathMap
    ? (exports as Record<string, unknown>)
    : {".": exports};

  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(subpaths)) {
    const target = selectTarget(value);
    if (target) {
      entries.push([key, target]);
    }
  }
  return entries;
};

const isTypeScriptPath = (path: string): boolean => path.endsWith(".ts") || path.endsWith(".tsx");

/**
 * Maps an export target (relative to the package) to its candidate source paths.
 * Returns `null` for a non-TypeScript target, whose export set stays empty.
 */
const sourceCandidates = (rawTarget: string): string[] | null => {
  const target = rawTarget.replace(/^\.\//, "");

  const compiledInSrc = /^src\/dist\/(.+?)(?:\.d\.ts|\.js)$/.exec(target);
  if (compiledInSrc) {
    return TS_SOURCE_EXTENSIONS.map((extension) => `src/${compiledInSrc[1]}${extension}`);
  }
  if (target.startsWith("src/")) {
    return [target];
  }
  const compiled = /^dist\/(.+?)(?:\.d\.ts|\.js)$/.exec(target);
  if (compiled) {
    return TS_SOURCE_EXTENSIONS.map((extension) => `src/${compiled[1]}${extension}`);
  }
  if (isTypeScriptPath(target)) {
    return [target];
  }
  return null;
};

const escapeRegExp = (value: string): string => value.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

const isSkippedFile = (path: string): boolean =>
  /\.(test|spec)\.[jt]sx?$/.test(path) ||
  path.endsWith(".d.ts") ||
  path.split("/").some((segment) => SKIPPED_DIRECTORIES.has(segment));

interface ResolvedEntry {
  specifier: string;
  /** Absolute source file, or null for a non-TypeScript target. */
  file: string | null;
}

/** Expands a wildcard export key into one entry per matching file on disk. */
const expandWildcard = ({
  packageDir,
  specifierPattern,
  candidates,
  isTypeScript,
}: {
  packageDir: string;
  specifierPattern: string;
  candidates: string[];
  isTypeScript: boolean;
}): ResolvedEntry[] => {
  const entries = new Map<string, ResolvedEntry>();
  for (const candidate of candidates) {
    const prefix = candidate.slice(0, candidate.indexOf("*"));
    const scanRoot = join(packageDir, prefix.slice(0, prefix.lastIndexOf("/") + 1));
    if (!existsSync(scanRoot) || !statSync(scanRoot).isDirectory()) {
      continue;
    }
    // Node substitutes the same match for every "*" in a subpath pattern, so later stars
    // must equal the first capture.
    const [first, ...rest] = escapeRegExp(candidate).split("*");
    const matcher = new RegExp(`^${first}(.+)${rest.join("\\1")}$`);
    for (const found of new Bun.Glob("**/*").scanSync({cwd: scanRoot, onlyFiles: true})) {
      const relativePath = relative(packageDir, join(scanRoot, found));
      if (isSkippedFile(relativePath)) {
        continue;
      }
      const match = matcher.exec(relativePath);
      if (!match) {
        continue;
      }
      const specifier = specifierPattern.replaceAll("*", match[1]);
      const file =
        isTypeScript && isTypeScriptPath(relativePath) ? join(packageDir, relativePath) : null;
      if (!entries.has(specifier)) {
        entries.set(specifier, {file, specifier});
      }
    }
  }
  return [...entries.values()];
};

const workspaceDirs = (repoRoot: string): string[] => {
  const {workspaces} = readManifest(join(repoRoot, "package.json"));
  const patterns = Array.isArray(workspaces) ? workspaces : (workspaces?.packages ?? []);
  return patterns.flatMap((pattern) => {
    if (!pattern.includes("*")) {
      return [join(repoRoot, pattern)];
    }
    return [...new Bun.Glob(`${pattern}/package.json`).scanSync({cwd: repoRoot})].map((path) =>
      join(repoRoot, path, "..")
    );
  });
};

const resolveEntries = (repoRoot: string): ResolvedEntry[] => {
  const resolved: ResolvedEntry[] = [];
  const problems: string[] = [];

  for (const packageDir of workspaceDirs(repoRoot)) {
    const manifestPath = join(packageDir, "package.json");
    if (!existsSync(manifestPath)) {
      continue;
    }
    const manifest = readManifest(manifestPath);
    if (!manifest.name) {
      continue;
    }
    const missing: string[] = [];

    for (const [key, target] of exportEntries(manifest)) {
      const specifierPattern =
        key === "." ? manifest.name : `${manifest.name}/${key.replace(/^\.\//, "")}`;
      const candidates = sourceCandidates(target);

      if (key.includes("*")) {
        const patternCandidates = candidates ?? [target.replace(/^\.\//, "")];
        resolved.push(
          ...expandWildcard({
            candidates: patternCandidates,
            isTypeScript: candidates !== null,
            packageDir,
            specifierPattern,
          })
        );
        continue;
      }
      if (candidates === null) {
        resolved.push({file: null, specifier: specifierPattern});
        continue;
      }
      const file = candidates.map((candidate) => join(packageDir, candidate)).find(existsSync);
      if (!file) {
        missing.push(`${key} -> ${target} (looked for ${candidates.join(" or ")})`);
        continue;
      }
      resolved.push({file, specifier: specifierPattern});
    }

    if (missing.length > 0) {
      problems.push(
        `${manifest.name} (${relative(repoRoot, manifestPath)}): no source file for ${missing.join("; ")}`
      );
    }
  }

  if (problems.length > 0) {
    throw new DocsCodeConfigError(problems);
  }
  return resolved;
};

const COMPILER_OPTIONS: ts.CompilerOptions = {
  allowJs: false,
  jsx: ts.JsxEmit.Preserve,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  noEmit: true,
  noLib: true,
  skipLibCheck: true,
  target: ts.ScriptTarget.ESNext,
  types: [],
};

const RELATIVE_SOURCE_SUFFIXES = [".ts", ".tsx", "/index.ts", "/index.tsx"];

/**
 * Resolves only relative `export ... from` specifiers to source files. A module's export
 * names depend on its own declarations and its re-exports, never on what it imports, so
 * skipping imports and bare specifiers keeps node_modules and unrelated files out of the
 * program.
 */
const resolveReExport = (
  literal: ts.StringLiteralLike,
  containingFile: string
): ts.ResolvedModuleWithFailedLookupLocations => {
  const specifier = literal.text;
  if (!specifier.startsWith(".") || !ts.isExportDeclaration(literal.parent)) {
    return {resolvedModule: undefined};
  }
  const base = join(containingFile, "..", specifier.replace(/\.(js|jsx|ts|tsx)$/, ""));
  const resolvedFileName = RELATIVE_SOURCE_SUFFIXES.map((suffix) => `${base}${suffix}`).find(
    existsSync
  );
  if (!resolvedFileName) {
    return {resolvedModule: undefined};
  }
  return {
    resolvedModule: {
      extension: resolvedFileName.endsWith(".tsx") ? ts.Extension.Tsx : ts.Extension.Ts,
      isExternalLibraryImport: false,
      resolvedFileName,
    },
  };
};

const createExportsProgram = (rootNames: string[]): ts.Program => {
  const host = ts.createCompilerHost(COMPILER_OPTIONS);
  host.resolveModuleNameLiterals = (
    literals,
    containingFile
  ): ts.ResolvedModuleWithFailedLookupLocations[] =>
    literals.map((literal) => resolveReExport(literal, containingFile));
  return ts.createProgram({host, options: COMPILER_OPTIONS, rootNames});
};

export const resolvePackageExports = ({repoRoot}: {repoRoot: string}): Map<string, Set<string>> => {
  const entries = resolveEntries(repoRoot);
  const entryFiles = entries.flatMap((entry) => (entry.file ? [entry.file] : []));

  const program = createExportsProgram([...new Set(entryFiles)]);
  const checker = program.getTypeChecker();

  const namesByFile = new Map<string, Set<string>>();
  const exportNames = (file: string): Set<string> => {
    const cached = namesByFile.get(file);
    if (cached) {
      return cached;
    }
    const sourceFile = program.getSourceFile(file);
    const symbol = sourceFile ? checker.getSymbolAtLocation(sourceFile) : undefined;
    const names = new Set(
      symbol ? checker.getExportsOfModule(symbol).map((exported) => exported.name) : []
    );
    namesByFile.set(file, names);
    return names;
  };

  const exportsBySpecifier = new Map<string, Set<string>>();
  for (const entry of entries) {
    exportsBySpecifier.set(entry.specifier, entry.file ? exportNames(entry.file) : new Set());
  }
  return exportsBySpecifier;
};
