import {existsSync, mkdirSync, readdirSync, statSync, writeFileSync} from "node:fs";
import {dirname, relative, resolve} from "node:path";

import {type ExpoPlatform, validateExpoFlags} from "./expoSetup.js";
import {type BootstrapArgs, generateAllFiles, isValidAppName} from "./generate.js";
import {generateMcpServerFiles} from "./generateMcp.js";
import {quoteShellArgument} from "./shell.js";

const ALLOWED_EXISTING_ENTRIES = new Set([".git", ".gitignore"]);

export interface WriteScaffoldArgs extends BootstrapArgs {
  /** Directory that will contain `<appName>/`. Defaults to `process.cwd()`. */
  parentDir?: string;
  /** Write the backend-only MCP server scaffold instead of the full app. */
  mcp?: boolean;
  /** Whether the caller installs dependencies after writing; shapes the next steps. */
  noInstall?: boolean;
}

export interface WriteScaffoldResult {
  exitCode: number;
  nextSteps: string[];
  success: boolean;
  targetPath: string;
  error?: string;
}

export interface ParsedCliArgs {
  appName?: string;
  bundleId?: string;
  description?: string;
  displayName?: string;
  errors: string[];
  /** Run the Expo setup (sign in, EAS project, build credentials) after writing files. */
  expo: boolean;
  expoAccount?: string;
  expoPlatforms?: ExpoPlatform[];
  /** Write the backend-only MCP server scaffold instead of the full app. */
  mcp: boolean;
  mcpServerUrl?: string;
  /** Omit the `Todo` example from the full app scaffold. */
  minimal: boolean;
  /** Skip `bun install` after writing the files. */
  noInstall: boolean;
  yes: boolean;
}

export const deriveDisplayName = (appName: string): string => {
  return appName
    .split("-")
    .filter((part) => part.length > 0)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ");
};

export {isValidAppName};

export const isTargetEmptyEnough = (targetPath: string): boolean => {
  if (!existsSync(targetPath)) {
    return true;
  }

  const stats = statSync(targetPath);
  if (!stats.isDirectory()) {
    return false;
  }

  const entries = readdirSync(targetPath);
  return entries.every((entry: string) => ALLOWED_EXISTING_ENTRIES.has(entry));
};

export const resolveScaffoldTarget = (args: {
  appName: string;
  parentDir?: string;
}): {error?: string; parentDir: string; targetPath: string} => {
  const parentDir = resolve(args.parentDir ?? process.cwd());
  const targetPath = resolve(parentDir, args.appName);
  const relativeTarget = relative(parentDir, targetPath);

  if (!isValidAppName(args.appName)) {
    return {
      error: "appName must be kebab-case (lowercase letters, numbers, and hyphens)",
      parentDir,
      targetPath,
    };
  }

  if (relativeTarget.startsWith("..") || relativeTarget === "..") {
    return {
      error: "appName must not escape the target directory",
      parentDir,
      targetPath,
    };
  }

  return {parentDir, targetPath};
};

/** Directories `bun install` runs in, relative to the app root: the root, then each app. */
export const INSTALL_DIRECTORIES = [".", "backend", "frontend"] as const;

/** Next steps for the full app: `bun run dev`, preceded by the installs when they were skipped. */
export const formatDevNextSteps = ({
  appName,
  installed,
}: {
  appName: string;
  installed: boolean;
}): string[] => [
  `cd ${quoteShellArgument(appName)}`,
  ...(installed
    ? []
    : ["bun install", "(cd backend && bun install)", "(cd frontend && bun install)"]),
  "bun run dev",
];

export const formatMcpNextSteps = (targetPath: string): string[] => {
  const quotedTargetPath = quoteShellArgument(targetPath);
  return [
    `cd ${quotedTargetPath}/backend && bun install`,
    "# Start MongoDB as a replica set",
    `cd ${quotedTargetPath}/backend && bun run seed`,
    `cd ${quotedTargetPath}/backend && bun run dev`,
    "# Open http://localhost:4000/console and sign in as admin@example.com / testpassword123 (development defaults; set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD to choose your own)",
  ];
};

const VALUE_FLAGS = [
  "--bundle-id",
  "--description",
  "--display-name",
  "--expo-account",
  "--expo-platform",
  "--mcp-server-url",
];

export const parseCliArgs = (argv: string[]): ParsedCliArgs => {
  const errors: string[] = [];
  const values = new Map<string, string>();
  let appName: string | undefined;
  let expo = false;
  let mcp = false;
  let minimal = false;
  let noInstall = false;
  let yes = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === "--yes") {
      yes = true;
      continue;
    }

    if (token === "--mcp") {
      mcp = true;
      continue;
    }

    if (token === "--minimal") {
      minimal = true;
      continue;
    }

    if (token === "--no-install") {
      noInstall = true;
      continue;
    }

    if (token === "--expo") {
      expo = true;
      continue;
    }

    if (VALUE_FLAGS.includes(token)) {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) {
        errors.push(`${token} requires a value`);
        continue;
      }
      values.set(token, value);
      index += 1;
      continue;
    }

    if (token.startsWith("-")) {
      errors.push(`Unknown option: ${token}`);
      continue;
    }

    if (appName) {
      errors.push(`Unexpected argument: ${token}`);
      continue;
    }

    appName = token;
  }

  let displayName = values.get("--display-name");
  const bundleId = values.get("--bundle-id");
  const expoAccount = values.get("--expo-account");
  const expoPlatform = values.get("--expo-platform");
  const expoFlags = validateExpoFlags({bundleId, expo, expoAccount, expoPlatform});

  if (!appName) {
    errors.push("Missing required appName argument");
  }

  if (!displayName && yes && appName) {
    displayName = deriveDisplayName(appName);
  }

  if (!displayName) {
    errors.push("Missing required --display-name (or pass --yes to derive it from appName)");
  }

  errors.push(...expoFlags.errors);

  // The MCP scaffold has no Expo app, so the Expo flags have nothing to act on.
  if (mcp && (expo || bundleId || expoAccount || expoPlatform)) {
    errors.push(
      "--expo, --bundle-id, --expo-account and --expo-platform cannot be used with --mcp"
    );
  }

  return {
    appName,
    bundleId,
    description: values.get("--description"),
    displayName,
    errors,
    expo,
    expoAccount,
    expoPlatforms: expoFlags.platforms,
    mcp,
    mcpServerUrl: values.get("--mcp-server-url"),
    minimal,
    noInstall,
    yes,
  };
};

export const writeScaffold = (args: WriteScaffoldArgs): WriteScaffoldResult => {
  const {error: pathError, targetPath} = resolveScaffoldTarget({
    appName: args.appName,
    parentDir: args.parentDir,
  });

  if (pathError) {
    return {
      error: pathError,
      exitCode: 1,
      nextSteps: [],
      success: false,
      targetPath,
    };
  }

  if (!isTargetEmptyEnough(targetPath)) {
    return {
      error: `Target directory is not empty: ${targetPath}`,
      exitCode: 1,
      nextSteps: [],
      success: false,
      targetPath,
    };
  }

  const sharedArgs = {
    appDisplayName: args.appDisplayName,
    appName: args.appName,
    description: args.description,
    mcpServerUrl: args.mcpServerUrl,
  };
  const files = args.mcp
    ? generateMcpServerFiles(sharedArgs)
    : generateAllFiles({...sharedArgs, bundleId: args.bundleId, minimal: args.minimal});

  for (const file of files) {
    const filePath = resolve(targetPath, file.path);
    mkdirSync(dirname(filePath), {recursive: true});
    writeFileSync(filePath, file.content, "utf8");
  }

  return {
    exitCode: 0,
    nextSteps: args.mcp
      ? formatMcpNextSteps(targetPath)
      : formatDevNextSteps({appName: args.appName, installed: !args.noInstall}),
    success: true,
    targetPath,
  };
};
