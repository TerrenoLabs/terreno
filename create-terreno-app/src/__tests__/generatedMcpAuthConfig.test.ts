import {afterAll, afterEach, beforeEach, describe, test} from "bun:test";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {assert} from "chai";
import {generateMcpServerFiles} from "../generateMcp.js";

/**
 * Checks the MCP scaffold's static auth shape: the generated betterAuthConfig.ts is loaded and
 * called against the workspace api source, and server.ts, .env, .env.example and seed.ts are
 * checked as text.
 */
interface GeneratedBetterAuthConfigModule {
  buildBetterAuthConfig: () => Record<string, unknown> | undefined;
  getWebOrigins: () => string[];
}

const API_SOURCE = resolve(import.meta.dir, "../../../api/src/index.ts");
const ENV_KEYS = [
  "AUTH_ACCOUNT_LINKING",
  "AUTH_PROVIDER",
  "AUTH_SIGN_UP",
  "BETTER_AUTH_SECRET",
  "CORS_ORIGINS",
  "FRONTEND_URL",
  "NODE_ENV",
  "PASSKEY_RP_ID",
  "PUBLIC_API_URL",
] as const;

const files = generateMcpServerFiles({appDisplayName: "Config MCP", appName: "config-mcp"});
const read = (path: string): string => {
  const file = files.find((candidate) => candidate.path === path);
  assert.isDefined(file, `missing generated file ${path}`);
  return (file as {content: string}).content;
};

const tempDir = mkdtempSync(join(tmpdir(), "cta-generated-mcp-config-"));
const configPath = join(tempDir, "betterAuthConfig.ts");
writeFileSync(
  configPath,
  read("backend/src/utils/betterAuthConfig.ts").replace(
    'from "@terreno/api"',
    `from ${JSON.stringify(API_SOURCE)}`
  )
);
// The generated config reads the console's sign-up switch; this test only needs the import to resolve.
writeFileSync(join(tempDir, "settings.ts"), "export const isSignUpOpen = async () => false;\n");
let generatedConfig: GeneratedBetterAuthConfigModule;
try {
  generatedConfig = (await import(configPath)) as GeneratedBetterAuthConfigModule;
} catch (error) {
  rmSync(tempDir, {force: true, recursive: true});
  throw error;
}

const savedEnv = new Map<string, string | undefined>();

describe("generated MCP betterAuthConfig", () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.BETTER_AUTH_SECRET = "generated-config-test-secret-0123456789";
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  afterAll(() => {
    rmSync(tempDir, {force: true, recursive: true});
  });

  test("derives baseURL, passkey and origins from PUBLIC_API_URL", () => {
    process.env.PUBLIC_API_URL = "https://mcp.example.com";

    const config = generatedConfig.buildBetterAuthConfig();

    assert.isDefined(config);
    if (!config) {
      return;
    }
    const passkey = config.passkey as {origin: string[]; rpID: string};
    assert.equal(config.baseURL, "https://mcp.example.com");
    assert.equal(passkey.rpID, "mcp.example.com");
    assert.include(passkey.origin, "https://mcp.example.com");
    assert.include(generatedConfig.getWebOrigins(), "https://mcp.example.com");
    assert.include(config.trustedOrigins as string[], "https://mcp.example.com");
  });

  test("falls back to http://localhost:4000 when PUBLIC_API_URL is unset", () => {
    const config = generatedConfig.buildBetterAuthConfig();

    assert.isDefined(config);
    if (!config) {
      return;
    }
    assert.equal(config.baseURL, "http://localhost:4000");
    assert.equal((config.passkey as {rpID: string}).rpID, "localhost");
    assert.include(generatedConfig.getWebOrigins(), "http://localhost:4000");
  });

  test("sign-up is closed and two-factor is configured", () => {
    const config = generatedConfig.buildBetterAuthConfig();

    const signUp = config?.signUp as {mode?: string; isOpen?: unknown} | undefined;
    assert.equal(signUp?.mode, "closed");
    assert.isFunction(signUp?.isOpen);
    assert.deepEqual(config?.twoFactor, {issuer: "Config MCP", trustDeviceDays: 30});
  });
});

describe("generated MCP scaffold text", () => {
  test("betterAuthConfig, .env and .env.example have no FRONTEND_URL or 8082", () => {
    for (const path of [
      "backend/src/utils/betterAuthConfig.ts",
      "backend/.env",
      "backend/.env.example",
    ]) {
      const content = read(path);
      assert.notInclude(content, "FRONTEND_URL", path);
      // `.env` holds random secrets that can contain "8082" by chance, so match the frontend URL.
      assert.notMatch(content, /localhost:8082/, path);
    }
  });

  test("server.ts configures mcpOAuth statically", () => {
    const server = read("backend/src/server.ts");

    assert.match(server, /consentUrl:[^\n]*\/console\/oauth\/consent/);
    // Dynamic client registration is on by default, so Cursor, Shade and other clients that
    // register themselves work without a host allowlist.
    assert.notInclude(server, "dynamicClientRegistration");
    assert.notInclude(server, "allowedRedirectHosts");
    assert.include(server, 'grants: "readWrite"');
    assert.include(server, "clientIdMetadataDocuments");
    assert.include(server, "https://claude.ai/oauth/mcp-oauth-client-metadata");
    assert.include(server, "https://claude.ai/oauth/claude-code-client-metadata");
    assert.include(server, "PUBLIC_API_URL is required in production");
    assert.include(server, "publicApiUrl");
    assert.notInclude(server, "MCP_OAUTH_ENABLED");
    assert.notInclude(server, "AUTH_SIGN_UP");
    assert.notInclude(server, "FRONTEND_URL");
  });

  test(".env and .env.example set PUBLIC_API_URL to localhost:4000", () => {
    assert.include(read("backend/.env"), "PUBLIC_API_URL=http://localhost:4000");
    assert.include(read("backend/.env.example"), "PUBLIC_API_URL=http://localhost:4000");
  });

  test(".env.example names the required variables", () => {
    const example = read("backend/.env.example");

    for (const name of [
      "BETTER_AUTH_SECRET",
      "MONGO_URI",
      "SEED_ADMIN_EMAIL",
      "SEED_ADMIN_PASSWORD",
    ]) {
      assert.include(example, name);
    }
  });

  test("seed.ts reads admin credentials from env and guards production", () => {
    const seed = read("backend/src/scripts/seed.ts");

    assert.include(seed, "SEED_ADMIN_EMAIL");
    assert.include(seed, "SEED_ADMIN_PASSWORD");
    assert.include(seed, 'NODE_ENV === "production"');
    assert.include(seed, "Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD");
    assert.include(seed, "admin@example.com");
    assert.include(seed, "testpassword123");
  });

  test("seed.ts creates no non-admin test user", () => {
    assert.notInclude(read("backend/src/scripts/seed.ts"), "test@example.com");
  });
});

describe("create-an-mcp-server how-to auth section", () => {
  const howTo = readFileSync(
    resolve(import.meta.dir, "../../../docs/how-to/create-an-mcp-server.md"),
    "utf8"
  );
  const authSection = howTo.split(/^## Auth\s*$/m)[1]?.split(/^## /m)[0] ?? "";

  test("has an Auth section with an env table naming PUBLIC_API_URL and SEED_ADMIN_*", () => {
    assert.isNotEmpty(authSection);
    assert.match(authSection, /^\|.*\|\s*$/m);
    assert.include(authSection, "PUBLIC_API_URL");
    assert.match(authSection, /SEED_ADMIN_/);
  });

  test("describes both consent pages and links the two related how-tos", () => {
    assert.include(authSection, "/console/oauth/consent");
    assert.match(authSection, /consent/i);
    assert.include(authSection, "expose-mcp-server-safely.md");
    assert.include(authSection, "enable-mcp-oauth.md");
  });
});
