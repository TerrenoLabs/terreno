#!/usr/bin/env node

import {spawnSync} from "node:child_process";
import {realpathSync} from "node:fs";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

import {formatExpoSteps, type SetupExpoArgs, setupExpo} from "./expoSetup.js";
import {quoteShellArgument} from "./shell.js";
import {INSTALL_DIRECTORIES, parseCliArgs, writeScaffold} from "./writeScaffold.js";

export interface RunCliOptions {
  argv?: string[];
  cwd?: string;
  /** Runs `bun install` in a directory; tests inject one so nothing is installed. */
  install?: (args: {cwd: string}) => {exitCode: number};
  /** Overrides for the `--expo` setup; tests use them to avoid running eas-cli. */
  expoOptions?: Pick<SetupExpoArgs, "hasToken" | "isInteractive" | "run">;
  write?: (line: string) => void;
  writeError?: (line: string) => void;
}

export interface RunCliResult {
  exitCode: number;
  nextSteps: string[];
  success: boolean;
  targetPath?: string;
  error?: string;
}

/** `bun install` with its output streamed to the terminal. */
const bunInstall = ({cwd}: {cwd: string}): {exitCode: number} => {
  const result = spawnSync("bun", ["install"], {cwd, stdio: "inherit"});
  return {exitCode: result.status ?? 1};
};

export const runCli = (options: RunCliOptions = {}): RunCliResult => {
  const argv = options.argv ?? process.argv.slice(2);
  const write =
    options.write ??
    ((line: string): void => {
      process.stdout.write(`${line}\n`);
    });
  const writeError =
    options.writeError ??
    ((line: string): void => {
      process.stderr.write(`${line}\n`);
    });
  const cwd = options.cwd ?? process.cwd();

  const parsed = parseCliArgs(argv);
  if (parsed.errors.length > 0) {
    for (const error of parsed.errors) {
      writeError(error);
    }
    return {
      error: parsed.errors.join("; "),
      exitCode: 1,
      nextSteps: [],
      success: false,
    };
  }

  const scaffoldResult = writeScaffold({
    appDisplayName: parsed.displayName as string,
    appName: parsed.appName as string,
    bundleId: parsed.bundleId,
    description: parsed.description,
    mcp: parsed.mcp,
    mcpServerUrl: parsed.mcpServerUrl,
    minimal: parsed.minimal,
    noInstall: parsed.noInstall || parsed.mcp,
    parentDir: cwd,
  });

  if (!scaffoldResult.success) {
    if (scaffoldResult.error) {
      writeError(scaffoldResult.error);
    }
    return {
      error: scaffoldResult.error,
      exitCode: scaffoldResult.exitCode,
      nextSteps: [],
      success: false,
      targetPath: scaffoldResult.targetPath,
    };
  }

  write(`Created ${scaffoldResult.targetPath}`);
  write("");

  // The MCP scaffold is one backend package with no root manifest, so only the full app installs.
  if (!parsed.noInstall && !parsed.mcp) {
    const install = options.install ?? bunInstall;
    for (const directory of INSTALL_DIRECTORIES) {
      const cwdPath =
        directory === "." ? scaffoldResult.targetPath : join(scaffoldResult.targetPath, directory);
      const appName = parsed.appName as string;
      const label = directory === "." ? appName : `${appName}/${directory}`;
      write(`Running bun install in ${label}`);
      if (install({cwd: cwdPath}).exitCode !== 0) {
        const retry = `bun install failed in ${label}. Fix the error above, then run: (cd ${quoteShellArgument(label)} && bun install)`;
        writeError(retry);
        return {
          error: retry,
          exitCode: 1,
          nextSteps: [],
          success: false,
          targetPath: scaffoldResult.targetPath,
        };
      }
    }
    write("");
  }

  let expoError: string | undefined;
  if (parsed.expo) {
    const expoResult = setupExpo({
      ...options.expoOptions,
      account: parsed.expoAccount,
      frontendPath: join(scaffoldResult.targetPath, "frontend"),
      platforms: parsed.expoPlatforms,
      write,
    });
    write("Expo setup:");
    for (const line of formatExpoSteps(expoResult.steps)) {
      write(line);
    }
    write("");
    if (!expoResult.success) {
      expoError = "Expo setup did not finish; the app files were written";
      writeError(expoError);
    }
  }

  write("Next steps:");
  for (const step of scaffoldResult.nextSteps) {
    write(step);
  }

  if (expoError) {
    return {
      error: expoError,
      exitCode: 1,
      nextSteps: scaffoldResult.nextSteps,
      success: false,
      targetPath: scaffoldResult.targetPath,
    };
  }

  return {
    exitCode: 0,
    nextSteps: scaffoldResult.nextSteps,
    success: true,
    targetPath: scaffoldResult.targetPath,
  };
};

const resolvePath = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    // A path that cannot be resolved is compared as given.
    return path;
  }
};

/**
 * True when `scriptPath` (process.argv[1]) is this module. Package managers run the CLI through a
 * `node_modules/.bin` symlink, and either side may sit under a symlinked directory (macOS `/var`),
 * so both paths are resolved before comparing.
 */
export const isEntryPoint = (moduleUrl: string, scriptPath: string | undefined): boolean => {
  if (scriptPath === undefined) {
    return false;
  }
  return resolvePath(fileURLToPath(moduleUrl)) === resolvePath(scriptPath);
};

if (isEntryPoint(import.meta.url, process.argv[1])) {
  process.exit(runCli().exitCode);
}
