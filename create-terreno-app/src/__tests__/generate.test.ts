import {describe, test} from "bun:test";
import {resolve} from "node:path";
import {assert} from "chai";
import rootPackageJson from "../../../package.json" with {type: "json"};
import packageJson from "../../package.json" with {type: "json"};
import {
  API_SDK_SCRIPT,
  BETTER_AUTH_VERSION,
  BSON_VERSION,
  generateAllFiles,
  MONGODB_VERSION,
  MONGOOSE_VERSION,
  PLAYWRIGHT_MCP_PACKAGE_VERSION,
} from "../generate.js";

const EXPECTED_PATHS = [
  ".cursor/mcp.json",
  ".cursorrules",
  ".dockerignore",
  ".github/workflows/backend-ci.yml",
  ".github/workflows/frontend-ci.yml",
  ".gitignore",
  ".mcp.json",
  "CLAUDE.md",
  "Dockerfile",
  "README.md",
  "backend/.env",
  "backend/.env.example",
  "backend/biome.jsonc",
  "backend/bunfig.toml",
  "backend/package.json",
  "backend/src/access.ts",
  "backend/src/api/todos.test.ts",
  "backend/src/api/todos.ts",
  "backend/src/api/users.ts",
  "backend/src/index.ts",
  "backend/src/instrument.ts",
  "backend/src/models/appConfiguration.ts",
  "backend/src/models/modelPlugins.ts",
  "backend/src/models/organizationSettings.ts",
  "backend/src/models/todo.ts",
  "backend/src/models/user.ts",
  "backend/src/rbacRoles.ts",
  "backend/src/scripts/seed.test.ts",
  "backend/src/scripts/seed.ts",
  "backend/src/server.test.ts",
  "backend/src/server.ts",
  "backend/src/tests/setup.ts",
  "backend/src/types/expressUser.ts",
  "backend/src/types/models/organizationSettingsTypes.ts",
  "backend/src/types/models/todoTypes.ts",
  "backend/src/types/models/userTypes.ts",
  "backend/src/utils/betterAuthConfig.ts",
  "backend/src/utils/database.test.ts",
  "backend/src/utils/database.ts",
  "backend/tsconfig.json",
  "frontend/.env",
  "frontend/.env.example",
  "frontend/app.json",
  "frontend/app/(tabs)/_layout.tsx",
  "frontend/app/(tabs)/admin/_layout.tsx",
  "frontend/app/(tabs)/admin/configuration.tsx",
  "frontend/app/(tabs)/admin/index.tsx",
  "frontend/app/(tabs)/index.tsx",
  "frontend/tests/todosScreen.test.tsx",
  "frontend/bunfig.toml",
  "frontend/e2e/helpers/login.ts",
  "frontend/e2e/todos.spec.ts",
  "frontend/hooks/useSyncDbReady.ts",
  "frontend/playwright.config.ts",
  "frontend/store/syncDbSdk.ts",
  "frontend/tests/testPreload.ts",
  "frontend/app/(tabs)/profile.tsx",
  "frontend/app/+not-found.tsx",
  "frontend/app/_layout.tsx",
  "frontend/app/login.tsx",
  "frontend/app/settings/security.tsx",
  "frontend/app/signup.tsx",
  "frontend/biome.jsonc",
  "frontend/constants/theme.ts",
  "frontend/eas.json",
  "frontend/lib/betterAuth.ts",
  "frontend/lib/errorTracking.ts",
  "frontend/metro.config.js",
  "frontend/package.json",
  "frontend/store/apiClient.ts",
  "frontend/store/apiSdk.ts",
  "frontend/store/syncdb.ts",
  "frontend/tsconfig.json",
  "frontend/utils/errorReporting.ts",
  "package.json",
  "pier.toml",
];
const TERRENO_RANGE = `^${packageJson.version}`;

describe("generateAllFiles", () => {
  test("returns backend, frontend, CI, MCP, and seed files", () => {
    const files = generateAllFiles({
      appDisplayName: "My App",
      appName: "my-app",
    });
    const paths = files.map((file) => file.path);

    // The TerrenoRegister augmentation file is the one extra file; its path is the
    // implementation's choice, so it is located by content below.
    const augmentation = files.filter((file) => file.content.includes("interface TerrenoRegister"));
    assert.lengthOf(augmentation, 1);
    assert.deepEqual(
      paths.filter((path) => path !== augmentation[0].path).toSorted(),
      EXPECTED_PATHS.toSorted()
    );
  });

  test("generated backend has no `as unknown as` cast", () => {
    const files = generateAllFiles({appDisplayName: "My App", appName: "my-app"});
    const offenders = files
      .filter((file) => file.path.startsWith("backend/"))
      .filter((file) => /as\s+unknown\s+as/.test(file.content))
      .map((file) => file.path);

    assert.deepEqual(offenders, []);
  });

  test("generated app has no `as unknown as` cast in any source file", () => {
    const files = generateAllFiles({appDisplayName: "My App", appName: "my-app"});
    const offenders = files
      .filter((file) => /\.(ts|tsx)$/.test(file.path))
      .filter((file) => /as\s+unknown\s+as/.test(file.content))
      .map((file) => file.path);

    assert.deepEqual(offenders, []);
  });

  test("generated backend passes the user model with no `as any` cast", () => {
    const files = generateAllFiles({appDisplayName: "My App", appName: "my-app"});
    const offenders = files
      .filter((file) => file.path.startsWith("backend/"))
      .filter((file) => /\bUser\s+as\s+any\b/.test(file.content))
      .map((file) => file.path);

    assert.deepEqual(offenders, []);
  });

  test("one backend file augments TerrenoRegister with user: UserDocument", () => {
    const files = generateAllFiles({appDisplayName: "My App", appName: "my-app"});
    const matches = files.filter(
      (file) =>
        file.path.startsWith("backend/") &&
        file.content.includes('declare module "@terreno/api"') &&
        file.content.includes("interface TerrenoRegister")
    );

    assert.lengthOf(matches, 1);
    assert.match(matches[0].content, /user:\s*UserDocument/);
  });

  test("pins every generated @terreno/* dependency to ^PACKAGE_VERSION", () => {
    const files = generateAllFiles({
      appDisplayName: "Pin App",
      appName: "pin-app",
    });

    const backendPackageJson = JSON.parse(
      files.find((file) => file.path === "backend/package.json")?.content ?? "{}"
    ) as {dependencies: Record<string, string>};
    const frontendPackageJson = JSON.parse(
      files.find((file) => file.path === "frontend/package.json")?.content ?? "{}"
    ) as {dependencies: Record<string, string>};

    assert.deepInclude(backendPackageJson.dependencies, {
      "@terreno/admin-backend": TERRENO_RANGE,
      "@terreno/api": TERRENO_RANGE,
    });
    assert.deepInclude(frontendPackageJson.dependencies, {
      "@terreno/admin-frontend": TERRENO_RANGE,
      "@terreno/syncdb": TERRENO_RANGE,
      "@terreno/ui": TERRENO_RANGE,
    });
  });

  test("pins Expo native modules to SDK 57 majors", () => {
    const files = generateAllFiles({
      appDisplayName: "Expo App",
      appName: "expo-app",
    });
    const frontendPackageJson = JSON.parse(
      files.find((file) => file.path === "frontend/package.json")?.content ?? "{}"
    ) as {dependencies: Record<string, string>};

    assert.equal(frontendPackageJson.dependencies.expo, "~58.0.14");
    assert.equal(frontendPackageJson.dependencies["expo-router"], "~58.0.23");
    assert.equal(frontendPackageJson.dependencies["expo-constants"], "~58.0.12");
    // @better-auth/expo imports expo-network when the auth client is created, and nothing else
    // installs it since @terreno/rtk was removed, so a clean install without it crashes on launch.
    assert.equal(frontendPackageJson.dependencies["expo-network"], "~58.0.3");
    assert.equal(frontendPackageJson.dependencies["expo-sqlite"], "~58.0.13");
  });

  test("generates the default MCP server configuration", () => {
    const files = generateAllFiles({
      appDisplayName: "Default MCP",
      appName: "default-mcp",
    });
    const mcpJson = JSON.parse(
      files.find((file) => file.path === ".cursor/mcp.json")?.content ?? "{}"
    ) as {
      mcpServers: Record<string, {args?: string[]; command?: string; type?: string; url?: string}>;
    };

    assert.equal(mcpJson.mcpServers.terreno.url, "https://mcp.terreno.app/mcp");
    assert.deepEqual(mcpJson.mcpServers.expo, {
      type: "http",
      url: "https://mcp.expo.dev/mcp",
    });
    assert.deepEqual(mcpJson.mcpServers.playwright.args, [
      "-y",
      `@playwright/mcp@${PLAYWRIGHT_MCP_PACKAGE_VERSION}`,
    ]);
    assert.equal(mcpJson.mcpServers["terreno-local"].command, "bunx");
    assert.deepEqual(mcpJson.mcpServers["terreno-local"].args, [
      "-p",
      "@terreno/mcp",
      "terreno-mcp-local",
    ]);
  });

  test("writes the same MCP servers for Claude Code as for Cursor", () => {
    const files = generateAllFiles({
      appDisplayName: "Claude MCP",
      appName: "claude-mcp",
    });
    const cursorJson = files.find((file) => file.path === ".cursor/mcp.json")?.content;
    const claudeJson = files.find((file) => file.path === ".mcp.json")?.content;

    assert.isString(claudeJson);
    assert.equal(claudeJson, cursorJson);
  });

  test("uses a custom MCP server URL", () => {
    const files = generateAllFiles({
      appDisplayName: "Custom MCP",
      appName: "custom-mcp",
      mcpServerUrl: "https://custom.mcp.example.com",
    });
    const mcpJson = JSON.parse(
      files.find((file) => file.path === ".cursor/mcp.json")?.content ?? "{}"
    ) as {mcpServers: {terreno: {url: string}}};

    assert.equal(mcpJson.mcpServers.terreno.url, "https://custom.mcp.example.com/mcp");
  });

  test("includes a consumer backend Dockerfile with PORT and /health", () => {
    const files = generateAllFiles({
      appDisplayName: "Deploy App",
      appName: "deploy-app",
    });
    const dockerfile = files.find((file) => file.path === "Dockerfile")?.content ?? "";
    const dockerignore = files.find((file) => file.path === ".dockerignore")?.content ?? "";
    const backendPackageJson = JSON.parse(
      files.find((file) => file.path === "backend/package.json")?.content ?? "{}"
    ) as {scripts: Record<string, string>};

    assert.include(dockerfile, "FROM oven/bun:1.4.4-slim");
    assert.include(dockerfile, "ENV PORT=8080");
    assert.include(dockerfile, "EXPOSE 8080");
    assert.include(dockerfile, `CMD curl -fsS "http://127.0.0.1:\${PORT}/health"`);
    assert.include(dockerfile, 'CMD ["bun", "run", "start"]');
    assert.equal(backendPackageJson.scripts.start, "bun run src/index.ts");
    assert.notInclude(dockerfile, "example-backend");
    assert.notInclude(dockerfile, "COPY . .");
    assert.notInclude(dockerfile, "@terreno/api compile");
    assert.include(dockerignore, "backend/.env");
    assert.include(dockerignore, "frontend/.env");
  });

  test("writes env examples alongside local .env defaults", () => {
    const files = generateAllFiles({
      appDisplayName: "Env App",
      appName: "env-app",
    });
    const backendEnv = files.find((file) => file.path === "backend/.env")?.content ?? "";
    const backendEnvExample =
      files.find((file) => file.path === "backend/.env.example")?.content ?? "";
    const frontendEnv = files.find((file) => file.path === "frontend/.env")?.content ?? "";
    const frontendEnvExample =
      files.find((file) => file.path === "frontend/.env.example")?.content ?? "";

    assert.include(backendEnv, "MONGO_URI=mongodb://127.0.0.1:27017/env_app?replicaSet=rs0");
    assert.include(backendEnv, "PORT=4000");
    // TerrenoApp registers POST /__terreno/browser-logs only when NODE_ENV=development.
    assert.include(backendEnv, "\nNODE_ENV=development\n");
    assert.include(backendEnvExample, "MONGO_URI=");
    assert.include(backendEnvExample, "BETTER_AUTH_SECRET=");
    assert.include(backendEnvExample, "PORT=8080");
    assert.include(backendEnvExample, "NODE_ENV=production");

    assert.include(frontendEnv, "EXPO_PUBLIC_API_URL=http://localhost:4000");
    assert.include(frontendEnvExample, "EXPO_PUBLIC_API_URL=");
  });

  test("README documents local run, deploy, and Terreno how-to links", () => {
    const files = generateAllFiles({
      appDisplayName: "Readme App",
      appName: "readme-app",
    });
    const readme = files.find((file) => file.path === "README.md")?.content ?? "";

    assert.include(readme, "Readme App");
    assert.include(readme, "bun run dev");
    assert.include(readme, "bun run seed");
    assert.include(readme, "bun run web");
    assert.include(readme, "docker build");
    assert.include(
      readme,
      "https://github.com/TerrenoLabs/terreno/blob/master/docs/explanation/deployment-baseline.md"
    );
    assert.include(
      readme,
      "https://github.com/TerrenoLabs/terreno/blob/master/docs/how-to/deploy-backend-to-cloud-run.md"
    );
    assert.include(
      readme,
      "https://github.com/TerrenoLabs/terreno/blob/master/docs/how-to/build-for-web.md"
    );
    assert.include(
      readme,
      "https://github.com/TerrenoLabs/terreno/blob/master/docs/how-to/set-up-terreno-mcp.md"
    );
    assert.include(readme, "terreno-mcp-local");
  });

  test("declares mongodb as a direct backend dependency for Better Auth ESM resolution", () => {
    const files = generateAllFiles({
      appDisplayName: "Mongo App",
      appName: "mongo-app",
    });
    const backendPackageJson = JSON.parse(
      files.find((file) => file.path === "backend/package.json")?.content ?? "{}"
    ) as {dependencies: Record<string, string>};

    assert.equal(backendPackageJson.dependencies.mongodb, MONGODB_VERSION);
    assert.notInclude(backendPackageJson.dependencies.mongodb, "^");
    assert.notProperty(backendPackageJson.dependencies, "bson");
  });

  test("pins backend Mongo stack for Bun (exact mongoose + mongodb/bson overrides)", () => {
    const files = generateAllFiles({
      appDisplayName: "Mongo App",
      appName: "mongo-app",
    });
    const backendPackageJson = JSON.parse(
      files.find((file) => file.path === "backend/package.json")?.content ?? "{}"
    ) as {
      dependencies: Record<string, string>;
      overrides?: Record<string, string>;
    };

    assert.equal(MONGOOSE_VERSION, "9.7.4");
    assert.equal(MONGODB_VERSION, "7.2.0");
    assert.equal(BSON_VERSION, "7.2.0");
    assert.equal(MONGOOSE_VERSION, rootPackageJson.catalog.mongoose);
    assert.equal(MONGODB_VERSION, rootPackageJson.overrides.mongodb);
    assert.equal(BSON_VERSION, rootPackageJson.overrides.bson);
    assert.equal(backendPackageJson.dependencies.mongoose, "9.7.4");
    assert.notInclude(backendPackageJson.dependencies.mongoose, "^");
    assert.deepEqual(backendPackageJson.overrides, {
      bson: "7.2.0",
      mongodb: "7.2.0",
    });
  });

  test("generated CI installs before a lockfile exists", () => {
    const files = generateAllFiles({
      appDisplayName: "CI App",
      appName: "ci-app",
    });

    for (const path of [".github/workflows/backend-ci.yml", ".github/workflows/frontend-ci.yml"]) {
      const workflow = files.find((file) => file.path === path)?.content ?? "";
      assert.include(workflow, "run: bun install");
      assert.notInclude(workflow, "--frozen-lockfile");
    }
    assert.notInclude(
      files.map((file) => file.path),
      "bun.lock",
      "generator does not emit an install-resolved lockfile"
    );
  });

  test("generated backend registers /health via @terreno/api-health", () => {
    const files = generateAllFiles({
      appDisplayName: "Health App",
      appName: "health-app",
    });
    const backendPackageJson = JSON.parse(
      files.find((file) => file.path === "backend/package.json")?.content ?? "{}"
    ) as {dependencies: Record<string, string>};
    const server = files.find((file) => file.path === "backend/src/server.ts")?.content ?? "";

    assert.deepInclude(backendPackageJson.dependencies, {
      "@terreno/api-health": TERRENO_RANGE,
    });
    assert.include(server, "HealthApp");
    assert.include(server, "@terreno/api-health");
    assert.include(server, "mongoose.connection.readyState");
    assert.include(server, "healthy: mongoConnected");
    assert.include(server, "process.env.PORT");
  });

  test("generated backend enables organizations with typed settings", () => {
    const files = generateAllFiles({
      appDisplayName: "Org App",
      appName: "org-app",
    });
    const access = files.find((file) => file.path === "backend/src/access.ts")?.content ?? "";
    const server = files.find((file) => file.path === "backend/src/server.ts")?.content ?? "";
    const settings =
      files.find((file) => file.path === "backend/src/models/organizationSettings.ts")?.content ??
      "";

    assert.include(access, "organizations: true");
    assert.include(server, "settingsSchema: organizationSettingsSchema");
    assert.include(server, "Membership.findActiveForUser");
    assert.include(settings, "createOrganizationSettingsSchema");
  });

  test("generated backend server returns express.Application from TerrenoApp.start()", () => {
    const server = generateAllFiles({
      appDisplayName: "Start App",
      appName: "start-app",
    }).find((file) => file.path === "backend/src/server.ts")?.content;

    assert.include(server, "const terraApp = new TerrenoApp");
    assert.include(server, "rateLimit: isDeployed ? {trustProxy: 1} : false");
    assert.include(server, "return terraApp");
    assert.include(server, ".start();");
    assert.notInclude(server, "return app;");
  });

  test("generated backend server lets RealtimeApp use the registered BetterAuthApp", () => {
    const server =
      generateAllFiles({
        appDisplayName: "Realtime App",
        appName: "realtime-app",
      }).find((file) => file.path === "backend/src/server.ts")?.content ?? "";

    assert.include(server, "new BetterAuthApp(");
    assert.include(server, "new RealtimeApp(");
    assert.notInclude(server, "createBetterAuth(", "no second Better Auth instance");
    assert.notInclude(server, "getMongoClientFromMongoose");
    assert.notInclude(server, "betterAuth:", "RealtimeApp finds the registered BetterAuthApp");
  });

  test("generated users router passes User to modelRouter without a cast", () => {
    const users = generateAllFiles({
      appDisplayName: "Users App",
      appName: "users-app",
    }).find((file) => file.path === "backend/src/api/users.ts")?.content;

    assert.include(users, 'modelRouter("/users", User,');
    assert.notInclude(users, "as unknown as");
    assert.include(users, "list: [Permissions.IsAdmin]");
    assert.include(users, "read: [Permissions.IsAdmin]");
    assert.notInclude(users, "list: [Permissions.IsAuthenticated]");
    assert.notInclude(users, "read: [Permissions.IsAuthenticated]");
  });

  test("generated Better Auth config requires BETTER_AUTH_SECRET", () => {
    const config = generateAllFiles({
      appDisplayName: "Secret App",
      appName: "secret-app",
    }).find((file) => file.path === "backend/src/utils/betterAuthConfig.ts")?.content;

    assert.include(config, "BETTER_AUTH_SECRET is required");
    assert.notInclude(config, "DEFAULT_BETTER_AUTH_SECRET");
    assert.notInclude(config, "secret-app-better-auth-secret-dev-only-32chars");
  });

  test("generated userTypes carry no passport-local-mongoose model types", () => {
    const userTypes = generateAllFiles({
      appDisplayName: "Types App",
      appName: "types-app",
    }).find((file) => file.path === "backend/src/types/models/userTypes.ts")?.content;

    assert.notInclude(userTypes, "passport-local-mongoose");
    assert.notInclude(userTypes, "PassportLocalMongooseModel");
    assert.notInclude(userTypes, "PassportLocalMongooseDocument");
    assert.notInclude(userTypes, "mongoose.PassportLocalModel");
    assert.notInclude(userTypes, "mongoose.PassportLocalDocument");
  });
});

describe("generated frontend Terreno 58 compatibility", () => {
  const files = generateAllFiles({
    appDisplayName: "Compat App",
    appName: "compat-app",
  });

  const read = (path: string): string => files.find((file) => file.path === path)?.content ?? "";

  test("tabs layout uses ColorValue and theme tokens for tab bar tint", () => {
    const layout = read("frontend/app/(tabs)/_layout.tsx");
    assert.include(layout, 'import type {ColorValue} from "react-native"');
    assert.include(layout, "color: ColorValue");
    assert.include(layout, "useTheme");
    assert.include(layout, "tabBarActiveTintColor: theme.surface.primary");
    assert.notInclude(layout, "@/constants/theme");
  });

  test("home and not-found screens use current @terreno/ui props", () => {
    const home = read("frontend/app/(tabs)/index.tsx");
    const notFound = read("frontend/app/+not-found.tsx");

    assert.include(home, 'color={completed ? "secondaryLight" : "primary"}');
    assert.notInclude(home, 'color="secondary"');

    assert.include(notFound, 'flex="grow"');
    assert.include(notFound, "<Heading");
    assert.notInclude(notFound, "weight=");
    assert.notInclude(notFound, "flex={1}");
  });

  test("admin screens bind auth through AdminProvider with the shared auth provider", () => {
    const apiClient = read("frontend/store/apiClient.ts");
    const adminLayout = read("frontend/app/(tabs)/admin/_layout.tsx");
    const adminIndex = read("frontend/app/(tabs)/admin/index.tsx");
    const adminConfig = read("frontend/app/(tabs)/admin/configuration.tsx");

    assert.include(apiClient, "export const getAdminAuthHeaders");
    assert.include(apiClient, "await authProvider.getToken()");
    assert.include(adminLayout, "<AdminProvider");
    assert.include(adminLayout, 'import {getAdminAuthHeaders} from "@/store/apiClient"');
    assert.include(adminLayout, 'import {baseUrl} from "@terreno/syncdb/config"');
    assert.include(adminLayout, "getAuthHeaders={getAdminAuthHeaders}");
    assert.include(adminLayout, "apiOrigin={baseUrl}");
    assert.notInclude(adminIndex, "api=");
    assert.notInclude(adminConfig, "api=");
  });

  test("request client shares the syncdb auth provider and sends app headers", () => {
    const apiClient = read("frontend/store/apiClient.ts");
    const syncdb = read("frontend/store/syncdb.ts");
    const betterAuth = read("frontend/lib/betterAuth.ts");

    assert.include(apiClient, 'from "@terreno/syncdb/api"');
    assert.include(apiClient, 'import {appHeaders, baseUrl} from "@terreno/syncdb/config"');
    assert.include(apiClient, 'import {authProvider} from "@/store/syncdb"');
    assert.include(apiClient, 'credentials: "include"');
    assert.include(apiClient, "headers: appHeaders");
    assert.include(syncdb, "export const authProvider = betterAuthAdapter(");
    assert.include(syncdb, "bridgeBetterAuthReactClient(betterAuthClient)");
    assert.include(syncdb, 'import {baseUrl} from "@terreno/syncdb/config"');
    assert.include(
      betterAuth,
      'import {createBetterAuthClient, createRememberedAccountsStore} from "@terreno/syncdb/auth"'
    );
    assert.include(betterAuth, 'storagePrefix: "compat-app"');
  });

  test("root layout provides session and request client without Redux", () => {
    const layout = read("frontend/app/_layout.tsx");
    const login = read("frontend/app/login.tsx");
    const signup = read("frontend/app/signup.tsx");

    assert.include(layout, 'import {SessionProvider, useSession} from "@terreno/syncdb/auth"');
    assert.include(layout, "<ApiClientProvider client={apiClient}>");
    assert.include(layout, "authClient={betterAuthClient}");
    assert.include(layout, "onLogout={apiClient.reset}");
    assert.include(layout, "syncDbs={SYNC_DBS}");
    assert.include(layout, "const {userId, isLoading: isAuthLoading} = useSession();");
    assert.include(layout, "<SyncDbProvider client={syncDb}>");
    assert.include(layout, 'import {installDevConsoleLogger} from "@terreno/syncdb/app"');
    assert.include(layout, "installDevConsoleLogger({baseUrl});");
    assert.include(layout, 'import {registerTerrenoDevStorage} from "@terreno/syncdb"');
    assert.include(layout, "registerTerrenoDevStorage({asyncStorage: true});");
    assert.notInclude(layout, "PersistGate");
    for (const screen of [login, signup]) {
      assert.include(screen, "const {refresh} = useSession();");
      assert.include(screen, "await refresh();");
      assert.notInclude(screen, "dispatch");
    }
  });

  test("auth screens give browsers autofill hints instead of turning autofill off", () => {
    const login = read("frontend/app/login.tsx");
    const signup = read("frontend/app/signup.tsx");

    assert.notInclude(login, "fields=", "TerrenoLoginScreen's default fields carry the hints");
    assert.include(signup, '{autoComplete: "email", label: "Email"');
    assert.notInclude(login, 'autoComplete: "off"');
    assert.notInclude(signup, 'autoComplete: "off"');
  });

  test("profile screen uses generated /auth/me hooks and session logout", () => {
    const profile = read("frontend/app/(tabs)/profile.tsx");

    assert.include(
      profile,
      'import {useGetAuthMeQuery, usePatchAuthMeMutation} from "@/store/apiSdk"'
    );
    assert.include(profile, "const {data: user, isLoading} = useGetAuthMeQuery();");
    assert.include(profile, "const {logout} = useSession();");
    assert.include(profile, "await updateProfile({name: value}).unwrap();");
    assert.notInclude(profile, "profile?.data");
  });

  test("api-sdk script regenerates store/apiSdk.ts with the syncdb codegen", () => {
    const apiSdk = read("frontend/store/apiSdk.ts");
    const frontendPackageJson = JSON.parse(read("frontend/package.json")) as {
      scripts: Record<string, string>;
    };

    assert.equal(frontendPackageJson.scripts["api-sdk"], API_SDK_SCRIPT);
    assert.include(API_SDK_SCRIPT, "terreno-syncdb-codegen");
    assert.include(API_SDK_SCRIPT, "--api-out ./store/apiSdk.ts");
    assert.equal(frontendPackageJson.scripts.sdk, "bun run api-sdk && bun run sync-sdk");
    assert.include(apiSdk, "GENERATED by @terreno/syncdb (terreno-syncdb-codegen --api-out)");
    assert.include(apiSdk, "export const useGetAuthMeQuery = (");
    assert.include(apiSdk, "export const usePatchAuthMeMutation = (");
    assert.include(apiSdk, 'from "@terreno/syncdb/react"');
  });

  test("frontend has no Redux, @terreno/rtk, or RTK codegen", () => {
    const frontendPackageJson = JSON.parse(read("frontend/package.json")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const deps = {...frontendPackageJson.dependencies, ...frontendPackageJson.devDependencies};

    for (const name of [
      "@reduxjs/toolkit",
      "@rtk-query/codegen-openapi",
      "@terreno/rtk",
      "react-redux",
      "redux-persist",
    ]) {
      assert.notProperty(deps, name);
    }
    assert.equal(frontendPackageJson.dependencies["better-auth"], BETTER_AUTH_VERSION);
    assert.equal(frontendPackageJson.dependencies["@better-auth/expo"], BETTER_AUTH_VERSION);
    assert.equal(BETTER_AUTH_VERSION, rootPackageJson.catalog["better-auth"]);
    assert.equal(
      frontendPackageJson.dependencies["@better-auth/passkey"],
      rootPackageJson.catalog["@better-auth/passkey"]
    );
    assert.equal(frontendPackageJson.dependencies["@modelcontextprotocol/client"], "^2.0.0");
    assert.property(frontendPackageJson.dependencies, "expo-secure-store");

    const forbidden =
      /@terreno\/rtk|@reduxjs\/toolkit|react-redux|redux-persist|openApiSdk|@rtk-query/;
    for (const file of files.filter((candidate) => candidate.path.startsWith("frontend/"))) {
      assert.notMatch(file.content, forbidden, file.path);
    }
  });

  test("tsconfigs use no TypeScript 6 deprecated options", () => {
    const tsconfigPaths = ["backend/tsconfig.json", "frontend/tsconfig.json"];

    for (const tsconfigPath of tsconfigPaths) {
      const {compilerOptions} = JSON.parse(read(tsconfigPath)) as {
        compilerOptions: Record<string, unknown>;
      };
      const moduleResolution = String(compilerOptions.moduleResolution ?? "").toLowerCase();
      const target = String(compilerOptions.target ?? "").toLowerCase();

      assert.notProperty(compilerOptions, "baseUrl", tsconfigPath);
      assert.notProperty(compilerOptions, "downlevelIteration", tsconfigPath);
      assert.notProperty(compilerOptions, "ignoreDeprecations", tsconfigPath);
      assert.notInclude(["node", "node10", "classic"], moduleResolution, tsconfigPath);
      assert.notEqual(target, "es5", tsconfigPath);
    }
  });

  test("frontend tsconfig resolves path aliases from its own directory", () => {
    const tsconfig = JSON.parse(read("frontend/tsconfig.json")) as {
      compilerOptions: {paths: Record<string, string[]>; types?: string[]};
      extends: string;
    };

    assert.equal(tsconfig.extends, "expo/tsconfig.base");
    assert.deepEqual(tsconfig.compilerOptions.paths["@/*"], ["./*"]);
    assert.notProperty(tsconfig.compilerOptions.paths, "@store");
    assert.include(tsconfig.compilerOptions.types ?? [], "bun");
  });
});

describe("generated auth suite", () => {
  const files = generateAllFiles({
    appDisplayName: "Suite App",
    appName: "suite-app",
  });

  const read = (path: string): string => {
    const file = files.find((candidate) => candidate.path === path);
    assert.isDefined(file, path);
    return file?.content ?? "";
  };

  test("backend config turns on linking, 2FA, passkeys, last method, multi-session, and native apps", () => {
    const config = read("backend/src/utils/betterAuthConfig.ts");

    assert.include(config, 'export const APP_NAME = "Suite App";');
    assert.include(config, 'process.env.AUTH_ACCOUNT_LINKING || "verified-email"');
    assert.include(config, "accountLinking: {mode: getAccountLinkingMode()}");
    assert.include(config, "twoFactor: {issuer: APP_NAME, trustDeviceDays: 30}");
    assert.include(config, "lastLoginMethod: true");
    assert.include(config, "multiSession: {}");
    assert.include(config, "nativeApps: true");
    assert.include(config, 'process.env.AUTH_SIGN_UP || "open"');
    assert.include(config, "signUp: {mode: getSignUpMode()}");
    assert.include(config, "publicAppUrl: getFrontendUrl()");
  });

  test("backend passkeys bind to FRONTEND_URL and stay off in production on a loopback URL", () => {
    const config = read("backend/src/utils/betterAuthConfig.ts");

    assert.include(config, "process.env.FRONTEND_URL || DEFAULT_FRONTEND_URL");
    assert.include(config, "process.env.PASSKEY_RP_ID || frontend.hostname");
    assert.include(config, "return {origin: [...origins], rpID, rpName: APP_NAME};");
    assert.include(config, 'process.env.NODE_ENV !== "production"');
    assert.include(config, "LOOPBACK_HOSTS.has(new URL(passkey.origin[0]).hostname)");
    assert.include(config, "config.passkey = passkey;");
  });

  test("User schema stores RBAC roles so the seeded admin's operator role is saved", () => {
    const userModel = read("backend/src/models/user.ts");
    const userTypes = read("backend/src/types/models/userTypes.ts");
    const seed = read("backend/src/scripts/seed.ts");

    assert.include(userModel, 'import {rbacUserPlugin} from "@terreno/api";');
    assert.include(
      userModel,
      "userSchema.plugin(rbacUserPlugin, {defaultRoles: [DEFAULT_USER_ROLE]});"
    );
    assert.isBelow(
      userModel.indexOf("userSchema.plugin(rbacUserPlugin"),
      userModel.indexOf("mongoose.model<UserDocument, UserModel>")
    );
    assert.include(userTypes, "roles: string[];");
    assert.include(seed, '"operator"');
  });

  test("seed builds its own Better Auth instance with sign-up open", () => {
    const seed = read("backend/src/scripts/seed.ts");

    assert.include(seed, "config: {...config, signUp: undefined}");
  });

  test("profile leaves passwords to the Security screen and notes the email limit", () => {
    const profile = read("frontend/app/(tabs)/profile.tsx");

    assert.notInclude(profile, "New Password");
    assert.notInclude(profile, "handleSavePassword");
    assert.notInclude(profile, "password: value");
    assert.include(profile, "Better Auth keeps signing in with the old email");
  });

  test("backend registers AuditApp before AccountSecurityApp", () => {
    const server = read("backend/src/server.ts");

    assert.include(server, "new AuditApp()");
    assert.include(server, "new AccountSecurityApp({accessControl: access})");
    assert.isBelow(server.indexOf("new AuditApp()"), server.indexOf("new AccountSecurityApp("));
  });

  test("backend env files name the auth suite's settings", () => {
    const env = read("backend/.env");
    const envExample = read("backend/.env.example");

    assert.include(env, "FRONTEND_URL=http://localhost:8082");
    assert.include(envExample, "FRONTEND_URL=https://app.example.com");
    for (const name of ["PASSKEY_RP_ID=", "AUTH_ACCOUNT_LINKING=", "AUTH_SIGN_UP="]) {
      assert.include(envExample, name);
    }
  });

  test("frontend client enables the matching features and remembers the method only", () => {
    const betterAuthLib = read("frontend/lib/betterAuth.ts");

    assert.include(betterAuthLib, "features: {");
    assert.include(betterAuthLib, "lastLoginMethod: true");
    assert.include(betterAuthLib, "multiSession: true");
    assert.include(betterAuthLib, "passkey: true");
    assert.include(betterAuthLib, "twoFactor: true");
    assert.include(
      betterAuthLib,
      "export const rememberedAccounts = createRememberedAccountsStore({rememberIdentity: false});"
    );
  });

  test("login route renders the connected TerrenoLoginScreen and is its own OAuth return page", () => {
    const login = read("frontend/app/login.tsx");

    assert.include(login, "<TerrenoLoginScreen");
    assert.include(login, 'callbackURL="/login"');
    assert.include(login, "client={betterAuthClient}");
    assert.include(login, "error={error}");
    assert.include(login, "rememberIdentity={false}");
    assert.include(login, "rememberedAccounts={rememberedAccounts}");
    assert.include(login, "trustDeviceDays={30}");
    assert.include(login, "await refresh();");
    assert.notInclude(login, "signIn.email", "the controller signs in");
  });

  test("settings/security renders TerrenoAccountSecurityScreen behind the signed-in guard", () => {
    const security = read("frontend/app/settings/security.tsx");
    const layout = read("frontend/app/_layout.tsx");
    const profile = read("frontend/app/(tabs)/profile.tsx");

    assert.include(security, "<TerrenoAccountSecurityScreen");
    assert.include(security, 'callbackURL="/settings/security"');
    assert.include(security, "client={betterAuthClient}");
    assert.include(security, "linkError={error}");

    const signedInGuard = layout.indexOf("<Stack.Protected guard={Boolean(userId)}>");
    assert.isAbove(signedInGuard, -1);
    assert.isAbove(layout.indexOf('<Stack.Screen name="settings/security"'), signedInGuard);

    assert.include(profile, 'router.push("/settings/security")');
    assert.include(profile, 'testID="profile-security-button"');
  });
});

describe("generated error tracking", () => {
  const files = generateAllFiles({
    appDisplayName: "Track App",
    appName: "track-app",
  });
  const read = (path: string): string => files.find((file) => file.path === path)?.content ?? "";

  test("backend starts error tracking from @terreno/api/sentry before the server loads", () => {
    const instrument = read("backend/src/instrument.ts");
    const index = read("backend/src/index.ts");

    assert.include(instrument, 'import {initErrorTracking} from "@terreno/api/sentry";');
    assert.include(instrument, "initErrorTracking();");
    assert.notInclude(instrument, 'from "@terreno/api";');
    assert.isBelow(index.indexOf('import "./instrument"'), index.indexOf('import "./server"'));
    assert.include(index, 'import "./instrument"');
  });

  test("frontend starts error tracking from @terreno/syncdb/errorTracking before the router", () => {
    const helper = read("frontend/lib/errorTracking.ts");
    const layout = read("frontend/app/_layout.tsx");

    assert.include(helper, 'import {initErrorTracking} from "@terreno/syncdb/errorTracking";');
    assert.include(helper, "initErrorTracking();");
    const firstImport = layout.indexOf("import ");
    assert.equal(layout.indexOf('import "@/lib/errorTracking";'), firstImport);
  });

  test("documents SENTRY_DSN for the backend and the web DSN for the frontend", () => {
    assert.match(read("backend/.env.example"), /^SENTRY_DSN=$/m);
    assert.match(read("frontend/.env.example"), /^# EXPO_PUBLIC_SENTRY_DSN=/m);
    assert.notInclude(read("backend/.env"), "SENTRY_DSN");
  });

  test("pier.toml is valid TOML with a web DSN in public_env per environment", () => {
    const manifest = Bun.TOML.parse(read("pier.toml")) as {
      app: string;
      services: {api: {health: string; root: string; run: string}};
      static: {web: {public_env: Record<string, Record<string, string>>; root: string}};
    };

    assert.equal(manifest.app, "track-app");
    assert.equal(manifest.services.api.root, "backend");
    assert.equal(manifest.services.api.health, "/health");
    assert.equal(manifest.static.web.root, "frontend");
    for (const environment of ["staging", "production"]) {
      assert.property(manifest.static.web.public_env[environment], "EXPO_PUBLIC_SENTRY_DSN");
    }
  });

  test("pier.toml app name fits Pier's 2 to 20 character limit", () => {
    const manifest = Bun.TOML.parse(
      generateAllFiles({appDisplayName: "Long", appName: "a-very-long-application-name"}).find(
        (file) => file.path === "pier.toml"
      )?.content ?? ""
    ) as {app: string};

    assert.isAtMost(manifest.app.length, 20);
    assert.match(manifest.app, /^[a-z][a-z0-9-]*[a-z0-9]$/);
  });

  test("pier.toml app name is at least 2 characters for a one-letter app", () => {
    const manifest = Bun.TOML.parse(
      generateAllFiles({appDisplayName: "A", appName: "a"}).find(
        (file) => file.path === "pier.toml"
      )?.content ?? ""
    ) as {app: string};

    assert.isAtLeast(manifest.app.length, 2);
  });

  test("pier.toml gives the web build an API URL", () => {
    assert.match(
      read("pier.toml"),
      /build = "EXPO_PUBLIC_API_URL=https:\/\/[^ ]+ bunx expo export/
    );
  });

  test("metro stubs @sentry/react-native so native bundles resolve without it", () => {
    const metro = read("frontend/metro.config.js");

    assert.include(metro, 'moduleName === "@sentry/react-native"');
    assert.include(metro, 'return {type: "empty"}');
  });

  test("the @sentry/react range matches the one @terreno/syncdb is built against", () => {
    const frontend = JSON.parse(read("frontend/package.json")) as {
      dependencies: Record<string, string>;
    };

    assert.equal(
      frontend.dependencies["@sentry/react"],
      (rootPackageJson.catalog as Record<string, string>)["@sentry/react"]
    );
    assert.notProperty(frontend.dependencies, "@sentry/react-native");
  });

  test("the backend adds no @sentry pin of its own", () => {
    const backend = JSON.parse(read("backend/package.json")) as {
      dependencies: Record<string, string>;
    };

    assert.isEmpty(Object.keys(backend.dependencies).filter((name) => name.startsWith("@sentry/")));
  });
});

describe("generate resource readiness", () => {
  const files = generateAllFiles({appDisplayName: "My App", appName: "my-app"});
  const read = (path: string): string | undefined => files.find((f) => f.path === path)?.content;

  test("the tabs layout holds the terreno:tabs marker right before the profile tab", () => {
    const layout = read("frontend/app/(tabs)/_layout.tsx") ?? "";
    const lines = layout.split("\n");
    const marker = lines.findIndex((line) => line.includes("{/* terreno:tabs */}"));

    assert.isAtLeast(marker, 0);
    assert.include(lines.slice(marker + 1, marker + 3).join("\n"), "<Tabs.Screen");
    assert.include(lines.slice(marker + 1, marker + 5).join("\n"), 'name="profile"');
  });

  for (const path of ["README.md", "CLAUDE.md"]) {
    test(`${path} names terreno generate resource with a field example`, () => {
      const content = read(path) ?? "";

      assert.include(content, "terreno generate resource");
      assert.include(content, "bunx terreno generate resource Note --field title:String:required");
    });
  }

  test("a fresh scaffold's resource plan has no manual, conflict, or warning entry", async () => {
    // Loaded by path at run time: the planner lives outside this package's tsc rootDir.
    const modulePath = resolve(import.meta.dir, "../../../mcp-server/src/scaffold/planResource.ts");
    const {planResource} = (await import(modulePath)) as {
      planResource: (args: unknown) => {
        entries: {action: string}[];
        warnings: string[];
      };
    };
    const plan = planResource({
      project: {backendDir: "backend", frontendDir: "frontend", read},
      spec: {fields: [{name: "title", required: true, type: "String"}], name: "Note"},
    });

    assert.deepEqual(plan.warnings, []);
    assert.deepEqual(
      plan.entries.filter((e) => e.action !== "create" && e.action !== "edit"),
      []
    );
  });
});
