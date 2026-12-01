import {copyFileSync, existsSync, mkdirSync} from "node:fs";
import {dirname, join} from "node:path";

// Copy the test fixture TypeDoc JSON and demo catalog into src/docs/ so buildResources() and the
// demo catalog tools exercise their bundled-docs code paths during tests. The target paths are
// gitignored, so leaving them in place between runs is harmless.
for (const fileName of ["ui-types-documentation.json", "demo-catalog.json"]) {
  const fixturePath = join(import.meta.dir, "fixtures", "docs", fileName);
  const targetPath = join(import.meta.dir, "..", "docs", fileName);
  if (existsSync(fixturePath)) {
    mkdirSync(dirname(targetPath), {recursive: true});
    copyFileSync(fixturePath, targetPath);
  }
}
