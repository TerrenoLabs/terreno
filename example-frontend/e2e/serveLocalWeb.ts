/**
 * Local Playwright web server for example-frontend: builds a static web export, then serves it on
 * port 8082 until Playwright stops it. playwright.config.ts starts it for every local run unless
 * `E2E_WEB_SERVER=metro` asks for the Metro dev server instead.
 *
 * CI's e2e jobs already test an export. The Metro dev server server-renders every page it serves
 * and keeps memory for each distinct URL, so a full local suite grew it past 8 GB and the sandbox
 * ran out of memory; an export is built once and served as plain files. Every run exports again,
 * so the tests never see stale app code: about 15 s with a warm Metro cache, about 3 min cold.
 *
 * Docs: docs/how-to/run-tests-locally.md (Playwright).
 */
import fs from "node:fs";
import path from "node:path";

import {
  assertExportTargetsApi,
  type LocalExportVariant,
  localExportPaths,
  serveStaticExport,
  webExportEnv,
} from "./helpers/webExport";

const PACKAGE_DIR = path.resolve(import.meta.dir, "..");
const PORT = 8082;
/** The API the same-site run talks to; playwright.config.ts starts example-backend here. */
const DEFAULT_API_URL = "http://localhost:4000";

const main = async (): Promise<void> => {
  const startedAt = performance.now();
  const apiUrl = process.env.EXPO_PUBLIC_API_URL ?? DEFAULT_API_URL;
  const variant: LocalExportVariant =
    process.env.EXPO_PUBLIC_BETTER_AUTH_WEB_BEARER === "true" ? "cross-site" : "same-site";
  const {cacheDir, exportDir} = localExportPaths({packageDir: PACKAGE_DIR, variant});
  fs.rmSync(exportDir, {force: true, recursive: true});
  fs.mkdirSync(cacheDir, {recursive: true});

  console.info(`[serveLocalWeb] Exporting the ${variant} web build against ${apiUrl}...`);
  const webExport = Bun.spawn(
    [process.execPath, "expo", "export", "--platform", "web", "--output-dir", exportDir],
    {
      cwd: PACKAGE_DIR,
      env: {...process.env, ...webExportEnv({apiUrl, cacheDir})},
      stderr: "inherit",
      stdout: "inherit",
    }
  );
  const exitCode = await webExport.exited;
  if (exitCode !== 0) {
    console.error(`[serveLocalWeb] expo export exited ${exitCode}`);
    process.exit(1);
  }
  assertExportTargetsApi({apiUrl, exportDir});

  serveStaticExport({exportDir, hostname: "localhost", port: PORT});
  console.info(
    `[serveLocalWeb] Exported in ${Math.round((performance.now() - startedAt) / 1000)} s; serving ${exportDir} on http://localhost:${PORT}`
  );
};

void main();
