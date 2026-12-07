import {existsSync, readFileSync} from "node:fs";
import {join} from "node:path";

import {
  FRONTEND_WORKSPACE_DIR_NAMES,
  resolveFirstWorkspaceDir,
  resolveTerrenoProjectRoot,
} from "../local/projectRoot.js";

const readExpoVersion = (appJsonPath: string): string | undefined => {
  if (!existsSync(appJsonPath)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(readFileSync(appJsonPath, "utf-8")) as {expo?: {version?: unknown}};
    const version = parsed.expo?.version;
    return typeof version === "string" && version.trim() ? version.trim() : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The app version help search sends as `appVersion`, so notes for releases the app has not
 * reached stay hidden. `TERRENO_HELP_APP_VERSION` wins; otherwise `expo.version` from the
 * project's frontend `app.json` (or a root `app.json`). Undefined when neither is found, and
 * the help API then answers as if the app runs the latest release.
 */
export const resolveHelpAppVersion = (): string | undefined => {
  const override = process.env.TERRENO_HELP_APP_VERSION?.trim();
  if (override) {
    return override;
  }
  const root = resolveTerrenoProjectRoot();
  const frontendDir = resolveFirstWorkspaceDir(root, FRONTEND_WORKSPACE_DIR_NAMES);
  const candidates = [
    ...(frontendDir ? [join(root, frontendDir, "app.json")] : []),
    join(root, "app.json"),
  ];
  for (const candidate of candidates) {
    const version = readExpoVersion(candidate);
    if (version) {
      return version;
    }
  }
  return undefined;
};
