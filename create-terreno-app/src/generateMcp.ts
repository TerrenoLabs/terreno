import {randomBytes} from "node:crypto";
import {
  type BootstrapArgs,
  BSON_VERSION,
  type GeneratedFile,
  generateBackendCiWorkflow,
  generateEditorMcpConfig,
  generateRootDockerfile,
  generateRootDockerignore,
  generateRootGitignore,
  isValidAppName,
  MONGODB_VERSION,
  MONGOOSE_VERSION,
  PACKAGE_VERSION,
} from "./generate.js";
import {renderTemplateFile} from "./template.js";

/**
 * Rewrites text in a template shared with the full-app generator, whose output must not change.
 * It throws when the text is gone, so a drifting template fails here instead of shipping stale.
 */
const mustReplace = (content: string, from: string, to: string): string => {
  if (!content.includes(from)) {
    throw new Error(`MCP scaffold: shared template no longer contains ${JSON.stringify(from)}`);
  }
  return content.replace(from, () => to);
};

/** One scaffold backend file from the template, by its path under `backend/`. */
const backendTemplate = ({
  args,
  path,
  transform,
}: {
  args: BootstrapArgs;
  path: string;
  transform?: (text: string) => string;
}): string => renderTemplateFile({args, path: `backend/${path}`, transform});

const TERRENO_DEP_VERSION = `^${PACKAGE_VERSION}`;

const generateMcpBackendPackageJson = (args: BootstrapArgs): string =>
  `${JSON.stringify(
    {
      dependencies: {
        "@terreno/admin-backend": TERRENO_DEP_VERSION,
        "@terreno/admin-spa": TERRENO_DEP_VERSION,
        "@terreno/api": TERRENO_DEP_VERSION,
        "@terreno/api-health": TERRENO_DEP_VERSION,
        luxon: "^3.7.2",
        mongodb: MONGODB_VERSION,
        mongoose: MONGOOSE_VERSION,
        "passport-local-mongoose": "^9.0.1",
      },
      devDependencies: {
        "@biomejs/biome": "^2.3.6",
        "@types/bun": "^1.4.0",
        "@types/express": "^4.17.21",
        "@types/luxon": "^3.7.1",
        typescript: "~6.0.3",
      },
      name: `@${args.appName}/backend`,
      overrides: {
        bson: BSON_VERSION,
        mongodb: MONGODB_VERSION,
      },
      private: true,
      scripts: {
        build: "bun build src/index.ts --outdir ./dist --target node",
        compile: "tsc",
        dev: "PORT=4000 bun run --watch src/index.ts",
        format: "biome format --write .",
        lint: "biome check .",
        "lint:fix": "biome check --write .",
        "lint:unsafefix": "biome check --write . --unsafe",
        seed: "bun run src/scripts/seed.ts",
        start: "bun run src/index.ts",
        test: "bun test",
      },
      type: "module",
      version: "1.0.0",
    },
    null,
    2
  )}\n`;

const generateMcpBetterAuthConfig = (args: BootstrapArgs): string => {
  const {appDisplayName, appName} = args;
  return `import {
  APIError,
  type AuthProvider,
  type BetterAuthAccountLinkingMode,
  type BetterAuthConfig,
  type BetterAuthPasskeyConfig,
} from "@terreno/api";

import {isSignUpOpen} from "./settings";

const DEFAULT_PUBLIC_API_URL = "http://localhost:4000";
const APP_SCHEMES = ["${appName}://", "exp://"];

/** Name authenticator apps and passkey prompts show for this app. */
export const APP_NAME = ${JSON.stringify(appDisplayName)};

const ACCOUNT_LINKING_MODES: readonly BetterAuthAccountLinkingMode[] = [
  "verified-email",
  "explicit",
  "never",
];

export const getAuthProvider = (): AuthProvider => {
  const provider = process.env.AUTH_PROVIDER as AuthProvider | undefined;
  return provider ?? "better-auth";
};

/** This server's public URL (\`PUBLIC_API_URL\`): the auth base URL, passkey origin and OAuth issuer. */
export const getPublicApiUrl = (): string => process.env.PUBLIC_API_URL || DEFAULT_PUBLIC_API_URL;

const parsePublicApiUrl = (): URL => {
  let url: URL;
  try {
    url = new URL(getPublicApiUrl());
  } catch {
    throw new APIError({status: 500, title: "PUBLIC_API_URL must be an http(s) URL"});
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new APIError({status: 500, title: "PUBLIC_API_URL must be an http(s) URL"});
  }
  return url;
};

/** Origins for CORS and \`trustedOrigins\`: the public API origin plus each \`CORS_ORIGINS\` entry. */
export const getWebOrigins = (): string[] => {
  const origins = new Set<string>([parsePublicApiUrl().origin]);
  const fromEnv = process.env.CORS_ORIGINS?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  for (const origin of fromEnv ?? []) {
    origins.add(origin);
  }
  return [...origins];
};

/** \`AUTH_ACCOUNT_LINKING\`: \`verified-email\` (default), \`explicit\`, or \`never\`. */
const getAccountLinkingMode = (): BetterAuthAccountLinkingMode => {
  const value = process.env.AUTH_ACCOUNT_LINKING || "verified-email";
  const mode = ACCOUNT_LINKING_MODES.find((candidate) => candidate === value);
  if (!mode) {
    throw new APIError({
      status: 500,
      title: \`AUTH_ACCOUNT_LINKING must be one of \${ACCOUNT_LINKING_MODES.join(", ")}\`,
    });
  }
  return mode;
};

/** Passkeys bind to \`PASSKEY_RP_ID\`, or to the \`PUBLIC_API_URL\` host when it is unset. */
const buildPasskeyConfig = (): BetterAuthPasskeyConfig => {
  const publicUrl = parsePublicApiUrl();
  const rpID = process.env.PASSKEY_RP_ID || publicUrl.hostname;
  if (publicUrl.hostname !== rpID && !publicUrl.hostname.endsWith(\`.\${rpID}\`)) {
    throw new APIError({
      status: 500,
      title: \`PASSKEY_RP_ID "\${rpID}" must be the PUBLIC_API_URL host or a parent domain of it\`,
    });
  }
  return {origin: [publicUrl.origin], rpID, rpName: APP_NAME};
};

export const buildBetterAuthConfig = (): BetterAuthConfig | undefined => {
  if (getAuthProvider() !== "better-auth") {
    return undefined;
  }

  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new Error("BETTER_AUTH_SECRET is required when AUTH_PROVIDER=better-auth");
  }

  // Sign-up is closed until an admin opens it in the console (Configuration > auth.signUpOpen).
  return {
    accountLinking: {mode: getAccountLinkingMode()},
    baseURL: getPublicApiUrl(),
    enabled: true,
    lastLoginMethod: true,
    multiSession: {},
    nativeApps: true,
    passkey: buildPasskeyConfig(),
    publicAppUrl: getPublicApiUrl(),
    secret,
    signUp: {isOpen: isSignUpOpen, mode: "closed"},
    trustedOrigins: [...APP_SCHEMES, ...getWebOrigins()],
    twoFactor: {issuer: APP_NAME, trustDeviceDays: 30},
  };
};
`;
};

const generateMcpEnv = (args: BootstrapArgs): string => {
  const {appName} = args;
  const dbName = appName.replace(/-/g, "_");
  // Secrets are random per scaffold so no two checkouts share a signing key. The seed admin is
  // not set here: the seed script falls back to a local default outside production only.
  const secret = (): string => randomBytes(32).toString("hex");
  return `MONGO_URI=mongodb://127.0.0.1:27017/${dbName}?replicaSet=rs0
AUTH_PROVIDER=better-auth
BETTER_AUTH_SECRET=${secret()}
PUBLIC_API_URL=http://localhost:4000
TOKEN_SECRET=${secret()}
TOKEN_ISSUER=${appName}-dev
REFRESH_TOKEN_SECRET=${secret()}
SESSION_SECRET=${secret()}
PORT=4000
# TerrenoApp registers POST /__terreno/browser-logs (terreno-mcp-local read_logs) only in development.
NODE_ENV=development
# Marks this file as development-only: the server refuses to start in production while it is set.
TERRENO_DEV_ENV=generated
`;
};

const generateMcpEnvExample = (args: BootstrapArgs): string => {
  const dbName = args.appName.replace(/-/g, "_");
  return `# Copy to backend/.env and fill in production values (Secret Manager / platform secrets).
# MongoDB must be a replica set for change streams.

MONGO_URI=mongodb://127.0.0.1:27017/${dbName}?replicaSet=rs0
AUTH_PROVIDER=better-auth
BETTER_AUTH_SECRET=
# This server's public URL. Required in production: it is the OAuth issuer and auth base URL.
PUBLIC_API_URL=http://localhost:4000
# Extra CORS origins, comma separated. Optional.
CORS_ORIGINS=
# Optional: a parent domain so passkeys work on every subdomain.
PASSKEY_RP_ID=
# verified-email (default), explicit, or never.
AUTH_ACCOUNT_LINKING=verified-email
TOKEN_SECRET=
TOKEN_ISSUER=
REFRESH_TOKEN_SECRET=
SESSION_SECRET=
# Credentials for the first admin. The seed refuses to run in production without them.
SEED_ADMIN_EMAIL=
SEED_ADMIN_PASSWORD=
PORT=8080
NODE_ENV=production
`;
};

const DEFAULT_SEED_USERS = `const SEED_USERS = [
  {
    admin: false,
    email: "test@example.com",
    name: "Test User",
    password: "testpassword123",
  },
  {
    admin: true,
    email: "admin@example.com",
    name: "Admin User",
    password: "testpassword123",
  },
];
`;

const MCP_SEED_USERS = `// Production never falls back to a known password.
const getSeedAdmin = (): {email: string; password: string} => {
  const email = process.env.SEED_ADMIN_EMAIL;
  const password = process.env.SEED_ADMIN_PASSWORD;
  if (process.env.NODE_ENV === "production" && (!email || !password)) {
    throw new Error("Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD to seed in production");
  }
  return {
    email: email || "admin@example.com",
    password: password || "testpassword123",
  };
};

const SEED_ADMIN = getSeedAdmin();
const SEED_USERS = [
  {
    admin: true,
    email: SEED_ADMIN.email,
    name: "Admin User",
    password: SEED_ADMIN.password,
  },
];
`;

// The MCP scaffold seeds one admin whose credentials come from the environment in production.
// The MCP scaffold has no Todo model, so the seed's todos step, its titles, and its import go.
const dropTodoSeed = (text: string): string => {
  const stepStart = text.indexOf('  {\n    description: "Create two starter todos');
  const stepEnd = text.indexOf("\n];\n\nconst main");
  if (stepStart === -1 || stepEnd === -1) {
    throw new Error("The seed template no longer has the todos step the MCP scaffold removes");
  }
  const withoutStep = `${text.slice(0, stepStart).trimEnd()}${text.slice(stepEnd)}`;
  return mustReplace(
    mustReplace(
      withoutStep,
      'const SEED_TODO_TITLES = ["Try the todo list", "Add your own todo"];\n\n',
      ""
    ),
    'import {Todo} from "../models/todo";\n',
    ""
  );
};

// The MCP scaffold has no todos, so new users keep Terreno's `member` role instead of the
// full scaffold's `todoUser` role, and rbacRoles.ts is not shipped.
const generateMcpUser = (args: BootstrapArgs): string =>
  backendTemplate({
    args,
    path: "src/models/user.ts",
    transform: (text) =>
      mustReplace(
        mustReplace(
          mustReplace(text, 'import {DEFAULT_USER_ROLE} from "../rbacRoles";\n', ""),
          "New users get the `todoUser` role (rbacRoles.ts);",
          "New users get Terreno's `member` role;"
        ),
        "{defaultRoles: [DEFAULT_USER_ROLE]}",
        '{defaultRoles: ["member"]}'
      ),
  });

const generateMcpSeed = (args: BootstrapArgs): string =>
  backendTemplate({
    args,
    path: "src/scripts/seed.ts",
    // Edited before names are substituted, so a display name can never collide with these anchors.
    transform: (text) =>
      mustReplace(
        mustReplace(
          mustReplace(dropTodoSeed(text), DEFAULT_SEED_USERS, MCP_SEED_USERS),
          'User.findByEmail("admin@example.com")',
          "User.findByEmail(SEED_ADMIN.email)"
        ),
        "Default organization requires admin@example.com",
        "Default organization requires the seed admin"
      ),
  });

// Shared full-app templates, rewritten to what \`biome check\` accepts: the full-app output stays put.
// The default URI sits in its own constant so the line never depends on the app name's length.
const mcpDatabase = (args: BootstrapArgs): string => {
  const dbName = args.appName.replace(/-/g, "_");
  return mustReplace(
    backendTemplate({args, path: "src/utils/database.ts"}),
    `  const mongoURI =
    process.env.MONGO_URI || "mongodb://127.0.0.1:27017/${dbName}?replicaSet=rs0";`,
    `  const defaultURI = "mongodb://127.0.0.1:27017/${dbName}?replicaSet=rs0";
  const mongoURI = process.env.MONGO_URI || defaultURI;`
  );
};

const generateMcpAppConfiguration = (args: BootstrapArgs): string => {
  let content = backendTemplate({args, path: "src/models/appConfiguration.ts"});
  content = mustReplace(
    content,
    "export interface AppConfigDocument {",
    `const mcpSchema = new Schema(
  {
    claudeIdentityEnabled: {
      default: false,
      description:
        "Let Claude connect by its published client identity. Needs the admin to have enrolled a TOTP code",
      type: Boolean,
    },
    oauthEnabled: {
      default: true,
      description:
        "Allow OAuth connections to /mcp. Turning it off cuts off connectors; service tokens keep working",
      type: Boolean,
    },
  },
  {_id: false}
);

const authSchema = new Schema(
  {
    signUpOpen: {
      default: false,
      description: "Let anyone create an account. Off means only admins create users",
      type: Boolean,
    },
  },
  {_id: false}
);

export interface AppConfigDocument {`
  );
  content = mustReplace(
    content,
    "  debug: {\n    websocketsDebug: boolean;\n  };\n}",
    `  debug: {
    websocketsDebug: boolean;
  };
  mcp: {
    claudeIdentityEnabled: boolean;
    oauthEnabled: boolean;
  };
  auth: {
    signUpOpen: boolean;
  };
}`
  );
  content = mustReplace(
    content,
    `    debug: {
      description: "Debug and diagnostic settings",
      type: debugSchema,
    },
    general: {
      description: "General application settings",
      type: generalSchema,
    },
`,
    `    auth: {
      description: "Account sign-up settings",
      type: authSchema,
    },
    debug: {
      description: "Debug and diagnostic settings",
      type: debugSchema,
    },
    general: {
      description: "General application settings",
      type: generalSchema,
    },
    mcp: {
      description: "MCP server connection settings",
      type: mcpSchema,
    },
`
  );
  return content;
};

const generateMcpSettings =
  (): string => `import {type AppConfigDocument, AppConfiguration} from "../models/appConfiguration";

const CACHE_TTL_MS = 10_000;

interface CachedSettings {
  claudeIdentityEnabled: boolean;
  expiresAt: number;
  oauthEnabled: boolean;
  signUpOpen: boolean;
}

let cache: CachedSettings | undefined;
// Bumped on every save so a read that started before it cannot restore stale values.
let generation = 0;

/** Drop cached values. The console calls this on every save; other instances catch up within 10 s. */
export const clearSettingsCache = (): void => {
  generation += 1;
  cache = undefined;
};

const loadSettings = async (): Promise<CachedSettings> => {
  if (cache && cache.expiresAt > Date.now()) {
    return cache;
  }
  const startedAt = generation;
  // configurationPlugin adds getConfig at runtime; the model type does not declare it.
  const config = await (
    AppConfiguration as unknown as {getConfig: () => Promise<AppConfigDocument>}
  ).getConfig();
  // A document saved before a section existed has no value there: OAuth stays on, the rest off.
  const loaded: CachedSettings = {
    claudeIdentityEnabled: config.mcp?.claudeIdentityEnabled === true,
    expiresAt: Date.now() + CACHE_TTL_MS,
    oauthEnabled: config.mcp?.oauthEnabled !== false,
    signUpOpen: config.auth?.signUpOpen === true,
  };
  // A save landed while this read was in flight: the values may predate it, so read again.
  if (startedAt !== generation) {
    return loadSettings();
  }
  cache = loaded;
  return loaded;
};

export const isOAuthEnabled = async (): Promise<boolean> => (await loadSettings()).oauthEnabled;

export const isClaudeIdentityEnabled = async (): Promise<boolean> =>
  (await loadSettings()).claudeIdentityEnabled;

export const isSignUpOpen = async (): Promise<boolean> => (await loadSettings()).signUpOpen;
`;

const generateMcpStarterTest =
  (): string => `import {afterEach, describe, expect, it} from "bun:test";

import {getPublicApiUrl, getWebOrigins} from "./betterAuthConfig";

const originalPublicUrl = process.env.PUBLIC_API_URL;
const originalOrigins = process.env.CORS_ORIGINS;

const restore = (name: string, value: string | undefined): void => {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
};

describe("betterAuthConfig", () => {
  afterEach(() => {
    restore("PUBLIC_API_URL", originalPublicUrl);
    restore("CORS_ORIGINS", originalOrigins);
  });

  it("defaults the public URL to localhost", () => {
    delete process.env.PUBLIC_API_URL;
    expect(getPublicApiUrl()).toBe("http://localhost:4000");
  });

  it("allows the public origin plus each CORS_ORIGINS entry", () => {
    process.env.PUBLIC_API_URL = "https://mcp.example.com/path";
    process.env.CORS_ORIGINS = "https://a.example.com, https://b.example.com";
    expect(getWebOrigins()).toEqual([
      "https://mcp.example.com",
      "https://a.example.com",
      "https://b.example.com",
    ]);
  });
});
`;

const generateMcpBackendAccess =
  (): string => `import {mcpAdminStatements} from "@terreno/admin-backend";
import {
  createAccess,
  type UserModel as TerrenoAuthUserModel,
  terrenoStatements,
} from "@terreno/api";
import mongoose from "mongoose";

import {User} from "./models/user";

export const access = createAccess({
  connection: mongoose.connection,
  organizations: true,
  statements: {
    ...terrenoStatements,
    ...mcpAdminStatements,
  },
  userModel: User as unknown as TerrenoAuthUserModel,
});
`;

const generateMcpBackendTools = (): string => `import {registerMCPTool, z} from "@terreno/api";

// Sample tool: replace it with your own. Every tool receives the authenticated caller.
export const registerWhoamiTool = (): void => {
  registerMCPTool({
    access: "read",
    description: "Return the id and email of the authenticated caller.",
    handler: async (_args, user) => {
      if (!user) {
        return {content: [{text: "Authentication required", type: "text"}], isError: true};
      }
      return {
        content: [{text: JSON.stringify({email: user.email, id: String(user.id)}), type: "text"}],
      };
    },
    name: "whoami",
    zodSchema: z.object({}),
  });
};
`;

const generateMcpBackendServer = (
  args: BootstrapArgs
): string => `import {AdminApp, mcpAdminModels, mcpAdminScripts} from "@terreno/admin-backend";
import {AdminSpaServeApp} from "@terreno/admin-spa";
import {
  AccountSecurityApp,
  AuditApp,
  BetterAuthApp,
  checkModelsStrict,
  logger,
  TerrenoApp,
  type UserModel as TerrenoAuthUserModel,
} from "@terreno/api";
import {HealthApp} from "@terreno/api-health";
import type express from "express";
import mongoose, {type Model} from "mongoose";
import {access} from "./access";
import {userRouter} from "./api/users";
import {registerWhoamiTool} from "./mcp/tools";
import {AppConfiguration} from "./models/appConfiguration";
import {organizationSettingsSchema} from "./models/organizationSettings";
import {User} from "./models/user";
import "./types/models/organizationSettingsTypes";
import {APP_NAME, buildBetterAuthConfig, getWebOrigins} from "./utils/betterAuthConfig";
import {connectToMongoDB} from "./utils/database";
import {clearSettingsCache, isClaudeIdentityEnabled, isOAuthEnabled} from "./utils/settings";

const isDeployed = process.env.NODE_ENV === "production";
// Trailing slashes are dropped so every URL built from this origin stays under its mounted path.
const publicApiUrl = (process.env.PUBLIC_API_URL ?? "http://localhost:4000").replace(/\\/+$/, "");

if (isDeployed && !process.env.PUBLIC_API_URL) {
  throw new Error("PUBLIC_API_URL is required in production");
}

// Production never runs on the generated development .env: it marks itself, and its
// localhost origin is never a valid public issuer.
if (isDeployed && process.env.TERRENO_DEV_ENV === "generated") {
  throw new Error(
    "backend/.env is the generated development config: configure production env instead"
  );
}
// The issuer, consent URL, and auth base URL all derive from this origin, so production
// never advertises them over cleartext or on a loopback host.
if (
  isDeployed &&
  (!publicApiUrl.startsWith("https://") ||
    /^https:\\/\\/(localhost|127\\.0\\.0\\.1|\\[::1\\])(:|\\/|$)/.test(publicApiUrl))
) {
  throw new Error("PUBLIC_API_URL must be this server's public https origin in production");
}

// Production never runs on a development .env: every secret is set on purpose.
const REQUIRED_PRODUCTION_ENV = [
  "BETTER_AUTH_SECRET",
  "TOKEN_SECRET",
  "REFRESH_TOKEN_SECRET",
  "SESSION_SECRET",
];
const missingProductionEnv = REQUIRED_PRODUCTION_ENV.filter((name) => !process.env[name]);
if (isDeployed && missingProductionEnv.length > 0) {
  throw new Error(\`Set these in production: \${missingProductionEnv.join(", ")}\`);
}

registerWhoamiTool();

export const start = async (skipListen = false): Promise<express.Application> => {
  await connectToMongoDB();

  logger.info(\`Starting \${APP_NAME} MCP server on port \${process.env.PORT || 4000}\`);

  if (!isDeployed) {
    checkModelsStrict();
  }

  await access.roles.seedDefaults();

  const betterAuthConfig = buildBetterAuthConfig();

  const terraApp = new TerrenoApp({
    accessControl: access,
    corsOrigin: getWebOrigins(),
    legacyAuth: false,
    loggingOptions: {
      disableConsoleColors: isDeployed,
      level: "debug",
      logRequests: !isDeployed,
    },
    mcpOAuth: {
      clientIdMetadataDocuments: {
        allowedClientIds: [
          "https://claude.ai/oauth/mcp-oauth-client-metadata",
          "https://claude.ai/oauth/claude-code-client-metadata",
        ],
        consentWhileEnabled: {requireAdmin: true},
        isEnabled: isClaudeIdentityEnabled,
      },
      consentUrl: \`\${publicApiUrl}/console/oauth/consent\`,
      enabled: true,
      grants: "readWrite",
      isEnabled: isOAuthEnabled,
      issuer: publicApiUrl,
    },
    mcpRequestLog: {enabled: true, retentionDays: 30},
    mcpRequireAuth: true,
    mcpServiceTokens: {enabled: true, publicMcpUrl: publicApiUrl},
    mcpToolSettings: true,
    organizations: {
      settingsSchema: organizationSettingsSchema,
    },
    rateLimit: isDeployed ? {trustProxy: 1} : false,
    skipListen,
    userModel: User as unknown as TerrenoAuthUserModel,
  }).configure(AppConfiguration, {postUpdate: clearSettingsCache});

  if (betterAuthConfig) {
    terraApp.register(
      new BetterAuthApp({
        config: betterAuthConfig,
        userModel: User as unknown as TerrenoAuthUserModel,
      })
    );
  }

  terraApp.register(new AuditApp()).register(new AccountSecurityApp({accessControl: access}));

  return terraApp
    .register(userRouter)
    .register(
      new HealthApp({
        check: async () => {
          const mongoConnected = mongoose.connection.readyState === 1;
          return {
            details: {
              database: mongoConnected ? "connected" : "disconnected",
              uptime: process.uptime(),
            },
            healthy: mongoConnected,
          };
        },
      })
    )
    .register(
      new AdminApp({
        models: [
          {
            displayName: "Users",
            listFields: ["email", "name", "admin", "created"],
            model: User as unknown as Model<unknown>,
            routePath: "/users",
          },
          ...mcpAdminModels({requestLog: true, toolSettings: true}),
        ],
        scripts: [...mcpAdminScripts()],
      })
    )
    .register(
      new AdminSpaServeApp({
        appConfig: {brandName: ${JSON.stringify(args.appDisplayName)}},
        basePath: "/console",
        distDir: process.env.ADMIN_SPA_DIST_DIR,
      })
    )
    .start();
};

start().catch((error) => {
  logger.error(\`Fatal error starting server: \${error}\`);
});
`;

const generateMcpReadme = (args: BootstrapArgs): string => {
  const {appDisplayName} = args;
  return `# ${appDisplayName}

MCP server generated by [\`create-terreno-app\`](https://www.npmjs.com/package/create-terreno-app).
It is a Terreno backend with an MCP endpoint at \`/mcp\` and an admin console at \`/console\`.

## Project structure

- **backend/** — Express/Mongoose API (\`@terreno/api\`, Better Auth, admin console, MCP)

## Local development

1. Run MongoDB as a single-node replica set and point \`MONGO_URI\` in \`backend/.env\` at it.
2. Install and seed:

\`\`\`bash
cd backend && bun install
bun run seed
bun run dev
\`\`\`

3. Open http://localhost:4000/console and sign in with the seeded admin.
4. Point an MCP client at http://localhost:4000/mcp. Mint a service token in the console
   (MCP > Service tokens) or connect through OAuth.

## Adding tools

Register tools with \`registerMCPTool\` in \`backend/src/mcp/tools.ts\`. The sample \`whoami\` tool
returns the caller's id and email.

## Deploy

The root \`Dockerfile\` builds \`backend/\` only. See the Terreno how-to
"Create an MCP server" for the full guide.
`;
};

const generateMcpClaudeMd = (args: BootstrapArgs): string => `# ${args.appDisplayName}

An MCP server built with the Terreno framework.

## Project Structure

- **backend/** - Express/Mongoose backend serving \`/mcp\` and the admin console at \`/console\`

## Development

\`\`\`bash
cd backend && bun install
bun run seed
bun run dev   # port 4000: /mcp, /console, /health
\`\`\`

## Adding Tools

1. Add a \`registerMCPTool\` call in \`backend/src/mcp/tools.ts\`
2. Restart the server; toggle the tool in the console's MCP group

## Code Style

- Use TypeScript with ES modules
- Use Luxon for dates
- Prefer const arrow functions
- Named exports preferred
- Use interfaces over types
`;

export const generateMcpServerFiles = (input: BootstrapArgs): GeneratedFile[] => {
  if (!isValidAppName(input.appName)) {
    throw new Error(
      `Invalid app name "${input.appName}": use lowercase letters, numbers and hyphens, starting with a letter.`
    );
  }
  const args: BootstrapArgs = input;
  const backendDir = "backend";
  return [
    {content: generateRootGitignore(), path: ".gitignore"},
    {content: generateMcpReadme(args), path: "README.md"},
    {content: generateRootDockerignore(), path: ".dockerignore"},
    {content: generateRootDockerfile(), path: "Dockerfile"},
    {content: generateEditorMcpConfig(args), path: ".cursor/mcp.json"},
    {content: generateEditorMcpConfig(args), path: ".mcp.json"},
    {content: generateMcpClaudeMd(args), path: "CLAUDE.md"},

    {content: generateMcpBackendPackageJson(args), path: `${backendDir}/package.json`},
    {content: generateMcpBackendAccess(), path: `${backendDir}/src/access.ts`},
    {content: generateMcpBackendServer(args), path: `${backendDir}/src/server.ts`},
    {content: generateMcpBackendTools(), path: `${backendDir}/src/mcp/tools.ts`},
    {content: mcpDatabase(args), path: `${backendDir}/src/utils/database.ts`},
    {content: generateMcpSeed(args), path: `${backendDir}/src/scripts/seed.ts`},
    {content: generateMcpUser(args), path: `${backendDir}/src/models/user.ts`},
    {
      content: generateMcpBetterAuthConfig(args),
      path: `${backendDir}/src/utils/betterAuthConfig.ts`,
    },
    {
      content: generateMcpStarterTest(),
      path: `${backendDir}/src/utils/betterAuthConfig.test.ts`,
    },
    {content: generateMcpSettings(), path: `${backendDir}/src/utils/settings.ts`},
    {content: generateMcpEnv(args), path: `${backendDir}/.env`},
    {content: generateMcpEnvExample(args), path: `${backendDir}/.env.example`},
    {
      content: generateMcpAppConfiguration(args),
      path: `${backendDir}/src/models/appConfiguration.ts`,
    },
    ...[
      "tsconfig.json",
      "biome.jsonc",
      "src/index.ts",
      "src/instrument.ts",
      "src/models/modelPlugins.ts",
      "src/models/organizationSettings.ts",
      "src/api/users.ts",
      "src/types/terrenoRegister.ts",
      "src/types/models/userTypes.ts",
      "src/types/models/organizationSettingsTypes.ts",
    ].map((path) => ({
      content: backendTemplate({args, path}),
      path: `${backendDir}/${path}`,
    })),

    {content: generateBackendCiWorkflow(args), path: ".github/workflows/backend-ci.yml"},
  ];
};
