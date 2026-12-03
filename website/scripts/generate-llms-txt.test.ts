import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";

import {
  buildLlmsFullTxt,
  buildLlmsTxt,
  collectDocPages,
  pageUrl,
  shouldGenerate,
} from "./generate-llms-txt";

const SITE = "https://docs.example";

let docsDir = "";

const writeDoc = (relativePath: string, content: string): void => {
  const full = join(docsDir, relativePath);
  mkdirSync(dirname(full), {recursive: true});
  writeFileSync(full, content);
};

const page = (
  relativePath: string,
  section: "tutorials" | "how-to" | "reference" | "explanation",
  title: string,
  description: string,
  body: string
): {
  relativePath: string;
  section: "tutorials" | "how-to" | "reference" | "explanation";
  title: string;
  description: string;
  body: string;
} => ({body, description, relativePath, section, title});

beforeEach(() => {
  docsDir = mkdtempSync(join(tmpdir(), "llms-docs-"));
});

afterEach(() => {
  rmSync(docsDir, {force: true, recursive: true});
});

describe("collectDocPages", () => {
  it("collects a how-to page with its title, first sentence, and section", () => {
    writeDoc("how-to/a.md", "# Do A\n\nDoes A. More.\n");
    const pages = collectDocPages({docsDir});
    expect(pages).toHaveLength(1);
    expect(pages[0].relativePath).toBe("how-to/a.md");
    expect(pages[0].section).toBe("how-to");
    expect(pages[0].title).toBe("Do A");
    expect(pages[0].description).toBe("Does A.");
    expect(pages[0].body).toContain("Does A. More.");
  });

  it("maps each of the four section folders to its section", () => {
    writeDoc("tutorials/t.md", "# T\n\nTutorial text.\n");
    writeDoc("how-to/h.md", "# H\n\nHow-to text.\n");
    writeDoc("reference/r.md", "# R\n\nReference text.\n");
    writeDoc("explanation/e.md", "# E\n\nExplanation text.\n");
    const bySection = Object.fromEntries(
      collectDocPages({docsDir}).map((p) => [p.relativePath, p.section])
    );
    expect(bySection).toEqual({
      "explanation/e.md": "explanation",
      "how-to/h.md": "how-to",
      "reference/r.md": "reference",
      "tutorials/t.md": "tutorials",
    });
  });

  it("does not collect a page at implementationPlans/x.md", () => {
    writeDoc("how-to/keep.md", "# Keep\n\nKept.\n");
    writeDoc("implementationPlans/x.md", "# Plan X\n\nSecret plan.\n");
    const paths = collectDocPages({docsDir}).map((p) => p.relativePath);
    expect(paths).toEqual(["how-to/keep.md"]);
  });

  it("does not collect pages from any excluded folder", () => {
    writeDoc("how-to/keep.md", "# Keep\n\nKept.\n");
    const excluded = [
      "implementationPlans/x.md",
      "tasks/x.md",
      "plans/x.md",
      "superpowers/x.md",
      "audits/x.md",
      "scans/x.md",
      "regression/x.md",
      "reference/legacy/x.md",
      "user-guide/x.md",
    ];
    for (const file of excluded) {
      writeDoc(file, "# Excluded\n\nShould not appear.\n");
    }
    const paths = collectDocPages({docsDir}).map((p) => p.relativePath);
    expect(paths).toEqual(["how-to/keep.md"]);
  });

  it("collects reference pages outside reference/legacy", () => {
    writeDoc("reference/api.md", "# API\n\nThe API.\n");
    writeDoc("reference/legacy/old.md", "# Old\n\nLegacy.\n");
    const paths = collectDocPages({docsDir}).map((p) => p.relativePath);
    expect(paths).toEqual(["reference/api.md"]);
  });

  it("drops pages outside the four sections", () => {
    writeDoc("misc/y.md", "# Y\n\nStray.\n");
    writeDoc("intro.md", "# Intro\n\nRoot page.\n");
    writeDoc("how-to/keep.md", "# Keep\n\nKept.\n");
    const paths = collectDocPages({docsDir}).map((p) => p.relativePath);
    expect(paths).toEqual(["how-to/keep.md"]);
  });

  it("ignores non-markdown files in section folders", () => {
    writeDoc("how-to/keep.md", "# Keep\n\nKept.\n");
    writeDoc("how-to/diagram.png", "not really a png");
    writeDoc("how-to/notes.txt", "plain text");
    const paths = collectDocPages({docsDir}).map((p) => p.relativePath);
    expect(paths).toEqual(["how-to/keep.md"]);
  });

  it("collects nested pages with a forward-slash relative path", () => {
    writeDoc("reference/sub/deep.md", "# Deep\n\nDeep page.\n");
    const pages = collectDocPages({docsDir});
    expect(pages.map((p) => p.relativePath)).toEqual(["reference/sub/deep.md"]);
    expect(pages[0].section).toBe("reference");
  });

  it("uses the file name without extension as the title when there is no # heading", () => {
    writeDoc("how-to/no-heading.md", "Just a paragraph with no heading.\n");
    const pages = collectDocPages({docsDir});
    expect(pages).toHaveLength(1);
    expect(pages[0].title).toBe("no-heading");
  });

  it("uses the first # heading as the title even after frontmatter", () => {
    writeDoc(
      "how-to/fm.md",
      "---\ntitle: Ignored\nsidebar_position: 2\n---\n\n# Real Title\n\nBody sentence.\n"
    );
    expect(collectDocPages({docsDir})[0].title).toBe("Real Title");
  });

  it("prefers frontmatter description over the first sentence", () => {
    writeDoc(
      "how-to/fm.md",
      "---\ndescription: From frontmatter.\n---\n\n# Titled\n\nFrom the paragraph. Second.\n"
    );
    expect(collectDocPages({docsDir})[0].description).toBe("From frontmatter.");
  });

  it("truncates a long first sentence to at most 160 characters", () => {
    const long = `${"word ".repeat(80).trim()}`;
    writeDoc("how-to/long.md", `# Long\n\n${long}\n`);
    const {description} = collectDocPages({docsDir})[0];
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(160);
    expect(long.startsWith(description.replace(/[….]+$/, ""))).toBe(true);
  });

  it("truncates a long frontmatter description to at most 160 characters", () => {
    const long = "x".repeat(300);
    writeDoc("how-to/long-fm.md", `---\ndescription: ${long}\n---\n\n# Long\n\nShort.\n`);
    const {description} = collectDocPages({docsDir})[0];
    expect(description.length).toBeLessThanOrEqual(160);
    expect(description.startsWith("xxxx")).toBe(true);
  });

  it("returns an empty list for an empty docs tree", () => {
    expect(collectDocPages({docsDir})).toEqual([]);
  });

  it("returns an empty list when the docs folder does not exist", () => {
    expect(collectDocPages({docsDir: join(docsDir, "missing")})).toEqual([]);
  });

  it("skips legacy reference pages and underscore-prefixed files", () => {
    writeDoc("reference/legacy/rtk.md", "# RTK\n\nRemoved.\n");
    writeDoc("how-to/_partial.md", "# Partial\n\nHidden.\n");
    writeDoc("how-to/_shared/inner.md", "# Inner\n\nHidden.\n");
    writeDoc("how-to/kept.md", "# Kept\n\nShown.\n");
    expect(collectDocPages({docsDir}).map((p) => p.relativePath)).toEqual(["how-to/kept.md"]);
  });

  it("skips fenced code and markup before the first paragraph", () => {
    writeDoc(
      "how-to/code.md",
      "# Code\n\nimport X from 'y';\n\n```ts\nconst a = 1.\n```\n\n:::note\n\nAfter the code. More.\n"
    );
    expect(collectDocPages({docsDir})[0].description).toBe("After the code.");
  });

  it("ends the paragraph at a code fence or markup line", () => {
    writeDoc("how-to/fence.md", "# Fence\n\nFirst line\n```ts\nconst a = 1;\n```\n");
    writeDoc("how-to/table.md", "# Table\n\nLead line\n| a | b |\n");
    const byPath = Object.fromEntries(
      collectDocPages({docsDir}).map((p) => [p.relativePath, p.description])
    );
    expect(byPath["how-to/fence.md"]).toBe("First line");
    expect(byPath["how-to/table.md"]).toBe("Lead line");
  });

  it("leaves the description empty when the page has no prose", () => {
    writeDoc("how-to/empty.md", "# Only a heading\n\n```ts\nconst a = 1;\n```\n");
    expect(collectDocPages({docsDir})[0].description).toBe("");
  });
});

describe("pageUrl", () => {
  it("drops the .md extension for a regular page", () => {
    expect(pageUrl({relativePath: "how-to/create-a-model.md", siteUrl: SITE})).toBe(
      `${SITE}/how-to/create-a-model`
    );
  });

  it("maps reference/README.md to the section folder URL with a trailing slash", () => {
    expect(pageUrl({relativePath: "reference/README.md", siteUrl: SITE})).toBe(
      `${SITE}/reference/`
    );
  });

  it("maps tutorials/README.md to https://docs.example/tutorials/", () => {
    expect(pageUrl({relativePath: "tutorials/README.md", siteUrl: SITE})).toBe(
      "https://docs.example/tutorials/"
    );
  });

  it("keeps nested folders in the URL", () => {
    expect(pageUrl({relativePath: "reference/sub/deep.md", siteUrl: SITE})).toBe(
      `${SITE}/reference/sub/deep`
    );
  });
});

describe("shouldGenerate", () => {
  it("is false when DOCS_ARCHIVE_VERSION is set", () => {
    expect(shouldGenerate({env: {DOCS_ARCHIVE_VERSION: "57.22.0"}})).toBe(false);
  });

  it("is true when the environment is empty", () => {
    expect(shouldGenerate({env: {}})).toBe(true);
  });

  it("is true when DOCS_ARCHIVE_VERSION is blank", () => {
    expect(shouldGenerate({env: {DOCS_ARCHIVE_VERSION: "  "}})).toBe(true);
  });

  it("is true when DOCS_ARCHIVE_VERSION is undefined or empty", () => {
    expect(shouldGenerate({env: {DOCS_ARCHIVE_VERSION: undefined}})).toBe(true);
    expect(shouldGenerate({env: {DOCS_ARCHIVE_VERSION: ""}})).toBe(true);
  });
});

describe("buildLlmsTxt", () => {
  it("renders a how-to page as a section link with its description", () => {
    const out = buildLlmsTxt({
      pages: [page("how-to/a.md", "how-to", "Do A", "Does A.", "# Do A\n\nDoes A. More.\n")],
      siteUrl: SITE,
    });
    expect(out).toContain("## How-to guides");
    expect(out).toContain("- [Do A](https://docs.example/how-to/a): Does A.");
  });

  it("starts with # Terreno, then a > summary line", () => {
    const out = buildLlmsTxt({
      pages: [page("how-to/a.md", "how-to", "Do A", "Does A.", "body")],
      siteUrl: SITE,
    });
    const lines = out.split("\n");
    expect(lines[0]).toBe("# Terreno");
    const firstNonBlank = lines.slice(1).find((line) => line.trim() !== "");
    expect(firstNonBlank?.startsWith("> ")).toBe(true);
    expect(firstNonBlank?.length).toBeGreaterThan(2);
  });

  it("orders sections Tutorials, How-to guides, Reference, Explanation", () => {
    const out = buildLlmsTxt({
      pages: [
        page("explanation/e.md", "explanation", "E", "Explains.", "b"),
        page("reference/r.md", "reference", "R", "Refers.", "b"),
        page("how-to/h.md", "how-to", "H", "Hows.", "b"),
        page("tutorials/t.md", "tutorials", "T", "Teaches.", "b"),
      ],
      siteUrl: SITE,
    });
    const idx = ["## Tutorials", "## How-to guides", "## Reference", "## Explanation"].map(
      (heading) => out.indexOf(heading)
    );
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect(idx).toEqual([...idx].sort((a, b) => a - b));
  });

  it("omits sections that have no pages", () => {
    const out = buildLlmsTxt({
      pages: [page("how-to/a.md", "how-to", "Do A", "Does A.", "body")],
      siteUrl: SITE,
    });
    expect(out).toContain("## How-to guides");
    expect(out).not.toContain("## Tutorials");
    expect(out).not.toContain("## Reference");
    expect(out).not.toContain("## Explanation");
  });

  it("lists pages within a section in path order", () => {
    const out = buildLlmsTxt({
      pages: [
        page("how-to/b.md", "how-to", "Bee", "B desc.", "b"),
        page("how-to/a.md", "how-to", "Ay", "A desc.", "a"),
      ],
      siteUrl: SITE,
    });
    expect(out.indexOf("- [Ay](")).toBeGreaterThan(-1);
    expect(out.indexOf("- [Ay](")).toBeLessThan(out.indexOf("- [Bee]("));
  });

  it("uses the folder URL for README pages", () => {
    const out = buildLlmsTxt({
      pages: [page("reference/README.md", "reference", "Reference", "All refs.", "b")],
      siteUrl: SITE,
    });
    expect(out).toContain("- [Reference](https://docs.example/reference/): All refs.");
  });
});

describe("buildLlmsFullTxt", () => {
  it("includes both bodies in section order then path order, separated by a --- line", () => {
    const out = buildLlmsFullTxt({
      pages: [
        page("reference/r.md", "reference", "Ref Page", "R.", "REF BODY"),
        page("how-to/b.md", "how-to", "Bee", "B.", "BEE BODY"),
        page("how-to/a.md", "how-to", "Ay", "A.", "AY BODY"),
      ],
      siteUrl: SITE,
    });
    expect(out).toContain("AY BODY");
    expect(out).toContain("BEE BODY");
    expect(out).toContain("REF BODY");
    expect(out.indexOf("AY BODY")).toBeLessThan(out.indexOf("BEE BODY"));
    expect(out.indexOf("BEE BODY")).toBeLessThan(out.indexOf("REF BODY"));
    const separators = out.split("\n").filter((line) => line === "---");
    expect(separators).toHaveLength(2);
  });

  it("renders each page as # title, Source: url, then the body", () => {
    const out = buildLlmsFullTxt({
      pages: [page("how-to/a.md", "how-to", "Do A", "Does A.", "BODY A")],
      siteUrl: SITE,
    });
    const lines = out.split("\n");
    const titleAt = lines.indexOf("# Do A");
    expect(titleAt).toBeGreaterThanOrEqual(0);
    expect(lines).toContain("Source: https://docs.example/how-to/a");
    expect(lines.indexOf("Source: https://docs.example/how-to/a")).toBeGreaterThan(titleAt);
    expect(out.indexOf("BODY A")).toBeGreaterThan(out.indexOf("Source: https://docs.example"));
  });

  it("emits no separator for a single page", () => {
    const out = buildLlmsFullTxt({
      pages: [page("how-to/a.md", "how-to", "Do A", "Does A.", "BODY A")],
      siteUrl: SITE,
    });
    expect(out.split("\n").filter((line) => line === "---")).toHaveLength(0);
  });
});

describe("generate-llms-txt CLI", () => {
  const scriptPath = resolve(import.meta.dir, "generate-llms-txt.ts");
  const staticDir = resolve(import.meta.dir, "..", "static");
  const targets = [join(staticDir, "llms.txt"), join(staticDir, "llms-full.txt")];

  const snapshot = (): string[] =>
    targets.map((file) => (existsSync(file) ? `present:${statSync(file).mtimeMs}` : "absent"));

  it("writes no file and exits 0 when DOCS_ARCHIVE_VERSION is set", () => {
    const before = snapshot();
    const result = Bun.spawnSync(["bun", scriptPath], {
      env: {...process.env, DOCS_ARCHIVE_VERSION: "57.22.0"},
    });
    expect(result.exitCode).toBe(0);
    expect(snapshot()).toEqual(before);
  });
});
