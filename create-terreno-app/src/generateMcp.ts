import {
  type BootstrapArgs,
  BSON_VERSION,
  type GeneratedFile,
  generateBackendAppConfiguration,
  generateBackendBetterAuthConfig,
  generateBackendBiomeJsonc,
  generateBackendCiWorkflow,
  generateBackendDatabase,
  generateBackendEnv,
  generateBackendEnvExample,
  generateBackendIndex,
  generateBackendModelPlugins,
  generateBackendModelsIndex,
  generateBackendOrganizationSettings,
  generateBackendOrganizationSettingsTypes,
  generateBackendSeed,
  generateBackendTsConfig,
  generateBackendTypes,
  generateBackendTypesModels,
  generateBackendUserModel,
  generateBackendUserRoutes,
  generateBackendUserTypes,
  generateEditorMcpConfig,
  generateRootDockerfile,
  generateRootDockerignore,
  generateRootGitignore,
  MONGODB_VERSION,
  MONGOOSE_VERSION,
  PACKAGE_VERSION,
} from "./generate.js";

const TERRENO_DEP_VERSION = `^${PACKAGE_VERSION}`;

const generateMcpBackendPackageJson = (args: BootstrapArgs): string =>
  JSON.stringify(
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
  );

const generateMcpBackendAccess =
  (): string => `import {mcpAdminStatements} from "@terreno/admin-backend";
import {
  createAccess,
  terrenoStatements,
  type UserModel as TerrenoAuthUserModel,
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
import {HealthApp} from "@terreno/api-health";
import {
  AccountSecurityApp,
  AuditApp,
  BetterAuthApp,
  checkModelsStrict,
  logger,
  TerrenoApp,
  type UserModel as TerrenoAuthUserModel,
} from "@terreno/api";
import type express from "express";
import mongoose from "mongoose";
import {access} from "./access";
import {userRouter} from "./api/users";
import {AppConfiguration} from "./models/appConfiguration";
import {organizationSettingsSchema} from "./models/organizationSettings";
import {User} from "./models/user";
import {registerWhoamiTool} from "./mcp/tools";
import "./types/models/organizationSettingsTypes";
import {buildBetterAuthConfig, getWebOrigins} from "./utils/betterAuthConfig";
import {connectToMongoDB} from "./utils/database";

const isDeployed = process.env.NODE_ENV === "production";
const publicApiUrl = process.env.PUBLIC_API_URL ?? process.env.BETTER_AUTH_URL;

registerWhoamiTool();

export const start = async (skipListen = false): Promise<express.Application> => {
  await connectToMongoDB();

  logger.info(\`Starting ${args.appDisplayName} MCP server on port \${process.env.PORT || 4000}\`);

  if (!isDeployed) {
    checkModelsStrict();
  }

  await access.roles.seedDefaults();

  const betterAuthConfig = buildBetterAuthConfig();

  const terraApp = new TerrenoApp({
    accessControl: access,
    corsOrigin: getWebOrigins(),
    loggingOptions: {
      disableConsoleColors: isDeployed,
      level: "debug",
      logRequests: !isDeployed,
    },
    mcpRequestLog: {enabled: true, retentionDays: 30},
    mcpServiceTokens: {enabled: true, publicMcpUrl: publicApiUrl},
    mcpToolSettings: true,
    organizations: {
      settingsSchema: organizationSettingsSchema,
    },
    rateLimit: isDeployed ? {trustProxy: 1} : false,
    skipListen,
    // biome-ignore lint/suspicious/noExplicitAny: User model type mismatch
    userModel: User as any,
  }).configure(AppConfiguration);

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
            // biome-ignore lint/suspicious/noExplicitAny: User model type mismatch
            model: User as any,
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

export const generateMcpServerFiles = (args: BootstrapArgs): GeneratedFile[] => {
  const backendDir = "backend";
  return [
    {content: generateRootGitignore(), path: ".gitignore"},
    {content: generateMcpReadme(args), path: "README.md"},
    {content: generateRootDockerignore(), path: ".dockerignore"},
    {content: generateRootDockerfile(), path: "Dockerfile"},
    {content: generateEditorMcpConfig(args), path: ".mcp.json"},
    {content: generateMcpClaudeMd(args), path: "CLAUDE.md"},

    {content: generateMcpBackendPackageJson(args), path: `${backendDir}/package.json`},
    {content: generateBackendTsConfig(), path: `${backendDir}/tsconfig.json`},
    {content: generateBackendBiomeJsonc(), path: `${backendDir}/biome.jsonc`},
    {content: generateBackendIndex(), path: `${backendDir}/src/index.ts`},
    {content: generateMcpBackendAccess(), path: `${backendDir}/src/access.ts`},
    {content: generateMcpBackendServer(args), path: `${backendDir}/src/server.ts`},
    {content: generateMcpBackendTools(), path: `${backendDir}/src/mcp/tools.ts`},
    {content: generateBackendDatabase(args), path: `${backendDir}/src/utils/database.ts`},
    {content: generateBackendSeed(args), path: `${backendDir}/src/scripts/seed.ts`},
    {
      content: generateBackendBetterAuthConfig(args),
      path: `${backendDir}/src/utils/betterAuthConfig.ts`,
    },
    {content: generateBackendEnv(args), path: `${backendDir}/.env`},
    {content: generateBackendEnvExample(args), path: `${backendDir}/.env.example`},
    {content: generateBackendModelPlugins(), path: `${backendDir}/src/models/modelPlugins.ts`},
    {content: generateBackendUserModel(), path: `${backendDir}/src/models/user.ts`},
    {
      content: generateBackendOrganizationSettings(),
      path: `${backendDir}/src/models/organizationSettings.ts`,
    },
    {
      content: generateBackendAppConfiguration(args),
      path: `${backendDir}/src/models/appConfiguration.ts`,
    },
    {content: generateBackendModelsIndex(), path: `${backendDir}/src/models/index.ts`},
    {content: generateBackendUserRoutes(), path: `${backendDir}/src/api/users.ts`},
    {content: generateBackendTypes(), path: `${backendDir}/src/types/index.ts`},
    {content: generateBackendTypesModels(), path: `${backendDir}/src/types/models/index.ts`},
    {content: generateBackendUserTypes(), path: `${backendDir}/src/types/models/userTypes.ts`},
    {
      content: generateBackendOrganizationSettingsTypes(),
      path: `${backendDir}/src/types/models/organizationSettingsTypes.ts`,
    },

    {content: generateBackendCiWorkflow(args), path: ".github/workflows/backend-ci.yml"},
  ];
};
