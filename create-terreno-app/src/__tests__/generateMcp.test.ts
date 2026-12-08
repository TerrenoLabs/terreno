import {describe, test} from "bun:test";
import {existsSync, readFileSync} from "node:fs";
import {dirname, join, normalize} from "node:path";
import {assert} from "chai";
import packageJson from "../../package.json" with {type: "json"};
import {generateMcpServerFiles} from "../generateMcp.js";

const ARGS = {appDisplayName: "My MCP", appName: "my-mcp"};
const files = generateMcpServerFiles(ARGS);
const byPath = new Map(files.map((file) => [file.path, file.content]));
const read = (path: string): string => {
  const content = byPath.get(path);
  assert.isDefined(content, `missing generated file ${path}`);
  return content as string;
};

describe("generateMcpServerFiles", () => {
  test("writes the backend-only file set", () => {
    const expected = [
      "backend/package.json",
      "backend/src/index.ts",
      "backend/src/server.ts",
      "backend/src/mcp/tools.ts",
      "backend/src/access.ts",
      "backend/src/utils/betterAuthConfig.ts",
      "backend/src/scripts/seed.ts",
      "backend/.env",
      "backend/.env.example",
      "README.md",
      "Dockerfile",
      "CLAUDE.md",
      ".mcp.json",
      ".cursor/mcp.json",
      "backend/src/utils/betterAuthConfig.test.ts",
      ".github/workflows/backend-ci.yml",
    ];
    for (const path of expected) {
      assert.isTrue(byPath.has(path), `missing ${path}`);
    }
  });

  test("writes nothing under frontend/ and no frontend CI workflow", () => {
    assert.deepEqual(
      files.filter((file) => file.path.startsWith("frontend/")).map((file) => file.path),
      []
    );
    assert.isFalse(byPath.has(".github/workflows/frontend-ci.yml"));
  });

  test("returns {path, content} string pairs with unique paths", () => {
    for (const file of files) {
      assert.isString(file.path);
      assert.isString(file.content);
    }
    assert.equal(new Set(files.map((file) => file.path)).size, files.length);
  });

  test("README.md and CLAUDE.md never mention the frontend and document /console and /mcp", () => {
    for (const path of ["README.md", "CLAUDE.md"]) {
      const content = read(path);
      assert.notInclude(content.toLowerCase(), "frontend", `${path} mentions frontend`);
      assert.include(content, "/console", path);
      assert.include(content, "/mcp", path);
    }
  });

  test("backend/package.json depends on the server packages at the scaffold's version", () => {
    const pkg = JSON.parse(read("backend/package.json")) as {
      dependencies: Record<string, string>;
    };
    for (const name of [
      "@terreno/admin-backend",
      "@terreno/admin-spa",
      "@terreno/api",
      "@terreno/api-health",
    ]) {
      assert.equal(pkg.dependencies[name], `^${packageJson.version}`, name);
    }
  });

  test("backend/package.json has no frontend dependencies", () => {
    const pkg = JSON.parse(read("backend/package.json")) as {
      dependencies: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const all = {...pkg.dependencies, ...(pkg.devDependencies ?? {})};
    for (const name of ["@terreno/ui", "@terreno/syncdb", "expo", "react"]) {
      assert.notProperty(all, name);
    }
  });

  test("server.ts wires MCP, the admin console, and no sync or realtime", () => {
    const server = read("backend/src/server.ts");
    for (const needle of [
      "mcpServiceTokens: {enabled: true",
      "mcpRequestLog: {enabled: true",
      "mcpToolSettings: true",
      "mcpAdminModels({requestLog: true, toolSettings: true})",
      "mcpAdminScripts()",
      "new AdminSpaServeApp(",
      'basePath: "/console"',
    ]) {
      assert.include(server, needle);
    }
    assert.notInclude(server, "SyncApp");
    assert.notInclude(server, "RealtimeApp");
  });

  test("appConfiguration.ts declares and registers the mcp and auth console sections", () => {
    const content = read("backend/src/models/appConfiguration.ts");
    for (const text of [
      "const mcpSchema = new Schema(",
      "const authSchema = new Schema(",
      "type: mcpSchema,",
      "type: authSchema,",
      "oauthEnabled: boolean;",
      "signUpOpen: boolean;",
    ]) {
      assert.include(content, text);
    }
  });

  test("server.ts imports the tools module", () => {
    assert.match(read("backend/src/server.ts"), /from "\.\/mcp\/tools(\.js)?"/);
  });

  test("access.ts spreads mcpAdminStatements into the statements", () => {
    assert.include(read("backend/src/access.ts"), "...mcpAdminStatements");
  });

  test("tools.ts registers whoami and rejects anonymous callers", () => {
    const tools = read("backend/src/mcp/tools.ts");
    assert.include(tools, "registerMCPTool");
    assert.match(tools, /name:\s*"whoami"/);
    assert.include(tools, "isError: true");
    assert.include(tools, "Authentication required");
    assert.match(tools, /!user|user === undefined|user == null|!context\.user/);
    assert.include(tools, "email");
  });

  test("every relative import in generated .ts files resolves to a generated file", () => {
    const paths = new Set(files.map((file) => file.path));
    const unresolved: string[] = [];
    const importRe = /(?:from|import)\s+["'](\.{1,2}\/[^"']*)["']/g;
    for (const file of files) {
      if (!file.path.endsWith(".ts")) {
        continue;
      }
      for (const match of file.content.matchAll(importRe)) {
        const target = normalize(join(dirname(file.path), match[1].replace(/\.js$/, "")));
        const candidates = [`${target}.ts`, `${target}.tsx`, `${target}/index.ts`, target];
        if (!candidates.some((candidate) => paths.has(candidate))) {
          unresolved.push(`${file.path} -> ${match[1]}`);
        }
      }
    }
    assert.deepEqual(unresolved, []);
  });
});

describe("module layout", () => {
  const src = join(import.meta.dir, "..");

  test("generate.ts never imports generateMcp.ts", () => {
    assert.notInclude(readFileSync(join(src, "generate.ts"), "utf8"), "generateMcp");
  });

  test("generateMcp.ts imports from generate.ts", () => {
    assert.isTrue(existsSync(join(src, "generateMcp.ts")));
    assert.match(readFileSync(join(src, "generateMcp.ts"), "utf8"), /from "\.\/generate(\.js)?"/);
  });

  test("package.json exports ./generateMcp", () => {
    const exportsMap = packageJson.exports as Record<string, {default: string; types: string}>;
    assert.deepEqual(exportsMap["./generateMcp"], {
      default: "./dist/generateMcp.js",
      types: "./dist/generateMcp.d.ts",
    });
  });

  test("the dev .env sets per-scaffold secrets and no seed credentials", () => {
    const other = new Map(
      generateMcpServerFiles(ARGS).map((file) => [file.path, file.content] as const)
    );
    const env = read("backend/.env");
    const otherEnv = other.get("backend/.env") as string;
    for (const name of [
      "BETTER_AUTH_SECRET",
      "TOKEN_SECRET",
      "REFRESH_TOKEN_SECRET",
      "SESSION_SECRET",
    ]) {
      const value = env.match(new RegExp(`^${name}=(.+)$`, "m"))?.[1] ?? "";
      assert.isAtLeast(value.length, 32, name);
      assert.notInclude(value, "dev-", name);
      assert.notInclude(otherEnv, value, `${name} repeats across scaffolds`);
    }
    assert.notInclude(env, "SEED_ADMIN");
    assert.notInclude(env, "testpassword123");
  });

  test("the seed default admin is development-only and production needs explicit values", () => {
    const seed = read("backend/src/scripts/seed.ts");
    assert.include(seed, 'process.env.NODE_ENV === "production" && (!email || !password)');
  });

  test("new users get Terreno's member role, not the full scaffold's todo role", () => {
    const userModel = read("backend/src/models/user.ts");
    assert.include(userModel, 'userSchema.plugin(rbacUserPlugin, {defaultRoles: ["member"]});');
    assert.notInclude(userModel, "rbacRoles");
    assert.notInclude(userModel, "todoUser");
    assert.isFalse(byPath.has("backend/src/rbacRoles.ts"));
  });

  test("server.ts refuses to run in production without explicit secrets", () => {
    const server = read("backend/src/server.ts");
    for (const name of [
      "BETTER_AUTH_SECRET",
      "TOKEN_SECRET",
      "REFRESH_TOKEN_SECRET",
      "SESSION_SECRET",
    ]) {
      assert.include(server, `"${name}"`);
    }
    assert.include(server, "isDeployed && missingProductionEnv.length > 0");
  });

  test("editor config is written for Claude Code and Cursor with a custom docs URL", () => {
    const custom = generateMcpServerFiles({...ARGS, mcpServerUrl: "https://docs.example.com/mcp"});
    for (const path of [".mcp.json", ".cursor/mcp.json"]) {
      const file = custom.find((candidate) => candidate.path === path);
      assert.isDefined(file, path);
      assert.include(file?.content, "https://docs.example.com/mcp", path);
    }
  });

  test("a label with quotes, backticks and template markers never reaches source unescaped", () => {
    const label = 'A "q" `b` ${c}';
    const generated = generateMcpServerFiles({appDisplayName: label, appName: "my-mcp"});
    for (const file of generated) {
      if (!file.path.endsWith(".ts")) {
        continue;
      }
      assert.notInclude(file.content, `"${label}"`, file.path);
      assert.notInclude(file.content, `\`Starting ${label}`, file.path);
    }
    const seed = generated.find((file) => file.path === "backend/src/scripts/seed.ts");
    assert.include(seed?.content, JSON.stringify(label));
  });

  test("the generated backend workflow's commands have something to run", () => {
    const names = [...byPath.keys()];
    assert.isTrue(names.some((name) => /^backend\/src\/.*\.test\.ts$/.test(name)));
  });
});

describe("generateMcpServerFiles boundaries", () => {
  test("rejects an app name outside the kebab-case contract", () => {
    for (const appName of ["Bad Name", 'x"; process.exit(1); "', "1app", "a_b", ""]) {
      assert.throws(
        () => generateMcpServerFiles({appDisplayName: "X", appName}),
        /Invalid app name/,
        appName
      );
    }
  });

  test("the seed keeps creating and looking up the organization under the same display name", () => {
    const label = "Default organization requires admin@example.com";
    const seed =
      generateMcpServerFiles({appDisplayName: label, appName: "my-mcp"}).find(
        (file) => file.path === "backend/src/scripts/seed.ts"
      )?.content ?? "";
    assert.include(seed, `Organization.findOneOrNone({name: ${JSON.stringify(label)}})`);
    assert.include(seed, `name: ${JSON.stringify(label)},\n          ownerId`);
    assert.include(seed, "User.findByEmail(SEED_ADMIN.email)");
    assert.include(seed, '"Default organization requires the seed admin"');
    assert.notInclude(seed, 'findByEmail("admin@example.com")');
  });

  test("the consent URL is built from an origin without trailing slashes", () => {
    const server = read("backend/src/server.ts");
    assert.include(server, '.replace(/\\/+$/, "")');
    const publicApiUrl = "https://mcp.example.com//".replace(/\/+$/, "");
    assert.equal(
      `${publicApiUrl}/console/oauth/consent`,
      "https://mcp.example.com/console/oauth/consent"
    );
  });

  test("the generated development .env marks itself and the server refuses it in production", () => {
    assert.include(read("backend/.env"), "TERRENO_DEV_ENV=generated");
    assert.notInclude(read("backend/.env.example"), "TERRENO_DEV_ENV");
    assert.include(read("backend/src/server.ts"), 'process.env.TERRENO_DEV_ENV === "generated"');
  });

  test("ships no explicit any", () => {
    for (const file of files) {
      assert.notMatch(file.content, /\bas any\b/, file.path);
    }
  });
});
