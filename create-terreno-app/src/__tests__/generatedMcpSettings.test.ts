import {afterAll, beforeAll, beforeEach, describe, test} from "bun:test";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {startMongoServer} from "@terreno/test";
import {assert} from "chai";
import mongoose from "mongoose";
import {generateMcpServerFiles} from "../generateMcp.js";

/**
 * Checks the MCP scaffold's runtime switches: the generated appConfiguration.ts and settings.ts
 * are loaded against a test Mongo, and server.ts, betterAuthConfig.ts and seed.ts are checked
 * as text. Runtime behaviour end to end is proven by the smoke test.
 */
interface GeneratedSettingsModule {
  clearSettingsCache: () => void;
  isClaudeIdentityEnabled: () => Promise<boolean>;
  isOAuthEnabled: () => Promise<boolean>;
  isSignUpOpen: () => Promise<boolean>;
}

interface GeneratedConfigModel {
  collection: {
    deleteMany: (filter: object) => Promise<unknown>;
    insertOne: (doc: object) => Promise<unknown>;
  };
  updateConfig: (updates: Record<string, unknown>) => Promise<unknown>;
}

const API_SOURCE = resolve(import.meta.dir, "../../../api/src/index.ts");
const MONGO_START_TIMEOUT_MS = 180_000;

const files = generateMcpServerFiles({appDisplayName: "Settings MCP", appName: "settings-mcp"});
const read = (path: string): string => {
  const file = files.find((candidate) => candidate.path === path);
  assert.isDefined(file, `missing generated file ${path}`);
  return (file as {content: string}).content;
};

describe("generated MCP appConfiguration.ts", () => {
  const content = (): string => read("backend/src/models/appConfiguration.ts");

  test("declares the three switches with their defaults", () => {
    const model = content();
    assert.match(model, /oauthEnabled:\s*\{[^}]*default:\s*true/s);
    assert.match(model, /claudeIdentityEnabled:\s*\{[^}]*default:\s*false/s);
    assert.match(model, /signUpOpen:\s*\{[^}]*default:\s*false/s);
  });

  test("gives each switch a description", () => {
    const model = content();
    for (const key of ["oauthEnabled", "claudeIdentityEnabled", "signUpOpen"]) {
      assert.match(model, new RegExp(`${key}:\\s*\\{[^}]*description:`, "s"), key);
    }
  });

  test("groups them under mcp and auth sections", () => {
    const model = content();
    assert.match(model, /\bmcp:\s*\{/);
    assert.match(model, /\bauth:\s*\{/);
  });
});

describe("generated MCP server.ts", () => {
  const content = (): string => read("backend/src/server.ts");

  test("requires auth on /mcp and reads the OAuth switch", () => {
    const server = content();
    assert.include(server, "mcpRequireAuth: true");
    assert.include(server, "isEnabled: isOAuthEnabled");
  });

  test("switches Claude identity at runtime with the admin-only consent page", () => {
    const server = content();
    assert.include(server, "isEnabled: isClaudeIdentityEnabled");
    assert.include(server, "consentWhileEnabled");
    assert.include(server, "requireAdmin: true");
  });

  test("clears the settings cache on every console save", () => {
    assert.include(content(), "postUpdate: clearSettingsCache");
  });

  test("has no static builtin consent mode", () => {
    assert.notInclude(content(), 'mode: "builtin"');
  });
});

describe("generated MCP betterAuthConfig.ts and seed.ts", () => {
  test("sign-up is closed unless the console opens it", () => {
    const config = read("backend/src/utils/betterAuthConfig.ts");
    assert.include(config, 'signUp: {isOpen: isSignUpOpen, mode: "closed"}');
  });

  test("seed.ts reads no console settings", () => {
    const seed = read("backend/src/scripts/seed.ts");
    assert.notInclude(seed, "isSignUpOpen");
    assert.notInclude(seed, "utils/settings");
  });
});

describe("generated MCP settings.ts against a test database", () => {
  let tempDir = "";
  let settings: GeneratedSettingsModule;
  let AppConfiguration: GeneratedConfigModel;

  beforeAll(async () => {
    await startMongoServer();
    // Inside the package so `mongoose` resolves from the workspace node_modules.
    tempDir = mkdtempSync(join(import.meta.dir, ".generated-settings-"));
    mkdirSync(join(tempDir, "models"));
    mkdirSync(join(tempDir, "utils"));
    const modelPath = join(tempDir, "models", "appConfiguration.ts");
    const rewrite = (source: string): string =>
      source
        .replaceAll('from "@terreno/api"', `from ${JSON.stringify(API_SOURCE)}`)
        .replace(/from "[^"]*models\/appConfiguration"/, `from ${JSON.stringify(modelPath)}`)
        .replace(/from "\.\/appConfiguration"/, `from ${JSON.stringify(modelPath)}`);
    writeFileSync(modelPath, rewrite(read("backend/src/models/appConfiguration.ts")));
    const settingsPath = join(tempDir, "utils", "settings.ts");
    writeFileSync(settingsPath, rewrite(read("backend/src/utils/settings.ts")));
    settings = (await import(settingsPath)) as GeneratedSettingsModule;
    AppConfiguration = ((await import(modelPath)) as {AppConfiguration: GeneratedConfigModel})
      .AppConfiguration;
  }, MONGO_START_TIMEOUT_MS);

  beforeEach(async () => {
    await AppConfiguration.collection.deleteMany({});
    settings.clearSettingsCache();
  });

  afterAll(async () => {
    if (tempDir) {
      rmSync(tempDir, {force: true, recursive: true});
    }
    await mongoose.connection.dropDatabase().catch(() => undefined);
  });

  test("a fresh configuration has OAuth on, Claude identity off, sign-up closed", async () => {
    assert.isTrue(await settings.isOAuthEnabled());
    assert.isFalse(await settings.isClaudeIdentityEnabled());
    assert.isFalse(await settings.isSignUpOpen());
  });

  test("a document saved before the mcp section existed keeps OAuth on", async () => {
    await AppConfiguration.collection.insertOne({general: {appName: "Old"}});
    assert.isTrue(await settings.isOAuthEnabled());
    assert.isFalse(await settings.isClaudeIdentityEnabled());
    assert.isFalse(await settings.isSignUpOpen());
  });

  test("turning OAuth off shows once the cache is cleared", async () => {
    await AppConfiguration.updateConfig({mcp: {oauthEnabled: false}});
    settings.clearSettingsCache();
    assert.isFalse(await settings.isOAuthEnabled());
  });

  test("turning Claude identity and sign-up on shows once the cache is cleared", async () => {
    await AppConfiguration.updateConfig({
      auth: {signUpOpen: true},
      mcp: {claudeIdentityEnabled: true},
    });
    settings.clearSettingsCache();
    assert.isTrue(await settings.isClaudeIdentityEnabled());
    assert.isTrue(await settings.isSignUpOpen());
  });

  test("values are cached until the cache is cleared", async () => {
    assert.isTrue(await settings.isOAuthEnabled());
    await AppConfiguration.updateConfig({mcp: {oauthEnabled: false}});
    assert.isTrue(await settings.isOAuthEnabled());
    settings.clearSettingsCache();
    assert.isFalse(await settings.isOAuthEnabled());
  });

  test("a read that started before a save cannot restore stale values after it", async () => {
    const model = AppConfiguration as unknown as {getConfig: () => Promise<unknown>};
    const original = model.getConfig.bind(model);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    let markSnapshotTaken: () => void = () => undefined;
    const snapshotTaken = new Promise<void>((resolveSnapshot) => {
      markSnapshotTaken = resolveSnapshot;
    });
    let calls = 0;
    model.getConfig = async () => {
      calls += 1;
      const value = await original();
      if (calls === 1) {
        // The first read holds the pre-save document until the save has finished.
        markSnapshotTaken();
        await gate;
      }
      return value;
    };
    try {
      const pending = settings.isOAuthEnabled();
      await snapshotTaken;
      await AppConfiguration.updateConfig({mcp: {oauthEnabled: false}});
      settings.clearSettingsCache();
      release();
      assert.isFalse(await pending);
      assert.isFalse(await settings.isOAuthEnabled());
    } finally {
      model.getConfig = original;
    }
  });
});
