import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it} from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertExportTargetsApi,
  localExportPaths,
  rewriteApiUrl,
  SMOKE_PLACEHOLDER_API_URL,
  serveStaticExport,
  smokeExportPaths,
  webExportEnv,
} from "../e2e/helpers/webExport";

const API_URL = "http://localhost:51234";

describe("webExportEnv", () => {
  it("bakes the API URL in and gives Metro a per-run cache dir", () => {
    const env = webExportEnv({apiUrl: API_URL, cacheDir: "/scratch/run-1"});
    expect(env.EXPO_PUBLIC_API_URL).toBe(API_URL);
    expect(env.TMPDIR).toBe("/scratch/run-1");
  });
});

describe("smokeExportPaths", () => {
  it("bakes the placeholder API URL into an export kept in the package", () => {
    const paths = smokeExportPaths({packageDir: "/repo/example-frontend"});
    expect(paths.apiUrl).toBe(SMOKE_PLACEHOLDER_API_URL);
    expect(paths.exportDir).toBe("/repo/example-frontend/dist-smoke");
    expect(paths.cacheDir).toBe("/repo/example-frontend/.expo/smoke-metro-cache");
  });
});

describe("rewriteApiUrl", () => {
  const bundle = `const c={envApiUrl:"${SMOKE_PLACEHOLDER_API_URL}"};fetch("${SMOKE_PLACEHOLDER_API_URL}/health");`;

  it("points every placeholder in a JS bundle at the real API", () => {
    const body = rewriteApiUrl({apiUrl: API_URL, body: bundle, filePath: "/x/index-abc.js"});
    expect(body).not.toContain(SMOKE_PLACEHOLDER_API_URL);
    expect(body.split(API_URL)).toHaveLength(3);
  });

  it("rewrites HTML pages too", () => {
    const html = `<script>window.api="${SMOKE_PLACEHOLDER_API_URL}"</script>`;
    expect(rewriteApiUrl({apiUrl: API_URL, body: html, filePath: "/x/index.html"})).toContain(
      API_URL
    );
  });

  it("leaves other files untouched", () => {
    expect(rewriteApiUrl({apiUrl: API_URL, body: bundle, filePath: "/x/app.css"})).toBe(bundle);
  });
});

describe("assertExportTargetsApi", () => {
  let exportDir = "";

  const writeBundle = (contents: string): void => {
    const bundleDir = path.join(exportDir, "_expo", "static", "js", "web");
    fs.mkdirSync(bundleDir, {recursive: true});
    fs.writeFileSync(path.join(bundleDir, "entry-abc123.js"), contents);
  };

  beforeEach(() => {
    exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-export-test-"));
  });

  afterEach(() => {
    fs.rmSync(exportDir, {force: true, recursive: true});
  });

  it("passes when the bundle targets the API URL", () => {
    writeBundle(`const baseUrl="${API_URL}";`);
    expect(() => assertExportTargetsApi({apiUrl: API_URL, exportDir})).not.toThrow();
  });

  it("rejects a bundle a stale cache built against another port", () => {
    writeBundle('const baseUrl="http://localhost:42857";');
    expect(() => assertExportTargetsApi({apiUrl: API_URL, exportDir})).toThrow(
      /does not contain http:\/\/localhost:51234/
    );
  });

  it("rejects an export with no web bundle", () => {
    expect(() => assertExportTargetsApi({apiUrl: API_URL, exportDir})).toThrow(
      /no JS bundle.*bun run --cwd example-frontend export:smoke/s
    );
  });
});

describe("localExportPaths", () => {
  it("gives each variant its own export directory and Metro cache", (): void => {
    const sameSite = localExportPaths({packageDir: "/pkg", variant: "same-site"});
    const crossSite = localExportPaths({packageDir: "/pkg", variant: "cross-site"});

    expect(sameSite).toEqual({
      cacheDir: "/pkg/.expo/e2e-metro-cache-same-site",
      exportDir: "/pkg/dist-e2e-same-site",
    });
    expect(crossSite.cacheDir).not.toBe(sameSite.cacheDir);
    expect(crossSite.exportDir).not.toBe(sameSite.exportDir);
  });
});

describe("serveStaticExport", () => {
  let exportDir = "";
  let secretPath = "";
  let server: ReturnType<typeof serveStaticExport> | undefined;
  let rewrittenServer: ReturnType<typeof serveStaticExport> | undefined;

  const get = async (
    target: ReturnType<typeof serveStaticExport> | undefined,
    pathname: string
  ): Promise<string> => {
    const response = await fetch(`http://127.0.0.1:${target?.port}${pathname}`);
    return response.text();
  };

  // Build a tiny export with a route page, a nested index, a script, and a file outside it.
  beforeAll((): void => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "serve-static-export-"));
    exportDir = path.join(parent, "dist");
    secretPath = path.join(parent, "secret.txt");
    fs.mkdirSync(path.join(exportDir, "admin"), {recursive: true});
    fs.writeFileSync(path.join(exportDir, "index.html"), "root page");
    fs.writeFileSync(path.join(exportDir, "login.html"), "login page");
    fs.writeFileSync(path.join(exportDir, "admin", "index.html"), "admin page");
    fs.writeFileSync(path.join(exportDir, "app.js"), "const api = 'PLACEHOLDER';");
    fs.writeFileSync(secretPath, "outside the export");
    server = serveStaticExport({exportDir, hostname: "127.0.0.1", port: 0});
    rewrittenServer = serveStaticExport({
      exportDir,
      hostname: "127.0.0.1",
      port: 0,
      transform: ({body}) => body.replaceAll("PLACEHOLDER", "http://api.test"),
    });
  });

  // Stop both servers and remove the fixture export.
  afterAll((): void => {
    server?.stop(true);
    rewrittenServer?.stop(true);
    fs.rmSync(path.dirname(exportDir), {force: true, recursive: true});
  });

  it("serves files, route pages, and directory indexes", async (): Promise<void> => {
    expect(await get(server, "/app.js")).toBe("const api = 'PLACEHOLDER';");
    expect(await get(server, "/login")).toBe("login page");
    expect(await get(server, "/admin")).toBe("admin page");
  });

  it("falls back to index.html for paths the export does not hold", async (): Promise<void> => {
    expect(await get(server, "/todos/abc123")).toBe("root page");
  });

  it("never serves a file outside the export", async (): Promise<void> => {
    expect(await get(server, `/..%2F${path.basename(secretPath)}`)).toBe("root page");
  });

  it("rewrites JS and HTML bodies with the transform", async (): Promise<void> => {
    expect(await get(rewrittenServer, "/app.js")).toBe("const api = 'http://api.test';");
  });
});
