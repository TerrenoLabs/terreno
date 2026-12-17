import {existsSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";

import {errorCatalog} from "../api/src/errorCatalog";

// Renders docs/reference/errors.md from the error catalog. `--check` exits 1 when the file on
// disk differs; `--out <path>` writes or checks another file.

const renderDocs = (): string => {
  const lines = [
    "# Error codes",
    "",
    "Generated from `api/src/errorCatalog.ts` by `bun run scripts/generateErrorDocs.ts`. Do not edit by hand.",
    "",
    "Every error the framework throws carries one of these codes. `meta.hint` is sent outside",
    "production, or in production with `TerrenoApp({exposeErrorHints: true})`.",
    "",
  ];
  for (const code of Object.keys(errorCatalog).sort()) {
    const entry = errorCatalog[code as keyof typeof errorCatalog];
    lines.push(
      `## ${code}`,
      "",
      `- Status: ${entry.status}`,
      `- Title: ${entry.title}`,
      `- Hint: ${entry.hint}`,
      ""
    );
  }
  return lines.join("\n");
};

const main = (): number => {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf("--out");
  const out =
    outIndex >= 0 ? args[outIndex + 1] : join(import.meta.dir, "../docs/reference/errors.md");
  const rendered = renderDocs();
  if (args.includes("--check")) {
    const current = existsSync(out) ? readFileSync(out, "utf8") : "";
    if (current !== rendered) {
      console.error(`${out} is stale. Run: bun run docs:errors`);
      return 1;
    }
    return 0;
  }
  writeFileSync(out, rendered);
  return 0;
};

process.exit(main());
