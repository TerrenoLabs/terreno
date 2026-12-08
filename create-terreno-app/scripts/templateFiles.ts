import {lstatSync, readdirSync} from "node:fs";
import {join} from "node:path";

// An explicit list, not git state: a stray local install must never reach the output.
const SKIPPED = new Set(["node_modules", "dist", ".expo", ".terreno", "bun.lock", "log", ".DS_Store"]);
// Developer-local env files (`.env.local`, `.env.production.local`) can hold real secrets.
const LOCAL_ENV_FILE = /^\.env(\..+)?\.local$/;
// Tests and dev runs inside the template write winston logs next to package.json.
const isLogFile = (entry: string): boolean => entry.endsWith(".log");

/** Every template source file under `dir`, sorted; throws on a symlink so nothing escapes the tree. */
export const listTemplateFiles = (dir: string): string[] => {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (SKIPPED.has(entry) || isLogFile(entry) || LOCAL_ENV_FILE.test(entry)) {
      continue;
    }
    const full = join(dir, entry);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      throw new Error(`The template must not contain symlinks: ${full}`);
    }
    if (stat.isDirectory()) {
      files.push(...listTemplateFiles(full));
      continue;
    }
    files.push(full);
  }
  return files.sort();
};
