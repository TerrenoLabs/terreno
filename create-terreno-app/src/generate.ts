import packageJson from "../package.json" with {type: "json"};
import {renderTemplateDir} from "./template.js";

/** Pinned so `npx -y` does not resolve a moving `@latest` target in generated MCP configs. */
export const PLAYWRIGHT_MCP_PACKAGE_VERSION = "0.0.76";

/** Bun-safe Mongo stack — caret ranges resolve to mongoose 9.10 / mongodb 7.6 / bson 7.3 and crash Bun. */
export const MONGOOSE_VERSION = "9.7.4";
export const MONGODB_VERSION = "7.2.0";
export const BSON_VERSION = "7.2.0";

export const PACKAGE_VERSION = packageJson.version;
const TERRENO_DEP_VERSION = `^${PACKAGE_VERSION}`;

/** Better Auth client + Expo plugin, pinned together (the monorepo overrides both to 1.6.25). */
export const BETTER_AUTH_VERSION = "^1.6.25";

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
}

const APP_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/** Whether the name is the kebab-case slug every generator and the CLI require. */
export const isValidAppName = (appName: string): boolean => APP_NAME_PATTERN.test(appName);

export interface GeneratedFile {
  path: string;
  content: string;
}

const generateCursorRules = (args: BootstrapArgs): string => {
  const {appDisplayName} = args;
  return `# ${appDisplayName}

A full-stack application built with the Terreno framework.

## Project Structure

- **frontend/** - Expo/React Native frontend using @terreno/ui and @terreno/syncdb (data, request client, generated API hooks, Better Auth session)
- **backend/** - Express/Mongoose backend using @terreno/api

## Development

Uses [Bun](https://bun.sh/) as the package manager.

\`\`\`bash
# Backend
cd backend && bun run dev    # Start backend on port 4000

# Frontend
cd frontend && bun run web   # Start web frontend
cd frontend && bun run sdk   # Regenerate store/apiSdk.ts after backend changes
\`\`\`

## Code Style

### TypeScript/JavaScript
- Use ES module syntax and TypeScript for all code
- Prefer interfaces over types; avoid enums, use maps
- Prefer const arrow functions over \`function\` keyword
- Use descriptive variable names with auxiliary verbs (e.g., \`isLoading\`)
- Favor named exports
- Use the RORO pattern (Receive an Object, Return an Object)

### Dates and Time
- Always use Luxon instead of Date or dayjs

### Error Handling
- Check error conditions at start of functions and return early
- Limit nested if statements
- Use multiline syntax with curly braces for all conditionals

### React Best Practices
- Use functional components with \`React.FC\` type
- Add explanatory comment above each \`useEffect\`
- Wrap callbacks in \`useCallback\`
- Use React context, local state, or \`useStoredState\` for app state (no Redux)

### Backend Conventions
- Use \`modelRouter\` for CRUD endpoints
- Use \`APIError\` for error responses
- Use \`logger.info/warn/error/debug\` for logging
- Use \`Model.findExactlyOne\` or \`Model.findOneOrNone\` (not \`Model.findOne\`)

### Frontend Conventions
- Use \`@terreno/syncdb/react\` hooks (\`useQuery\`, \`useMutate\`) for synced collection CRUD
- Use generated hooks from \`@/store/apiSdk\` (\`useGetAuthMeQuery\`, \`usePatchAuthMeMutation\`, ...) for non-synced routes only
- Read the session with \`useSession()\` from \`@terreno/syncdb/auth\` (\`userId\`, \`isLoading\`, \`logout\`, \`refresh\`)
- Use @terreno/ui components (Box, Page, Button, TextField, etc.)
- Never modify \`apiSdk.ts\` manually - regenerate with \`bun run sdk\`

## AI Assistance

This project uses Terreno MCP for docs, codegen, **and runtime debugging**.

- **Hosted \`terreno\`**: search docs, generate models/routes/screens, validate schemas.
- **Local \`terreno-local\`**: read merged logs, query Mongo, inspect client/SyncDB state, drive web
  (\`browser\`) and native (\`navigate\`) — **standard path for bugs and verification**.

Before fixing a bug: run the dev stack, enable \`terreno-local\`, follow the **debug-with-mcp**
skill (or \`docs/how-to/debug-with-mcp.md\`). Set \`TERRENO_MCP_EVAL=1\` on the MCP server only
when you need state-changing tools (\`navigate\`, \`syncdb_action\`, storage writes, etc.).

Use the MCP tools and prompts for:
- Generating new models and routes
- Creating screens and forms
- Following Terreno patterns and best practices
- Observing logs and client state instead of pasting stack traces into chat
`;
};

export const generateEditorMcpConfig = (args: BootstrapArgs): string => {
  const mcpUrl = args.mcpServerUrl || "https://mcp.terreno.app";
  return JSON.stringify(
    {
      mcpServers: {
        expo: {
          type: "http",
          url: "https://mcp.expo.dev/mcp",
        },
        playwright: {
          args: ["-y", `@playwright/mcp@${PLAYWRIGHT_MCP_PACKAGE_VERSION}`],
          command: "npx",
        },
        terreno: {
          type: "http",
          url: `${mcpUrl}/mcp`,
        },
        // Generated apps do not depend on @terreno/mcp, and no npm package is named
        // `terreno-mcp-local`, so bunx must be told which package provides the bin.
        "terreno-local": {
          args: ["-p", "@terreno/mcp", "terreno-mcp-local"],
          command: "bunx",
        },
      },
    },
    null,
    2
  );
};

export const generateRootGitignore = (): string => {
  return [
    "# Dependencies",
    "node_modules/",
    "",
    "# Local env (use .env.example as a template)",
    "backend/.env",
    "frontend/.env",
    "",
    "# Local Terreno dev logs (winston JSONL + optional browser fallback)",
    ".terreno/",
    "",
    "# Build outputs",
    "dist/",
    "build/",
    "",
    "# OS",
    ".DS_Store",
    "",
  ].join("\n");
};

const DEPLOYMENT_BASELINE_DOC =
  "https://github.com/TerrenoLabs/terreno/blob/master/docs/explanation/deployment-baseline.md";
const DEPLOY_BACKEND_CLOUD_RUN_DOC =
  "https://github.com/TerrenoLabs/terreno/blob/master/docs/how-to/deploy-backend-to-cloud-run.md";
const BUILD_FOR_WEB_DOC =
  "https://github.com/TerrenoLabs/terreno/blob/master/docs/how-to/build-for-web.md";
const SET_UP_TERRENO_MCP_DOC =
  "https://github.com/TerrenoLabs/terreno/blob/master/docs/how-to/set-up-terreno-mcp.md";

const generateRootReadme = (args: BootstrapArgs): string => {
  const {appDisplayName, appName} = args;
  const dbName = appName.replace(/-/g, "_");
  return `# ${appDisplayName}

Full-stack Terreno app generated by [\`create-terreno-app\`](https://www.npmjs.com/package/create-terreno-app).

## Project structure

- **backend/** — Express/Mongoose API (\`@terreno/api\`, Better Auth, admin, sync)
- **frontend/** — Expo universal app (\`@terreno/ui\`, \`@terreno/syncdb\`)

## Local development

1. **MongoDB replica set** (required for sync/realtime). For local dev, run a single-node replica set and point \`MONGO_URI\` at it. See the [deployment baseline](${DEPLOYMENT_BASELINE_DOC}).

2. **Install dependencies**

\`\`\`bash
cd backend && bun install
cd ../frontend && bun install
\`\`\`

3. **Configure env** — copy \`backend/.env.example\` and \`frontend/.env.example\` to \`.env\` (or use the generated, gitignored local defaults in \`backend/.env\` / \`frontend/.env\`).

4. **Seed login users**

\`\`\`bash
cd backend && bun run seed
\`\`\`

Creates \`test@example.com\` and \`admin@example.com\` (password \`testpassword123\`).

5. **Start the stack**

\`\`\`bash
# Terminal 1 — API (default port 4000)
cd backend && bun run dev

# Terminal 2 — web UI (port 8082)
cd frontend && bun run web
\`\`\`

After backend route changes, regenerate the typed API hooks in \`frontend/store/apiSdk.ts\` (the backend must be running):

\`\`\`bash
cd frontend && bun run sdk
\`\`\`

## AI-assisted development

\`.cursor/mcp.json\` and \`.mcp.json\` connect your editor to the hosted Terreno MCP and \`terreno-mcp-local\` (logs, last error, client state, database); see [Set up Terreno MCP](${SET_UP_TERRENO_MCP_DOC}).

## Deploy

Read the [deployment baseline](${DEPLOYMENT_BASELINE_DOC}) first (MongoDB replica set, auth secrets, \`EXPO_PUBLIC_*\` at build time, \`/health\`, and more).

### Backend (Docker / Cloud Run)

This repo includes a **consumer** \`Dockerfile\` at the project root. It builds only \`backend/\` — not the Terreno monorepo.

\`\`\`bash
docker build -t ${appName}-backend .
docker run --rm -p 8080:8080 \\
  -e MONGO_URI='mongodb+srv://...' \\
  -e BETTER_AUTH_SECRET='...' \\
  -e BETTER_AUTH_URL='https://api.example.com' \\
  ${appName}-backend
\`\`\`

Cloud Run and other platforms set \`PORT\`; the server listens on that port and exposes \`GET /health\`.

Step-by-step GCP deploy: [Deploy backend to Cloud Run](${DEPLOY_BACKEND_CLOUD_RUN_DOC}).

### Frontend (static web)

Set \`EXPO_PUBLIC_API_URL\` **before** export — it is inlined into the bundle at build time:

\`\`\`bash
cd frontend
EXPO_PUBLIC_API_URL=https://api.example.com bun expo export --platform web
\`\`\`

Full walkthrough: [Build for web](${BUILD_FOR_WEB_DOC}).

## Default local database name

\`MONGO_URI\` defaults to \`mongodb://127.0.0.1:27017/${dbName}?replicaSet=rs0\` in \`backend/.env\`.
`;
};

export const generateRootDockerfile = (): string => {
  return `# Consumer Terreno backend image — builds backend/ only (not the Terreno monorepo).
# Pin 1.4.4 so the image includes the patched Brotli decoder (CVE-2026-111497).
# Floating oven/bun:1 can resolve to an affected release.
FROM oven/bun:1.4.4-slim AS builder
WORKDIR /app

COPY backend/package.json ./
RUN bun install

COPY backend/ ./

FROM oven/bun:1.4.4-slim
WORKDIR /app

RUN apt-get update \\
  && apt-get install -y --no-install-recommends curl \\
  && rm -rf /var/lib/apt/lists/* \\
  && useradd -r -u 1001 appuser

COPY --from=builder /app/ ./

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \\
  CMD curl -fsS "http://127.0.0.1:\${PORT}/health" | grep -q '"healthy":true' || exit 1

RUN chown -R appuser:appuser /app
USER appuser

CMD ["bun", "run", "start"]
`;
};

export const generateRootDockerignore = (): string => {
  return [
    ".git",
    ".gitignore",
    "**/node_modules",
    "**/dist",
    "backend/.env",
    "frontend/.env",
    "",
  ].join("\n");
};

const generateClaudeMd = (args: BootstrapArgs): string => {
  const {appDisplayName} = args;
  return `# ${appDisplayName}

A full-stack application built with the Terreno framework.

## Project Structure

- **frontend/** - Expo/React Native frontend
- **backend/** - Express/Mongoose backend

## Development

\`\`\`bash
# Install dependencies
cd backend && bun install
cd frontend && bun install

# Start backend (port 4000)
cd backend && bun run dev

# Start frontend (port 8082)
cd frontend && bun run web

# Regenerate frontend/store/apiSdk.ts after backend changes (backend running)
cd frontend && bun run sdk
\`\`\`

## Adding Features

1. Create model in \`backend/src/models/\`
2. Create route in \`backend/src/api/\`
3. Register route in \`backend/src/server.ts\`
4. Regenerate API hooks: \`cd frontend && bun run sdk\` (writes \`store/apiSdk.ts\`)
5. Create screens in \`frontend/app/\`

## Code Style

- Use TypeScript with ES modules
- Use Luxon for dates
- Prefer const arrow functions
- Named exports preferred
- Use interfaces over types
`;
};

const generateFrontendErrorTracking = (): string => {
  return `import {initErrorTracking} from "@terreno/syncdb/errorTracking";

// Starts Sentry or GlitchTip when a DSN is configured: on web from /pier-config.js (pier.toml
// public_env), then EXPO_PUBLIC_SENTRY_DSN; on native from EXPO_PUBLIC_SENTRY_DSN. Native also
// needs @sentry/react-native installed. Without a DSN this does nothing.
initErrorTracking();
`;
};

const generatePierToml = (args: BootstrapArgs): string => {
  const {appName} = args;
  // Pier app names are 2-20 characters of a-z, 0-9 and -, and cannot end with a dash.
  const trimmed = appName.slice(0, 20).replace(/-+$/, "");
  const pierApp = trimmed.length >= 2 ? trimmed : `${trimmed}-app`;
  return `# Pier manifest (https://github.com/joshgachnang/pier). Replace the example hostnames with
# domains in your Pier's Cloudflare account, then deploy with Pier's deploy tool.
app = ${JSON.stringify(pierApp)}
domains = { production = ["${appName}.example.com"], staging = ["staging.${appName}.example.com"] }

[services.api]
root = "backend"
kind = "bundle"
build = "bun build src/index.ts --target bun --outdir dist"
run = "dist/index.js"
health = "/health"
memory = "512M"
# SENTRY_DSN is a backend secret: set it with Pier's env_set, not here.
# This is one bundled file, so Sentry's automatic Express and Mongoose patching may not apply;
# captured exceptions and the API error middleware still report. See docs/how-to/error-tracking.md.

[static.web]
root = "frontend"
# @terreno/syncdb reads the API URL at build time, so it is set here. Use your API hostname.
build = "EXPO_PUBLIC_API_URL=https://api.${appName}.example.com bunx expo export --platform web"
output = "dist"
clean_urls = true
rewrites = [{ source = "/(.*)", destination = "/+not-found.html" }]
# Public values the web app reads at runtime from /pier-config.js. A web DSN is public by design.
# Fill in each environment's DSN; blank means error tracking is off for that environment.
public_env = { staging = { EXPO_PUBLIC_SENTRY_DSN = "" }, production = { EXPO_PUBLIC_SENTRY_DSN = "" } }

[database]
mongo = true
`;
};

// Frontend file generators
const generateFrontendPackageJson = (args: BootstrapArgs): string => {
  const {appName} = args;
  return JSON.stringify(
    {
      dependencies: {
        "@better-auth/expo": BETTER_AUTH_VERSION,
        "@better-auth/passkey": BETTER_AUTH_VERSION,
        "@expo/vector-icons": "^15.1.1",
        "@modelcontextprotocol/client": "^2.0.0",
        "@react-native-async-storage/async-storage": "2.2.0",
        "@sentry/react": "^10.29.0",
        "@terreno/admin-frontend": TERRENO_DEP_VERSION,
        "@terreno/syncdb": TERRENO_DEP_VERSION,
        "@terreno/ui": TERRENO_DEP_VERSION,
        "better-auth": BETTER_AUTH_VERSION,
        expo: "~58.0.14",
        "expo-constants": "~58.0.12",
        "expo-network": "~58.0.3",
        "expo-router": "~58.0.23",
        "expo-secure-store": "~58.0.2",
        "expo-sqlite": "~58.0.13",
        lodash: "^4.18.1",
        luxon: "^3.7.2",
        react: "19.3.0",
        "react-dom": "19.3.0",
        "react-native": "0.88.0",
        "react-native-reanimated": "4.7.1",
      },
      devDependencies: {
        "@biomejs/biome": "^2.3.6",
        "@playwright/test": "^1.58.2",
        "@types/bun": "^1.4.0",
        "@types/lodash": "^4.17.17",
        "@types/luxon": "^3.7.1",
        "@types/react": "~19.3.0",
        typescript: "~6.0.3",
      },
      main: "expo-router/entry",
      name: `@${appName}/frontend`,
      private: true,
      scripts: {
        android: "EXPO_UNSTABLE_MCP_SERVER=1 bun expo start --android --port 8082",
        "api-sdk": API_SDK_SCRIPT,
        compile: "tsc",
        ios: "EXPO_UNSTABLE_MCP_SERVER=1 bun expo start --ios --port 8082",
        lint: "bun biome check .",
        "lint:fix": "bun biome check --write .",
        "lint:unsafefix": "biome check --write . --unsafe",
        sdk: "bun run api-sdk",
        start: "EXPO_UNSTABLE_MCP_SERVER=1 bun expo start --port 8082",
        test: "bun test",
        web: "EXPO_UNSTABLE_MCP_SERVER=1 bun expo start --web --port 8082",
      },
      version: "1.0.0",
    },
    null,
    2
  );
};

const generateFrontendAppJson = (args: BootstrapArgs): string => {
  const {appDisplayName, appName, bundleId} = args;
  return JSON.stringify(
    {
      // No icon/splash/favicon keys: Expo falls back to its built-in defaults, so a freshly
      // generated app bundles without any binary assets. Add your own branding later and
      // point `icon`, `android.adaptiveIcon`, `splash`, and `web.favicon` at those files.
      expo: {
        experiments: {
          typedRoutes: true,
        },
        ...(bundleId ? {android: {package: bundleId}} : {}),
        ios: {
          ...(bundleId ? {bundleIdentifier: bundleId} : {}),
          supportsTablet: true,
        },
        name: appDisplayName,
        orientation: "portrait",
        plugins: ["expo-router"],
        scheme: appName,
        slug: appName,
        userInterfaceStyle: "automatic",
        version: "1.0.0",
        web: {
          bundler: "metro",
          output: "static",
        },
      },
    },
    null,
    2
  );
};

const generateFrontendEasJson = (): string => {
  // Build profiles for EAS Build. `appVersionSource: remote` lets EAS own the build number,
  // which `autoIncrement` then bumps on every production build.
  return JSON.stringify(
    {
      build: {
        development: {
          developmentClient: true,
          distribution: "internal",
        },
        preview: {
          distribution: "internal",
        },
        production: {
          autoIncrement: true,
        },
      },
      cli: {
        appVersionSource: "remote",
        version: ">= 27.0.0",
      },
      submit: {
        production: {},
      },
    },
    null,
    2
  );
};

const generateFrontendTsConfig = (): string => {
  // No `baseUrl`: it is deprecated as of TypeScript 6 and makes `tsc` abort with TS5101
  // before checking a single file. `paths` entries are relative to this tsconfig instead.
  // Module, target, JSX, and lib settings come from `expo/tsconfig.base`.
  return JSON.stringify(
    {
      compilerOptions: {
        paths: {
          "@/*": ["./*"],
          "@components/*": ["./components/*"],
          "@store/*": ["./store/*"],
          "@utils": ["./utils/index"],
          "@utils/*": ["./utils/*"],
        },
        strict: true,
        types: ["bun", "react-native", "@types/react"],
      },
      extends: "expo/tsconfig.base",
      include: ["**/*.ts", "**/*.tsx", ".expo/types/**/*.ts", "expo-env.d.ts"],
    },
    null,
    2
  );
};

const generateFrontendMetroConfig = (): string => {
  return `const {getDefaultConfig} = require("expo/metro-config");
const path = require("path");

const config = getDefaultConfig(__dirname);

const defaultResolveRequest = config.resolver.resolveRequest;

config.resolver.resolveRequest = (context, moduleName, platform) => {
  // @terreno/admin-frontend imports jspdf for its consent-PDF export. jspdf's CommonJS and
  // Node builds wrap an AMD-style \`require(["html2canvas"], cb)\` call that Metro's static
  // transform cannot parse, which fails the whole bundle — including Expo Router's static
  // web render, which resolves under a "node" condition and would otherwise pick
  // jspdf.node.min.js. Pin every jspdf request to the ESM browser build on web, and drop it
  // on native, where PDF export is unavailable and jspdf's browser/Node APIs are missing.
  if (moduleName === "jspdf" || moduleName.startsWith("jspdf/dist/jspdf.node")) {
    if (platform !== "web") {
      return {type: "empty"};
    }
    try {
      const jspdfDir = path.dirname(require.resolve("jspdf/package.json", {paths: [__dirname]}));
      return {
        filePath: path.join(jspdfDir, "dist", "jspdf.es.min.js"),
        type: "sourceFile",
      };
    } catch {
      // jspdf is not installed — let Metro report the failure itself.
    }
  }

  // @sentry/react-native is not installed in this scaffold, and @terreno/syncdb/errorTracking
  // imports it on native. An empty module makes the helper report "no SDK" instead of failing
  // the bundle. To report from iOS and Android, install it and delete this branch.
  if (moduleName === "@sentry/react-native" || moduleName.startsWith("@sentry/react-native/")) {
    return {type: "empty"};
  }

  return defaultResolveRequest
    ? defaultResolveRequest(context, moduleName, platform)
    : context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
`;
};

const generateFrontendBiomeJsonc = (): string => {
  return `{
  "$schema": "./node_modules/@biomejs/biome/configuration_schema.json",
  "assist": {
    "actions": {
      "source": {
        "organizeImports": "on",
        "useSortedAttributes": "on",
        "useSortedKeys": "on"
      }
    },
    "enabled": true
  },
  "files": {
    "includes": [
      "package.json",
      "app/**/*.ts",
      "app/**/*.tsx",
      "components/**/*.ts",
      "components/**/*.tsx",
      "store/**/*.ts",
      "store/**/*.tsx",
      "utils/**/*.ts",
      "utils/**/*.tsx",
      "constants/**/*.ts",
      "scripts/**/*.ts",
      "!!**/node_modules",
      "!!**/dist",
      "!!**/build",
      "!!**/coverage",
      "!!**/.expo",
      "!!**/.next",
      "!!**/generated",
      "!!**/.git"
    ]
  },
  "formatter": {
    "enabled": true,
    "indentStyle": "space",
    "indentWidth": 2,
    "lineWidth": 100
  },
  "javascript": {
    "formatter": {
      "arrowParentheses": "always",
      "bracketSpacing": false,
      "jsxQuoteStyle": "double",
      "quoteStyle": "double",
      "semicolons": "always",
      "trailingCommas": "es5"
    },
    // TODO: Remove once we don't need to import React from 'react' in our JSX files.
    "jsxRuntime": "reactClassic"
  },
  "linter": {
    "enabled": true,
    "rules": {
      "nursery": {
        "noFloatingPromises": "error",
        "noMisusedPromises": "error",
        "useExhaustiveSwitchCases": "error"
      },
      "recommended": true,
      "suspicious": {
        "noConsole": {
          "level": "error",
          "options": {
            "allow": ["assert", "debug", "error", "info", "warn"]
          }
        },
        "noExplicitAny": "off",
        "noImplicitAnyLet": "off"
      }
    }
  },
  "vcs": {
    "clientKind": "git",
    "defaultBranch": "master",
    "enabled": true
  }
}
`;
};

const generateFrontendApiClient = (): string => {
  return `/**
 * Request client for every non-synced backend route (\`/auth/me\`, modelRouter actions, admin).
 * Synced collections go through \`syncDb\` instead. Generated hooks in \`store/apiSdk.ts\` use the
 * client that \`ApiClientProvider\` (in \`app/_layout.tsx\`) puts in context.
 */
import {type ApiClient, createApiClient} from "@terreno/syncdb/api";
import {appHeaders, baseUrl} from "@terreno/syncdb/config";
import {authProvider} from "@/store/syncdb";

/** Failures callers already handle (signed out, missing rows) are not worth a warning. */
const QUIET_STATUSES = new Set([401, 404]);

export const apiClient: ApiClient = createApiClient({
  authProvider,
  baseUrl,
  credentials: "include",
  headers: appHeaders,
  onError: (error, args): void => {
    if (QUIET_STATUSES.has(error.status)) {
      return;
    }
    console.warn(\`\${args.method ?? "GET"} \${args.url} failed: \${error.message}\`);
  },
});

/** Bearer header for \`@terreno/admin-frontend\`'s \`AdminProvider\` fetch client. */
export const getAdminAuthHeaders = async (): Promise<Record<string, string>> => {
  const token = await authProvider.getToken();
  if (!token) {
    return {};
  }
  return {Authorization: \`Bearer \${token}\`};
};
`;
};

/**
 * Starter `store/apiSdk.ts`: the `/auth/me` hooks the profile screen uses, in the exact shape
 * `terreno-syncdb-codegen --api-out` emits. `bun run sdk` replaces it with hooks for every
 * non-synced route the running backend serves.
 */
const generateFrontendApiSdk = (): string => {
  return `// GENERATED by @terreno/syncdb (terreno-syncdb-codegen --api-out). Do not edit.
// Typed request hooks for every non-synced @terreno/api route. Synced collections use the
// collection hooks from the sync SDK instead. Run \`bun run sdk\` with the backend running to
// regenerate this file from its OpenAPI spec.
// biome-ignore-all lint/suspicious/noConfusingVoidType: no-argument operations type their argument as void so callers can omit it

import type {ApiRequestArgs} from "@terreno/syncdb/api";
import {
  type UseApiMutationOptions,
  type UseApiMutationResult,
  type UseApiQueryOptions,
  type UseApiQueryResult,
  type UseLazyApiQueryOptions,
  type UseLazyApiQueryResult,
  useApiMutation,
  useApiQuery,
  useLazyApiQuery,
} from "@terreno/syncdb/react";

type ApiSdkQueryOptions<T> = Omit<UseApiQueryOptions<T, T>, "providesTags" | "transformResponse">;
type ApiSdkLazyOptions<T> = Omit<UseLazyApiQueryOptions<T, never>, "providesTags" | "toRequest">;

export type GetAuthMeArgs = void;

export type GetAuthMeRes = {
  admin?: boolean;
  email: string;
  name?: string;
  _id: string;
  id: string;
  created?: string;
  updated?: string;
};

export const getAuthMeRequest = (): ApiRequestArgs => ({
  method: "GET",
  url: \`/auth/me\`,
});

/** Get the current user */
export const useGetAuthMeQuery = (
  _arg?: GetAuthMeArgs,
  options: ApiSdkQueryOptions<GetAuthMeRes> = {}
): UseApiQueryResult<GetAuthMeRes> =>
  useApiQuery<GetAuthMeRes>(getAuthMeRequest(), {...options, providesTags: ["auth"]});

export const useLazyGetAuthMeQuery = (
  options: ApiSdkLazyOptions<GetAuthMeRes> = {}
): UseLazyApiQueryResult<GetAuthMeRes, GetAuthMeArgs> =>
  useLazyApiQuery<GetAuthMeRes, GetAuthMeArgs>({
    ...options,
    providesTags: ["auth"],
    toRequest: (): ApiRequestArgs => getAuthMeRequest(),
  });

export type PatchAuthMeArgs = {
  currentPassword?: string;
  email?: string;
  name?: string;
};

export type PatchAuthMeRes = GetAuthMeRes;

export const patchAuthMeRequest = (arg: PatchAuthMeArgs): ApiRequestArgs => ({
  body: arg,
  method: "PATCH",
  url: \`/auth/me\`,
});

/** Update the current user */
export const usePatchAuthMeMutation = (
  options: UseApiMutationOptions<PatchAuthMeArgs, PatchAuthMeRes> = {}
): UseApiMutationResult<PatchAuthMeArgs, PatchAuthMeRes> =>
  useApiMutation<PatchAuthMeArgs, PatchAuthMeRes>(patchAuthMeRequest, {
    invalidatesTags: ["auth"],
    ...options,
  });
`;
};

const generateFrontendRootLayout = (_args: BootstrapArgs): string => {
  return `import "@/lib/errorTracking";
import {SessionProvider, useSession} from "@terreno/syncdb/auth";
import {baseUrl} from "@terreno/syncdb/config";
import {ApiClientProvider, SyncDbProvider} from "@terreno/syncdb/react";
import {Spinner, TerrenoProvider} from "@terreno/ui";
import {Stack} from "expo-router";
import {DefaultTheme, ThemeProvider} from "expo-router/react-navigation";
import type React from "react";
import {useEffect} from "react";
import "react-native-reanimated";
import {registerTerrenoDevStorage} from "@terreno/syncdb";
import {installDevConsoleLogger} from "@terreno/syncdb/app";
import {betterAuthClient} from "@/lib/betterAuth";
import {apiClient} from "@/store/apiClient";
import {setSyncDbReady, syncDb} from "@/store/syncdb";

// Dev-only: forwards console errors/warnings and uncaught errors to the backend's
// POST /__terreno/browser-logs so terreno-mcp-local \`read_logs\` / \`last_error\` can read them.
// No-op outside __DEV__.
installDevConsoleLogger({baseUrl});
registerTerrenoDevStorage({asyncStorage: true});

export {ErrorBoundary} from "expo-router";

export const unstable_settings = {
  initialRouteName: "(tabs)",
};

// Logging out signs syncDb out (stop + wipe) and drops cached API responses so the next
// user never sees the previous user's data.
const SYNC_DBS = [syncDb];

// TerrenoProvider loads the Nunito/Titillium Web families @terreno/ui renders with, so this
// app ships no font assets of its own. Add \`useFonts\` here only for extra custom faces.
// SessionProvider owns the Better Auth session (\`useSession()\`); ApiClientProvider gives the
// generated hooks in store/apiSdk.ts their request client. No Redux store.
export default function RootLayout(): React.ReactElement {
  return (
    <TerrenoProvider openAPISpecUrl={\`\${baseUrl}/openapi.json\`}>
      <ApiClientProvider client={apiClient}>
        <SessionProvider
          authClient={betterAuthClient}
          onLogout={apiClient.reset}
          syncDbs={SYNC_DBS}
        >
          <RootLayoutNav />
        </SessionProvider>
      </ApiClientProvider>
    </TerrenoProvider>
  );
}

function RootLayoutNav(): React.ReactElement {
  const {userId, isLoading: isAuthLoading} = useSession();

  // Start syncdb after login; stop on logout or user switch.
  useEffect(() => {
    if (!userId) {
      setSyncDbReady(false);
      return;
    }
    let stopped = false;
    void syncDb
      .start()
      .then(() => {
        if (!stopped) {
          setSyncDbReady(true);
        }
      })
      .catch((startError: unknown) => {
        console.error("[syncdb] start failed", startError);
        setSyncDbReady(false);
      });
    return () => {
      stopped = true;
      setSyncDbReady(false);
      void syncDb.stop();
    };
  }, [userId]);

  if (isAuthLoading) {
    return <Spinner />;
  }

  return (
    <SyncDbProvider client={syncDb}>
      <ThemeProvider value={DefaultTheme}>
        {/* Stack.Protected is the supported way to gate routes on auth state. Rendering
            Stack.Screen children behind a raw conditional (or a fragment) crashes the
            navigator, because Stack reads its screen config off the child elements. */}
        <Stack>
          <Stack.Protected guard={!userId}>
            <Stack.Screen name="login" options={{headerShown: false}} />
            <Stack.Screen name="signup" options={{headerShown: false}} />
          </Stack.Protected>
          <Stack.Protected guard={Boolean(userId)}>
            <Stack.Screen name="(tabs)" options={{headerShown: false}} />
            <Stack.Screen name="settings/security" options={{title: "Security"}} />
          </Stack.Protected>
        </Stack>
      </ThemeProvider>
    </SyncDbProvider>
  );
}
`;
};

const generateFrontendLogin = (): string => {
  return `import {TerrenoLoginScreen, useSession} from "@terreno/syncdb/auth";
import {useLocalSearchParams, useRouter} from "expo-router";
import type React from "react";
import {useCallback} from "react";
import {betterAuthClient, rememberedAccounts} from "@/lib/betterAuth";

/**
 * Renders only the sign-in methods the server's /terreno/methods turns on. A social sign-in
 * returns here (callbackURL), and a failed one brings back ?error=, which the screen maps to
 * guidance without showing the URL's text.
 */
const Login: React.FC = () => {
  const router = useRouter();
  const {refresh} = useSession();
  const {error} = useLocalSearchParams<{error?: string}>();

  const handleSignedIn = useCallback(async (): Promise<void> => {
    // Resolve the new session now instead of waiting for the next session push.
    await refresh();
    router.replace("/(tabs)");
  }, [refresh, router]);

  const handleSignUpPress = useCallback((): void => {
    router.push("/signup");
  }, [router]);

  return (
    <TerrenoLoginScreen
      callbackURL="/login"
      client={betterAuthClient}
      error={error}
      onSignedIn={handleSignedIn}
      onSignUpPress={handleSignUpPress}
      rememberedAccounts={rememberedAccounts}
      rememberIdentity={false}
      title="Welcome"
      trustDeviceDays={30}
    />
  );
};

export default Login;
`;
};

const generateFrontendSettingsSecurity = (): string => {
  return `import {TerrenoAccountSecurityScreen} from "@terreno/syncdb/auth";
import {useLocalSearchParams} from "expo-router";
import type React from "react";
import {betterAuthClient} from "@/lib/betterAuth";

/**
 * Linked accounts, password, passkeys, two-factor and sessions for the signed-in user. Each card
 * shows only when the server turns its feature on.
 */
const SecurityScreen: React.FC = () => {
  const {error} = useLocalSearchParams<{error?: string}>();
  return (
    <TerrenoAccountSecurityScreen
      callbackURL="/settings/security"
      client={betterAuthClient}
      linkError={error}
      testID="security-screen"
    />
  );
};

export default SecurityScreen;
`;
};

const generateFrontendSignup = (): string => {
  return `import {useSession} from "@terreno/syncdb/auth";
import {SignUpScreen, simplePasswordRequirements} from "@terreno/ui";
import {useRouter} from "expo-router";
import type React from "react";
import {useCallback, useState} from "react";
import {betterAuthClient} from "@/lib/betterAuth";

const SignUp: React.FC = () => {
  const router = useRouter();
  const {refresh} = useSession();
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = useCallback(
    async (values: Record<string, string>): Promise<void> => {
      const {email, password, name} = values;
      setErrorMessage(undefined);
      setIsSubmitting(true);
      try {
        const result = await betterAuthClient.signUp.email({email, name, password});
        if (result.error) {
          setErrorMessage(result.error.message ?? "Sign up failed.");
          return;
        }
        // Resolve the new session now instead of waiting for the next session push.
        await refresh();
        router.replace("/(tabs)");
      } catch {
        setErrorMessage("Sign up failed. Please try again.");
      } finally {
        setIsSubmitting(false);
      }
    },
    [refresh, router]
  );

  return (
    <SignUpScreen
      error={errorMessage}
      fields={[
        {label: "Name", name: "name", required: true, type: "text"},
        {autoComplete: "email", label: "Email", name: "email", required: true, type: "email"},
        {label: "Password", name: "password", required: true, type: "password"},
      ]}
      loading={isSubmitting}
      onLoginPress={() => router.back()}
      onSubmit={handleSubmit}
      passwordRequirements={simplePasswordRequirements}
    />
  );
};

export default SignUp;
`;
};

const generateFrontendTabsLayout = (): string => {
  return `import FontAwesome from "@expo/vector-icons/FontAwesome";
import {useTheme} from "@terreno/ui";
import {Tabs} from "expo-router";
import type React from "react";
import type {ColorValue} from "react-native";

type IconColor = React.ComponentProps<typeof FontAwesome>["color"];

const TabBarIcon: React.FC<{
  name: React.ComponentProps<typeof FontAwesome>["name"];
  color: ColorValue;
}> = ({name, color}) => {
  // React Native 0.88's ColorValue also admits number and null; tab tints are theme strings.
  return (
    <FontAwesome color={color as IconColor} name={name} size={24} style={{marginBottom: -3}} />
  );
};

const TabLayout: React.FC = () => {
  const {theme} = useTheme();

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: theme.surface.primary,
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          tabBarIcon: ({color}) => <TabBarIcon color={color} name="home" />,
          title: "Home",
        }}
      />
      <Tabs.Screen
        name="profile"
        options={{
          headerShown: false,
          tabBarIcon: ({color}) => <TabBarIcon color={color} name="user" />,
          title: "Profile",
        }}
      />
      <Tabs.Screen
        name="admin"
        options={{
          headerShown: false,
          tabBarIcon: ({color}) => <TabBarIcon color={color} name="cog" />,
          title: "Admin",
        }}
      />
    </Tabs>
  );
};

export default TabLayout;
`;
};

const generateFrontendTabsIndex = (args: BootstrapArgs): string => {
  const {appDisplayName} = args;
  return `import {Box, Heading, Page, Text} from "@terreno/ui";
import type React from "react";

const HomeScreen: React.FC = () => {
  return (
    <Page navigation={undefined} title="Home">
      <Box padding={4} gap={4}>
        <Heading>Welcome to ${appDisplayName}</Heading>
        <Text>Your app is ready for development!</Text>
        <Text color="secondaryDark">
          Start by adding models to the backend and screens to the frontend.
        </Text>
      </Box>
    </Page>
  );
};

export default HomeScreen;
`;
};

const generateFrontendTabsProfile = (): string => {
  return `import {useSession} from "@terreno/syncdb/auth";
import {Box, Button, Card, Heading, Page, Spinner, TapToEdit, Text, TextField} from "@terreno/ui";
import {useRouter} from "expo-router";
import type React from "react";
import {useCallback, useEffect, useMemo, useState} from "react";
import {useGetAuthMeQuery, usePatchAuthMeMutation} from "@/store/apiSdk";

const ProfileScreen: React.FC = () => {
  const {logout} = useSession();
  const router = useRouter();
  const {data: user, isLoading} = useGetAuthMeQuery();
  const [updateProfile] = usePatchAuthMeMutation();
  const [name, setName] = useState<string>("");
  const [email, setEmail] = useState<string>("");
  const [currentPassword, setCurrentPassword] = useState<string>("");
  const [saveError, setSaveError] = useState<string | null>(null);

  // Copy the server name into local state without resetting an in-progress email edit.
  useEffect(() => {
    if (!user) {
      return;
    }
    setName(user.name || "");
  }, [user?.name]);

  // Copy the server email into local state without resetting an in-progress name edit.
  useEffect(() => {
    if (!user) {
      return;
    }
    setEmail(user.email || "");
  }, [user?.email]);

  // logout signs out Better Auth, then syncDb, and clears cached API responses.
  const handleLogout = useCallback(async (): Promise<void> => {
    await logout();
  }, [logout]);

  const handleOpenSecurity = useCallback((): void => {
    router.push("/settings/security");
  }, [router]);

  const handleSaveName = useCallback(
    async (value: string): Promise<void> => {
      setSaveError(null);
      try {
        await updateProfile({name: value}).unwrap();
      } catch (err) {
        console.error("Error updating name:", err);
        setSaveError("Failed to update name");
      }
    },
    [updateProfile]
  );

  // Changing the email needs the current password; an unchanged or re-cased email does not.
  const isEmailChanged = useMemo(
    (): boolean => email.trim().toLowerCase() !== (user?.email ?? "").trim().toLowerCase(),
    [email, user?.email]
  );

  // Changes the app User's email only. Better Auth keeps signing in with the old email until
  // self-service email change lands; passwords are changed on the Security screen.
  const handleSaveEmail = useCallback(
    async (value: string): Promise<void> => {
      setSaveError(null);
      try {
        const body = isEmailChanged ? {currentPassword, email: value} : {email: value};
        await updateProfile(body).unwrap();
        setCurrentPassword("");
      } catch (err) {
        console.error("Error updating email:", err);
        setSaveError(
          (err as {data?: {message?: string}})?.data?.message || "Failed to update email"
        );
      }
    },
    [currentPassword, isEmailChanged, updateProfile]
  );

  if (isLoading) {
    return (
      <Page navigation={undefined} title="Profile">
        <Box alignItems="center" flex="grow" justifyContent="center" padding={4}>
          <Spinner />
        </Box>
      </Page>
    );
  }

  return (
    <Page navigation={undefined} scroll title="Profile">
      <Box gap={4} padding={4}>
        <Heading>Profile</Heading>
        <Card>
          <Box gap={4}>
            <TapToEdit
              onSave={handleSaveName}
              setValue={setName}
              title="Name"
              type="text"
              value={name}
            />
            <TapToEdit
              onSave={handleSaveEmail}
              setValue={setEmail}
              title="Email"
              type="email"
              value={email}
            />
            {isEmailChanged && (
              <TextField
                helperText="Enter your current password to change your email"
                onChange={setCurrentPassword}
                testID="profile-current-password-input"
                title="Current password"
                type="password"
                value={currentPassword}
              />
            )}
            {saveError && <Text color="error">{saveError}</Text>}
          </Box>
        </Card>
        <Button
          fullWidth
          onClick={handleOpenSecurity}
          testID="profile-security-button"
          text="Security"
          variant="secondary"
        />
        <Box marginTop={4}>
          <Button fullWidth onClick={handleLogout} text="Logout" variant="outline" />
        </Box>
      </Box>
    </Page>
  );
};

export default ProfileScreen;
`;
};

const generateFrontendAdminLayout = (): string => {
  return `import {AdminProvider} from "@terreno/admin-frontend";
import {baseUrl} from "@terreno/syncdb/config";
import {Stack} from "expo-router";
import type React from "react";
import {getAdminAuthHeaders} from "@/store/apiClient";

// AdminProvider binds every admin request to the API origin and the Better Auth session.
const AdminLayout: React.FC = () => {
  return (
    <AdminProvider
      apiBase="/admin"
      apiOrigin={baseUrl}
      getAuthHeaders={getAdminAuthHeaders}
      routeBase="/admin"
    >
      <Stack screenOptions={{headerShown: false}} />
    </AdminProvider>
  );
};

export default AdminLayout;
`;
};

const generateFrontendAdminIndex = (): string => {
  return `import {AdminModelList} from "@terreno/admin-frontend";
import type React from "react";

const AdminListScreen: React.FC = () => {
  return <AdminModelList baseUrl="/admin" configurationPath="/admin/configuration" />;
};

export default AdminListScreen;
`;
};

const generateFrontendAdminConfiguration = (): string => {
  return `import {ConfigurationScreen} from "@terreno/admin-frontend";
import type React from "react";

const ConfigurationPage: React.FC = () => {
  return <ConfigurationScreen />;
};

export default ConfigurationPage;
`;
};

const generateFrontendNotFound = (): string => {
  return `import {Box, Heading, Text} from "@terreno/ui";
import {Link, Stack} from "expo-router";
import type React from "react";

const NotFoundScreen: React.FC = () => {
  return (
    <>
      <Stack.Screen options={{title: "Oops!"}} />
      <Box alignItems="center" flex="grow" justifyContent="center" padding={4}>
        <Heading size="xl">This screen doesn't exist.</Heading>
        <Link href="/" style={{marginTop: 15, paddingVertical: 15}}>
          <Text color="link" size="md">
            Go to home screen!
          </Text>
        </Link>
      </Box>
    </>
  );
};

export default NotFoundScreen;
`;
};

const generateFrontendTheme = (): string => {
  return `// Theme configuration for the app
// Override these values to customize the app's appearance
// Colors are based on @terreno/ui's default theme primitives

export const primitives = {
  // Primary colors (teal/cyan)
  primary000: "#EBFAFF",
  primary050: "#BCE9F7",
  primary100: "#90D8F0",
  primary200: "#73CAE8",
  primary300: "#40B8E0",
  primary400: "#0E9DCD",
  primary500: "#0C80A7",
  primary600: "#0A7092",
  primary700: "#035D7E",
  primary800: "#004B64",
  primary900: "#013749",

  // Secondary colors (dark teal)
  secondary000: "#F2F9FA",
  secondary050: "#D7E5EA",
  secondary100: "#B6CDD5",
  secondary200: "#9EB7BF",
  secondary300: "#87A1AA",
  secondary400: "#608997",
  secondary500: "#2B6072",
  secondary600: "#1C4E5F",
  secondary700: "#0F3D4D",
  secondary800: "#092E3A",
  secondary900: "#041E27",

  // Accent colors (gold/yellow)
  accent000: "#FFFDF7",
  accent050: "#FCECC2",
  accent100: "#F9E0A1",
  accent200: "#F7D582",
  accent300: "#F2CB62",
  accent400: "#E5B132",
  accent500: "#D69C0E",
  accent600: "#B58201",
  accent700: "#956A00",
  accent800: "#543C00",
  accent900: "#332400",

  // Neutral colors (grays)
  neutral000: "#FFFFFF",
  neutral050: "#F2F2F2",
  neutral100: "#E6E6E6",
  neutral200: "#D9D9D9",
  neutral300: "#CDCDCD",
  neutral400: "#B3B3B3",
  neutral500: "#949494",
  neutral600: "#686868",
  neutral700: "#4E4E4E",
  neutral800: "#353535",
  neutral900: "#1C1C1C",

  // Status colors
  error000: "#FDD7D7",
  error100: "#D33232",
  error200: "#BD1111",
  success000: "#DCF2E2",
  success100: "#3EA45C",
  success200: "#1A7F36",
  warning000: "#FFE3C6",
  warning100: "#F36719",
  warning200: "#B14202",
};

// Semantic color mappings - override these to change app appearance
export const colors = {
  // Backgrounds
  background: primitives.neutral000,
  backgroundSecondary: primitives.neutral050,

  // Text
  text: primitives.neutral900,
  textSecondary: primitives.neutral600,
  textInverted: primitives.neutral000,

  // Primary action colors
  primary: primitives.primary400,
  primaryDark: primitives.primary600,
  primaryLight: primitives.primary100,

  // Secondary colors
  secondary: primitives.secondary500,
  secondaryDark: primitives.secondary700,
  secondaryLight: primitives.secondary100,

  // Accent colors
  accent: primitives.accent500,
  accentDark: primitives.accent700,
  accentLight: primitives.accent100,

  // Status colors
  error: primitives.error100,
  errorLight: primitives.error000,
  success: primitives.success100,
  successLight: primitives.success000,
  warning: primitives.warning100,
  warningLight: primitives.warning000,

  // UI elements
  border: primitives.neutral300,
  borderFocus: primitives.primary200,
  icon: primitives.neutral600,
  tint: primitives.primary400,

  // Tab bar
  tabIconDefault: primitives.neutral600,
  tabIconSelected: primitives.primary400,
};

export default colors;
`;
};

const generateFrontendEnv = (): string => {
  return `EXPO_PUBLIC_API_URL=http://localhost:4000
`;
};

const generateFrontendEnvExample = (): string => {
  return `# Copy to frontend/.env for local dev, or export before web build.
# EXPO_PUBLIC_* is inlined at export time — set before \`bun expo export --platform web\`.

EXPO_PUBLIC_API_URL=https://api.example.com
# Error tracking (web): on Pier set the DSN in pier.toml public_env instead, so one build serves
# staging and production. Native builds read it from here.
# EXPO_PUBLIC_SENTRY_DSN=
`;
};

const generateFrontendBetterAuthLib = (args: BootstrapArgs): string => {
  const {appName} = args;
  return `import {createBetterAuthClient, createRememberedAccountsStore} from "@terreno/syncdb/auth";
import {baseUrl} from "@terreno/syncdb/config";
import Constants from "expo-constants";

const getAppScheme = (): string => {
  const expoExtra = Constants.expoConfig?.extra;
  return expoExtra?.scheme ?? "${appName}";
};

/**
 * Expo-ready Better Auth client (SecureStore on native, AsyncStorage on web). Feeds
 * \`SessionProvider\` (app/_layout.tsx) and the shared auth provider in store/syncdb.ts.
 * The client features match the auth suite backend/src/utils/betterAuthConfig.ts turns on. The
 * login screen shows the two-factor step itself, so twoFactor needs no redirect.
 */
export const betterAuthClient = createBetterAuthClient({
  baseURL: baseUrl,
  features: {
    lastLoginMethod: true,
    multiSession: true,
    passkey: true,
    twoFactor: true,
  },
  scheme: getAppScheme(),
  storagePrefix: "${appName}",
});

/**
 * Accounts signed in on this device, for the login screen's "Continue as" cards. Only the sign-in
 * method is kept; pass \`rememberIdentity: true\` to also keep name, masked email and avatar.
 */
export const rememberedAccounts = createRememberedAccountsStore({rememberIdentity: false});
`;
};

const generateFrontendSyncDb = (args: BootstrapArgs): string => {
  const {appName} = args;
  return `import {
  betterAuthAdapter,
  bridgeBetterAuthReactClient,
  createSyncDb,
  type SyncDb,
} from "@terreno/syncdb";
import {baseUrl} from "@terreno/syncdb/config";
import {betterAuthClient} from "@/lib/betterAuth";

export const SYNC_DB_NAME = "${appName}";

/** Add synced collection names here as you register modelRouter sync scopes on the backend. */
export const SYNC_COLLECTIONS: string[] = [];

/**
 * Shared by the sync client and the request client (store/apiClient.ts) so both send the same
 * Better Auth session token and refresh the same way. bridgeBetterAuthReactClient turns the
 * Better Auth session atom into push updates; pollIntervalMs is only a fallback if that atom
 * is unavailable, so keep it slow.
 */
export const authProvider = betterAuthAdapter(bridgeBetterAuthReactClient(betterAuthClient), {
  pollIntervalMs: 60_000,
});

export const syncDb: SyncDb = createSyncDb({
  authProvider,
  baseUrl,
  collections: SYNC_COLLECTIONS,
  name: SYNC_DB_NAME,
});

/**
 * Tracks whether \`syncDb.start()\` has resolved for the current login. Screens gate
 * \`mutate()\` on it: \`start()\` must resolve an authenticated user before writes are safe.
 */
let syncDbReady = false;
const syncDbReadyListeners = new Set<() => void>();

export const setSyncDbReady = (ready: boolean): void => {
  if (syncDbReady === ready) {
    return;
  }
  syncDbReady = ready;
  for (const listener of syncDbReadyListeners) {
    listener();
  }
};

export const subscribeSyncDbReady = (listener: () => void): (() => void) => {
  syncDbReadyListeners.add(listener);
  return () => {
    syncDbReadyListeners.delete(listener);
  };
};

export const getSyncDbReadySnapshot = (): boolean => syncDbReady;
`;
};

const generateFrontendUtilsIndex = (): string => {
  return `export const captureException = (error: unknown): void => {
  console.error("Captured exception:", error);
};

export const captureMessage = (message: string): void => {
  console.warn("Captured message:", message);
};
`;
};

export const generateBackendCiWorkflow = (_args: BootstrapArgs): string => {
  return `name: Backend CI

on:
  push:
    paths:
      - "backend/**"
      - ".github/workflows/backend-ci.yml"

jobs:
  lint-and-test:
    name: Backend Lint, Build, and Test
    runs-on: ubuntu-latest
    strategy:
      matrix:
        mongodb-version: ["6.0"]
    steps:
      - uses: actions/checkout@v6

      - name: Setup Bun
        uses: oven-sh/setup-bun@v2
        with:
          bun-version: latest

      - name: Cache Bun dependencies
        id: cache
        uses: actions/cache@v5
        with:
          path: |
            ~/.bun/install/cache
            node_modules
          key: bun-\${{ runner.os }}-\${{ github.ref }}-\${{ hashFiles('bun.lock', 'package.json') }}
          restore-keys: |
            bun-\${{ runner.os }}-\${{ github.ref }}-
            bun-\${{ runner.os }}-

      - name: Start MongoDB
        uses: supercharge/mongodb-github-action@1.12.1
        with:
          mongodb-version: \${{ matrix.mongodb-version }}

      - name: Install dependencies
        run: bun install
        working-directory: backend

      - name: Lint
        run: bun run lint
        working-directory: backend

      - name: Build
        run: bun run compile
        working-directory: backend

      - name: Test
        run: bun run test
        working-directory: backend
        env:
          CI: true
`;
};

const generateFrontendCiWorkflow = (_args: BootstrapArgs): string => {
  return `name: Frontend CI

on:
  push:
    paths:
      - "frontend/**"
      - ".github/workflows/frontend-ci.yml"

jobs:
  lint-and-test:
    name: Frontend Lint, Build, and Test
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6

      - name: Setup Bun
        uses: oven-sh/setup-bun@v2
        with:
          bun-version: latest

      - name: Cache Bun dependencies
        id: cache
        uses: actions/cache@v5
        with:
          path: |
            ~/.bun/install/cache
            node_modules
          key: bun-\${{ runner.os }}-\${{ github.ref }}-\${{ hashFiles('bun.lock', 'package.json') }}
          restore-keys: |
            bun-\${{ runner.os }}-\${{ github.ref }}-
            bun-\${{ runner.os }}-

      - name: Install dependencies
        run: bun install
        working-directory: frontend

      - name: Lint
        run: bun run lint
        working-directory: frontend

      - name: TypeScript compile
        run: bun run compile
        working-directory: frontend

      - name: Test
        run: bun run test
        working-directory: frontend
        env:
          CI: true
`;
};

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

export const generateAllFiles = (args: BootstrapArgs): GeneratedFile[] => {
  const frontendDir = "frontend";
  const backendDir = "backend";

  return [
    // Root files
    {content: generateRootGitignore(), path: ".gitignore"},
    {content: generateRootReadme(args), path: "README.md"},
    {content: generateRootDockerignore(), path: ".dockerignore"},
    {content: generatePierToml(args), path: "pier.toml"},
    {content: generateRootDockerfile(), path: "Dockerfile"},
    {content: generateCursorRules(args), path: ".cursorrules"},
    {content: generateEditorMcpConfig(args), path: ".cursor/mcp.json"},
    {content: generateEditorMcpConfig(args), path: ".mcp.json"},
    {content: generateClaudeMd(args), path: "CLAUDE.md"},

    // Backend files: the template's own files, names substituted
    ...renderTemplateDir({args, dir: backendDir}),

    // Frontend files
    {content: generateFrontendPackageJson(args), path: `${frontendDir}/package.json`},
    {content: generateFrontendAppJson(args), path: `${frontendDir}/app.json`},
    {content: generateFrontendEasJson(), path: `${frontendDir}/eas.json`},
    {content: generateFrontendTsConfig(), path: `${frontendDir}/tsconfig.json`},
    {content: generateFrontendMetroConfig(), path: `${frontendDir}/metro.config.js`},
    {content: generateFrontendBiomeJsonc(), path: `${frontendDir}/biome.jsonc`},
    {content: generateFrontendRootLayout(args), path: `${frontendDir}/app/_layout.tsx`},
    {content: generateFrontendLogin(), path: `${frontendDir}/app/login.tsx`},
    {content: generateFrontendSignup(), path: `${frontendDir}/app/signup.tsx`},
    {
      content: generateFrontendSettingsSecurity(),
      path: `${frontendDir}/app/settings/security.tsx`,
    },
    {content: generateFrontendNotFound(), path: `${frontendDir}/app/+not-found.tsx`},
    {content: generateFrontendTabsLayout(), path: `${frontendDir}/app/(tabs)/_layout.tsx`},
    {content: generateFrontendTabsIndex(args), path: `${frontendDir}/app/(tabs)/index.tsx`},
    {content: generateFrontendTabsProfile(), path: `${frontendDir}/app/(tabs)/profile.tsx`},
    {content: generateFrontendAdminLayout(), path: `${frontendDir}/app/(tabs)/admin/_layout.tsx`},
    {content: generateFrontendAdminIndex(), path: `${frontendDir}/app/(tabs)/admin/index.tsx`},
    {
      content: generateFrontendAdminConfiguration(),
      path: `${frontendDir}/app/(tabs)/admin/configuration.tsx`,
    },
    {content: generateFrontendApiClient(), path: `${frontendDir}/store/apiClient.ts`},
    {content: generateFrontendApiSdk(), path: `${frontendDir}/store/apiSdk.ts`},
    {content: generateFrontendBetterAuthLib(args), path: `${frontendDir}/lib/betterAuth.ts`},
    {content: generateFrontendErrorTracking(), path: `${frontendDir}/lib/errorTracking.ts`},
    {content: generateFrontendSyncDb(args), path: `${frontendDir}/store/syncdb.ts`},
    {content: generateFrontendTheme(), path: `${frontendDir}/constants/theme.ts`},
    {content: generateFrontendUtilsIndex(), path: `${frontendDir}/utils/index.ts`},
    {content: generateFrontendEnv(), path: `${frontendDir}/.env`},
    {content: generateFrontendEnvExample(), path: `${frontendDir}/.env.example`},

    // GitHub Actions workflows
    {content: generateBackendCiWorkflow(args), path: ".github/workflows/backend-ci.yml"},
    {content: generateFrontendCiWorkflow(args), path: ".github/workflows/frontend-ci.yml"},
  ];
};
