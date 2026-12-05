/**
 * Shared plumbing for the demo web harnesses (`demo:web-checks`, `demo:snapshots:compare`):
 * serve the static demo export when nothing is listening yet, and read the story catalog the
 * `/dev` layout publishes on `globalThis` (`demo/storyManifest.ts`).
 */
import {spawn} from "node:child_process";
import {existsSync} from "node:fs";
import {join, resolve} from "node:path";
import type {Browser} from "@playwright/test";
import {DateTime} from "luxon";

import type {WebStoryManifestEntry} from "./webStoryChecks.ts";

export const REPO_ROOT = resolve(import.meta.dir, "../..");
const DEMO_DIST_DIR = join(REPO_ROOT, "demo/dist");
// Set by the demo /dev layout (`demo/storyManifest.ts`).
const STORY_MANIFEST_GLOBAL = "__TERRENO_DEMO_STORY_MANIFEST__";
export const STORY_ROOT_TEST_ID = "demo-preview-root";
export const DEMO_LOAD_TIMEOUT_MS = 60_000;

export interface StartedServer {
  pid: number;
}

export const isServerUp = async (baseUrl: string): Promise<boolean> => {
  try {
    const response = await fetch(`${baseUrl}/dev`, {method: "GET"});
    return response.ok;
  } catch {
    return false;
  }
};

export const stopServer = ({pid}: StartedServer): void => {
  try {
    process.kill(-pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
};

/** Reuses a demo already serving on `baseUrl`; otherwise serves the static export. */
export const startServerIfNeeded = async ({
  baseUrl,
  distDir = DEMO_DIST_DIR,
  startTimeoutSeconds = 30,
}: {
  baseUrl: string;
  distDir?: string;
  startTimeoutSeconds?: number;
}): Promise<StartedServer | undefined> => {
  if (await isServerUp(baseUrl)) {
    return undefined;
  }
  if (!existsSync(join(distDir, "index.html"))) {
    throw new Error(
      `No demo at ${baseUrl} and no static export in demo/dist. Run \`bun run --cwd demo export\` first.`
    );
  }
  const port = new URL(baseUrl).port || "80";
  // Pinned so a new serve release cannot change what the story checks load.
  const child = spawn("bunx", ["serve@14.2.8", distDir, "-l", port], {
    cwd: REPO_ROOT,
    detached: true,
    stdio: "ignore",
  });
  if (child.pid === undefined) {
    throw new Error("Failed to start bunx serve for demo/dist");
  }
  const started = {pid: child.pid};
  const deadline = DateTime.utc().plus({seconds: startTimeoutSeconds});
  while (DateTime.utc() < deadline) {
    if (await isServerUp(baseUrl)) {
      return started;
    }
    await Bun.sleep(500);
  }
  stopServer(started);
  throw new Error(`demo/dist did not start serving at ${baseUrl} within ${startTimeoutSeconds}s`);
};

export const readStoryManifest = async ({
  baseUrl,
  browser,
}: {
  baseUrl: string;
  browser: Browser;
}): Promise<WebStoryManifestEntry[]> => {
  const page = await browser.newPage();
  try {
    await page.goto(`${baseUrl}/dev`, {timeout: DEMO_LOAD_TIMEOUT_MS});
    await page.waitForFunction(
      (key) => Array.isArray((globalThis as Record<string, unknown>)[key]),
      STORY_MANIFEST_GLOBAL,
      {timeout: DEMO_LOAD_TIMEOUT_MS}
    );
    return (await page.evaluate(
      (key) => (globalThis as Record<string, unknown>)[key],
      STORY_MANIFEST_GLOBAL
    )) as WebStoryManifestEntry[];
  } finally {
    await page.close();
  }
};
