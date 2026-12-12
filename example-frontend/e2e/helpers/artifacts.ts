import {mkdirSync} from "node:fs";
import type {Locator, Page} from "@playwright/test";

const ARTIFACTS_DIR = `${process.env.E2E_ARTIFACTS_DIR ?? "/opt/cursor/artifacts"}/screenshots`;

/**
 * Saves a screenshot as evidence. A missing or read-only artifacts directory (CI runs as a
 * non-root user) must never fail the behavior under test, so write errors are swallowed.
 */
export const saveScreenshot = async (target: Page | Locator, name: string): Promise<void> => {
  try {
    mkdirSync(ARTIFACTS_DIR, {recursive: true});
    await target.screenshot({path: `${ARTIFACTS_DIR}/${name}.png`});
  } catch {
    // Evidence only.
  }
};
