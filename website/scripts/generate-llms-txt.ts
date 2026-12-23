import {existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync} from "node:fs";
import {basename, dirname, extname, join, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const WEBSITE_ROOT = resolve(SCRIPT_DIR, "..");
const REPO_ROOT = resolve(WEBSITE_ROOT, "..");
const DOCS_DIR = join(REPO_ROOT, "docs");
const OUTPUT_DIR = join(WEBSITE_ROOT, "static");

// Must match the default `url` in website/docusaurus.config.ts.
const DEFAULT_DOCS_URL = "https://terreno-docs.netlify.app";

const MAX_DESCRIPTION_LENGTH = 160;

const SUMMARY =
  "Terreno is Django/Rails for TypeScript: a batteries-included, full-stack framework with Mongoose models, auto-generated REST APIs, permissions, admin, auth, and AI on the backend, and one React Native codebase that ships to iOS, Android, and web.";

type DocSection = "tutorials" | "how-to" | "reference" | "explanation";

export interface DocPage {
  relativePath: string;
  section: DocSection;
  title: string;
  description: string;
  body: string;
}

const SECTIONS: {key: DocSection; heading: string}[] = [
  {heading: "Tutorials", key: "tutorials"},
  {heading: "How-to guides", key: "how-to"},
  {heading: "Reference", key: "reference"},
  {heading: "Explanation", key: "explanation"},
];

const SECTION_KEYS = new Set<string>(SECTIONS.map((section) => section.key));

// Internal planning and non-public folders that never belong in llms.txt.
const EXCLUDED_FOLDERS = new Set([
  "implementationPlans",
  "tasks",
  "plans",
  "superpowers",
  "audits",
  "scans",
  "regression",
  "user-guide",
]);

const EXCLUDED_PREFIXES = ["reference/legacy/"];

const DOC_EXTENSIONS = new Set([".md", ".mdx"]);

const sectionIndex = (section: DocSection): number =>
  SECTIONS.findIndex((entry) => entry.key === section);

const comparePages = (a: DocPage, b: DocPage): number => {
  const bySection = sectionIndex(a.section) - sectionIndex(b.section);
  if (bySection !== 0) {
    return bySection;
  }
  return a.relativePath.localeCompare(b.relativePath);
};

const listFiles = (dir: string): string[] => {
  if (!existsSync(dir)) {
    return [];
  }
  const files: string[] = [];
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
};

const isIncluded = (relativePath: string): boolean => {
  const segments = relativePath.split("/");
  if (segments.length < 2 || !SECTION_KEYS.has(segments[0])) {
    return false;
  }
  if (segments.some((segment) => EXCLUDED_FOLDERS.has(segment))) {
    return false;
  }
  if (EXCLUDED_PREFIXES.some((prefix) => relativePath.startsWith(prefix))) {
    return false;
  }
  // Docusaurus skips files and folders that start with an underscore.
  if (segments.some((segment) => segment.startsWith("_"))) {
    return false;
  }
  return DOC_EXTENSIONS.has(extname(relativePath));
};

const splitFrontmatter = (content: string): {frontmatter: string; body: string} => {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) {
    return {body: content, frontmatter: ""};
  }
  return {body: content.slice(match[0].length), frontmatter: match[1]};
};

const readFrontmatterField = (frontmatter: string, field: string): string | undefined => {
  const match = frontmatter.match(new RegExp(`^${field}:\\s*(.+)$`, "m"));
  if (!match) {
    return undefined;
  }
  const value = match[1].trim().replace(/^(["'])(.*)\1$/, "$2");
  return value || undefined;
};

const truncate = (text: string): string => {
  if (text.length <= MAX_DESCRIPTION_LENGTH) {
    return text;
  }
  const cut = text.slice(0, MAX_DESCRIPTION_LENGTH - 1);
  const lastSpace = cut.lastIndexOf(" ");
  const trimmed = (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd();
  return `${trimmed}…`;
};

const stripInlineMarkdown = (text: string): string =>
  text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

const isProseLine = (line: string): boolean => {
  const trimmed = line.trim();
  return !/^(#|import\s|export\s|```|~~~|<|:::|\||-{3,}|\{)/.test(trimmed);
};

const firstParagraph = (body: string): string | undefined => {
  const lines = body.split(/\r?\n/);
  let inFence = false;
  const paragraph: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      if (paragraph.length > 0) {
        break;
      }
      continue;
    }
    if (inFence) {
      continue;
    }
    if (trimmed === "") {
      if (paragraph.length > 0) {
        break;
      }
      continue;
    }
    if (!isProseLine(line)) {
      if (paragraph.length > 0) {
        break;
      }
      continue;
    }
    paragraph.push(trimmed.replace(/^>\s?/, ""));
  }
  if (paragraph.length === 0) {
    return undefined;
  }
  const text = stripInlineMarkdown(paragraph.join(" "));
  return text || undefined;
};

const firstSentence = (paragraph: string): string => {
  const match = paragraph.match(/^(.+?[.!?])(?=\s|$)/);
  return match ? match[1] : paragraph;
};

const parsePage = ({content, relativePath}: {content: string; relativePath: string}): DocPage => {
  const {frontmatter, body} = splitFrontmatter(content);
  const heading = body.match(/^#\s+(.+?)\s*#*\s*$/m);
  const title = heading ? heading[1].trim() : basename(relativePath, extname(relativePath));
  const fromFrontmatter = readFrontmatterField(frontmatter, "description");
  const paragraph = firstParagraph(body);
  const description = truncate(fromFrontmatter ?? (paragraph ? firstSentence(paragraph) : ""));
  return {
    body: body.trim(),
    description,
    relativePath,
    section: relativePath.split("/")[0] as DocSection,
    title,
  };
};

export const collectDocPages = ({docsDir}: {docsDir: string}): DocPage[] =>
  listFiles(docsDir)
    .map((file) => relative(docsDir, file).split(sep).join("/"))
    .filter(isIncluded)
    .map((relativePath) =>
      parsePage({content: readFileSync(join(docsDir, relativePath), "utf8"), relativePath})
    )
    .sort(comparePages);

export const pageUrl = ({
  siteUrl,
  relativePath,
}: {
  siteUrl: string;
  relativePath: string;
}): string => {
  const base = siteUrl.replace(/\/+$/, "");
  const withoutExtension = relativePath.replace(/\.mdx?$/, "");
  if (
    basename(withoutExtension).toLowerCase() === "readme" ||
    basename(withoutExtension) === "index"
  ) {
    const folder = dirname(withoutExtension);
    return folder === "." ? `${base}/` : `${base}/${folder}/`;
  }
  return `${base}/${withoutExtension}`;
};

export const shouldGenerate = ({env}: {env: Record<string, string | undefined>}): boolean =>
  !env.DOCS_ARCHIVE_VERSION?.trim();

export const buildLlmsTxt = ({pages, siteUrl}: {pages: DocPage[]; siteUrl: string}): string => {
  const sorted = [...pages].sort(comparePages);
  const sections = SECTIONS.map(({heading, key}) => {
    const entries = sorted.filter((page) => page.section === key);
    if (entries.length === 0) {
      return undefined;
    }
    const lines = entries.map((page) => {
      const url = pageUrl({relativePath: page.relativePath, siteUrl});
      const suffix = page.description ? `: ${page.description}` : "";
      return `- [${page.title}](${url})${suffix}`;
    });
    return `## ${heading}\n\n${lines.join("\n")}`;
  }).filter((section): section is string => section !== undefined);

  return `# Terreno\n\n> ${SUMMARY}\n\n${sections.join("\n\n")}\n`;
};

export const buildLlmsFullTxt = ({pages, siteUrl}: {pages: DocPage[]; siteUrl: string}): string =>
  `${[...pages]
    .sort(comparePages)
    .map(
      (page) =>
        `# ${page.title}\n\nSource: ${pageUrl({relativePath: page.relativePath, siteUrl})}\n\n${page.body.trim()}`
    )
    .join("\n\n---\n\n")}\n`;

const main = (): void => {
  if (!shouldGenerate({env: process.env})) {
    console.info(
      `Skipping llms.txt: archive build for ${process.env.DOCS_ARCHIVE_VERSION?.trim()}`
    );
    return;
  }
  const siteUrl = process.env.DOCS_URL ?? DEFAULT_DOCS_URL;
  const pages = collectDocPages({docsDir: DOCS_DIR});
  mkdirSync(OUTPUT_DIR, {recursive: true});
  writeFileSync(join(OUTPUT_DIR, "llms.txt"), buildLlmsTxt({pages, siteUrl}));
  writeFileSync(join(OUTPUT_DIR, "llms-full.txt"), buildLlmsFullTxt({pages, siteUrl}));
  console.info(`Generated llms.txt and llms-full.txt from ${pages.length} pages in ${OUTPUT_DIR}`);
};

if (import.meta.main) {
  main();
}
