import {randomBytes} from "node:crypto";
import packageJson from "../package.json" with {type: "json"};
import {renderTemplateDir, renderTemplateFile} from "./template.js";

/** Pinned so `npx -y` does not resolve a moving `@latest` target in generated MCP configs. */
export const PLAYWRIGHT_MCP_PACKAGE_VERSION = "0.0.76";

/** Bun-safe Mongo stack — caret ranges resolve to mongoose 9.10 / mongodb 7.6 / bson 7.3 and crash Bun. */
export const MONGOOSE_VERSION = "9.7.4";
export const MONGODB_VERSION = "7.2.0";
export const BSON_VERSION = "7.2.0";

export const PACKAGE_VERSION = packageJson.version;
/** Better Auth client + Expo plugin, pinned together; matches the root catalog's `better-auth`. */
export const BETTER_AUTH_VERSION = "^1.7.7";

/**
 * Regenerates `store/apiSdk.ts` (typed hooks for every non-synced route) from the running
 * backend's OpenAPI spec with the `@terreno/syncdb` codegen.
 */
export const API_SDK_SCRIPT =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: shell default expansion in a package.json script
  "terreno-syncdb-codegen --schema ${OPENAPI_URL:-http://localhost:4000/openapi.json} --api-out ./store/apiSdk.ts";

export interface BootstrapArgs {
  appName: string;
  appDisplayName: string;
  /** Reverse-DNS id written as the iOS bundle identifier and the Android package. */
  bundleId?: string;
  description?: string;
  mcpServerUrl?: string;
  /** Omit the `Todo` example: no Todo files, no synced collections, a welcome home tab. */
  minimal?: boolean;
}

const APP_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/** Whether the name is the kebab-case slug every generator and the CLI require. */
export const isValidAppName = (appName: string): boolean => APP_NAME_PATTERN.test(appName);

export interface GeneratedFile {
  path: string;
  content: string;
}

export const getFenceLanguage = (filePath: string): string => {
  if (filePath.endsWith(".json") || filePath.endsWith(".jsonc")) {
    return "json";
  }
  if (filePath.endsWith(".js")) {
    return "javascript";
  }
  if (filePath.endsWith(".yml") || filePath.endsWith(".yaml")) {
    return "yaml";
  }
  if (filePath.endsWith(".md")) {
    return "markdown";
  }
  return "typescript";
};

const DEFAULT_MCP_URL = "https://mcp.terreno.app";

const mcpUrlOf = (args: BootstrapArgs): string => args.mcpServerUrl || DEFAULT_MCP_URL;

const withMcpUrl = ({args, content}: {args: BootstrapArgs; content: string}): string =>
  content.split(DEFAULT_MCP_URL).join(mcpUrlOf(args));

/** A root template file with the caller's MCP server URL in place of the default one. */
const renderRootFile = ({args, path}: {args: BootstrapArgs; path: string}): string =>
  withMcpUrl({args, content: renderTemplateFile({args, path: `root/${path}`})});

export const generateEditorMcpConfig = (args: BootstrapArgs): string =>
  renderRootFile({args, path: ".mcp.json"});

const NO_ARGS: BootstrapArgs = {
  appDisplayName: "Terreno Template App",
  appName: "terreno-template-app",
};

export const generateRootGitignore = (): string =>
  renderTemplateFile({args: NO_ARGS, path: "root/.gitignore"});

export const generateRootDockerfile = (): string =>
  renderTemplateFile({args: NO_ARGS, path: "root/Dockerfile"});

export const generateRootDockerignore = (): string =>
  renderTemplateFile({args: NO_ARGS, path: "root/.dockerignore"});

export const generateBackendCiWorkflow = (args: BootstrapArgs): string =>
  renderTemplateFile({args, path: "root/.github/workflows/backend-ci.yml"});

// Pier app names are 2-20 characters of a-z, 0-9 and -, and cannot end with a dash.
const pierAppName = (appName: string): string => {
  const trimmed = appName.slice(0, 20).replace(/-+$/, "");
  return trimmed.length >= 2 ? trimmed : `${trimmed}-app`;
};

const renderPierToml = (args: BootstrapArgs): string =>
  renderTemplateFile({
    args,
    path: "root/pier.toml",
    transform: (text) =>
      text.replace(
        'app = "terreno-template-app"',
        () => `app = ${JSON.stringify(pierAppName(args.appName))}`
      ),
  });

/** app.json with the iOS bundle identifier and Android package added when given. */
const renderAppJson = (args: BootstrapArgs): string =>
  renderTemplateFile({
    args,
    path: "frontend/app.json",
    transform: (text) => {
      if (!args.bundleId) {
        return text;
      }
      const {expo} = JSON.parse(text) as {expo: Record<string, unknown> & {ios: object}};
      const next = {
        ...expo,
        android: {package: args.bundleId},
        ios: {...expo.ios, bundleIdentifier: args.bundleId},
      };
      return JSON.stringify({expo: next}, null, 2);
    },
  });

export const generateAllFiles = (args: BootstrapArgs): GeneratedFile[] => {
  const rootFiles = renderTemplateDir({args, dir: "root"}).map(({content, path}) => ({
    content: withMcpUrl({args, content}),
    path: path.slice("root/".length),
  }));
  const mcpConfig = rootFiles.find((file) => file.path === ".mcp.json");
  return [
    ...rootFiles.map((file) =>
      file.path === "pier.toml" ? {content: renderPierToml(args), path: file.path} : file
    ),
    {content: mcpConfig?.content ?? "", path: ".cursor/mcp.json"},
    ...renderTemplateDir({args, dir: "backend"}).map((file) =>
      file.path === "backend/.env"
        ? {
            ...file,
            content: file.content.replace(
              /^BETTER_AUTH_SECRET=.*$/m,
              `BETTER_AUTH_SECRET=${randomBytes(32).toString("hex")}`
            ),
          }
        : file
    ),
    ...renderTemplateDir({args, dir: "frontend"}).map((file) =>
      file.path === "frontend/app.json" ? {content: renderAppJson(args), path: file.path} : file
    ),
  ];
};
