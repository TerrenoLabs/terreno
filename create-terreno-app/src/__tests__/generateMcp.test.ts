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
});
