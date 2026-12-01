import {describe, expect, it} from "bun:test";
import {existsSync} from "node:fs";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

import type {CliIo} from "./io";
import {runCli} from "./runCli";

/** Bun's `typeof fetch` also carries `preconnect`; add a no-op so stubs satisfy it. */
const stubFetch = (
  handler: (...args: Parameters<typeof fetch>) => Promise<Response>
): typeof fetch => Object.assign(handler, {preconnect: (): void => {}});

const createIo = (cwd = "/tmp"): CliIo & {stderrLines: string[]; stdoutLines: string[]} => {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  return {
    cwd,
    env: {},
    fetch: stubFetch(async () => new Response()),
    stderr: (line: string) => {
      stderrLines.push(line);
    },
    stderrLines,
    stdout: (line: string) => {
      stdoutLines.push(line);
    },
    stdoutLines,
  };
};

const SPEC = {
  info: {title: "Demo", version: "1"},
  openapi: "3.0.0",
  paths: {
    "/todos": {get: {operationId: "todo_list", summary: "List"}},
  },
  servers: [{url: "https://x.test"}],
};

describe("additional command branches", () => {
  it("lists and calls without --json", async () => {
    const io = createIo();
    io.fetch = (async (url) => {
      if (String(url).includes("openapi.json")) {
        return new Response(JSON.stringify(SPEC), {status: 200});
      }
      return new Response(JSON.stringify({ok: true}), {status: 200});
    }) as typeof fetch;
    expect(await runCli(["api", "list", "--schema", "https://x.test/openapi.json"], io)).toBe(0);
    expect(io.stdoutLines.join("\n")).toContain("todo_list");
    io.stdoutLines.length = 0;
    expect(
      await runCli(["api", "call", "todo_list", "--schema", "https://x.test/openapi.json"], io)
    ).toBe(0);
    expect(await runCli(["api", "call", "--schema", "https://x.test/openapi.json"], io)).toBe(1);
    expect(
      await runCli(["api", "call", "missing", "--schema", "https://x.test/openapi.json"], io)
    ).toBe(1);
    expect(
      await runCli(["api", "request", "GET", "--schema", "https://x.test/openapi.json"], io)
    ).toBe(1);
    expect(
      await runCli(
        ["api", "request", "POST", "/nope", "--schema", "https://x.test/openapi.json"],
        io
      )
    ).toBe(1);
    expect(
      await runCli(
        ["api", "request", "GET", "/todos", "--schema", "https://x.test/openapi.json"],
        io
      )
    ).toBe(0);
    expect(await runCli(["api", "nope", "--schema", "https://x.test/openapi.json"], io)).toBe(1);
  });

  it("bootstraps an app and rules as json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-cli-"));
    const io = createIo(dir);
    expect(
      await runCli(
        [
          "bootstrap",
          "app",
          "--name",
          "demo-app",
          "--display-name",
          "Demo",
          "--dir",
          join(dir, "app"),
          "--json",
        ],
        io
      )
    ).toBe(0);
    io.stdoutLines.length = 0;
    expect(
      await runCli(
        [
          "bootstrap",
          "rules",
          "--name",
          "demo-app",
          "--display-name",
          "Demo",
          "--dir",
          join(dir, "rules"),
          "--json",
        ],
        io
      )
    ).toBe(0);
    expect(io.stdoutLines.join("\n")).toContain("ok");
    expect(await runCli(["docs", "search", "router", "--json", "--token-limit", "500"], io)).toBe(
      0
    );
    await rm(dir, {force: true, recursive: true});
  });

  it("reads a JSON body file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-cli-"));
    const specPath = join(dir, "openapi.json");
    const bodyPath = join(dir, "body.json");
    await writeFile(specPath, JSON.stringify(SPEC), "utf8");
    await writeFile(bodyPath, JSON.stringify({title: "x"}), "utf8");
    const io = createIo(dir);
    io.fetch = stubFetch(async () => new Response("{}", {status: 200}));
    const code = await runCli(
      ["api", "call", "todo_list", "--schema", specPath, "--body-file", "body.json", "--json"],
      io
    );
    expect(code).toBe(0);
    await rm(dir, {force: true, recursive: true});
  });

  it("prints json version and json errors", async () => {
    const io = createIo();
    expect(await runCli(["--version", "--json"], io)).toBe(0);
    expect(io.stdoutLines.join("\n")).toContain("version");
    io.stdoutLines.length = 0;
    expect(await runCli(["api", "list", "--schema", "/no/such/openapi.json", "--json"], io)).toBe(
      1
    );
    expect(io.stdoutLines.join("\n")).toContain("ok");
  });

  it("rejects a legacy RTK openapi-config for generate sdk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-cli-"));
    const io = createIo(dir);
    const code = await runCli(["generate", "sdk", "--config", "openapi-config.ts"], io);
    expect(code).not.toBe(0);
    expect(io.stderrLines.join("\n")).toContain("--schema <url|path> --out store/apiSdk.ts");
    await rm(dir, {force: true, recursive: true});
  });

  it("generates rest-cli json output", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-cli-"));
    const specPath = join(dir, "openapi.json");
    await writeFile(specPath, JSON.stringify(SPEC), "utf8");
    const io = createIo(dir);
    const code = await runCli(
      [
        "generate",
        "rest-cli",
        "--schema",
        specPath,
        "--out",
        join(dir, "cli"),
        "--name",
        "demo",
        "--json",
      ],
      io
    );
    expect(code).toBe(0);
    expect(io.stdoutLines.join("\n")).toContain("ok");
    await rm(dir, {force: true, recursive: true});
  });
});

describe("terreno bootstrap mcp", () => {
  it("refuses the app-only Expo flags and writes nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-cli-mcp-"));
    const io = createIo(dir);
    const out = join(dir, "mcp");
    expect(
      await runCli(
        [
          "bootstrap",
          "mcp",
          "--name",
          "my-mcp",
          "--display-name",
          "My MCP",
          "--dir",
          out,
          "--expo",
        ],
        io
      )
    ).toBe(1);
    expect(io.stderrLines.join("\n")).toContain("--expo only apply to bootstrap app.");
    expect(existsSync(out)).toBe(false);
    await rm(dir, {force: true, recursive: true});
  });

  it("writes a backend-only file set and no frontend", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-cli-mcp-"));
    const io = createIo(dir);
    const out = join(dir, "mcp");
    expect(
      await runCli(
        ["bootstrap", "mcp", "--name", "my-mcp", "--display-name", "My MCP", "--dir", out],
        io
      )
    ).toBe(0);
    expect(await Bun.file(join(out, "backend", "src", "server.ts")).exists()).toBe(true);
    expect(existsSync(join(out, "frontend"))).toBe(false);
    await rm(dir, {force: true, recursive: true});
  });

  it("prints the json shape with backend files only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-cli-mcp-"));
    const io = createIo(dir);
    const out = join(dir, "mcp");
    expect(
      await runCli(
        [
          "bootstrap",
          "mcp",
          "--name",
          "my-mcp",
          "--display-name",
          "My MCP",
          "--dir",
          out,
          "--json",
        ],
        io
      )
    ).toBe(0);
    const result = JSON.parse(io.stdoutLines.join("\n")) as {
      files: string[];
      linkedPackages: string[];
      ok: boolean;
      path: string;
    };
    expect(result.ok).toBe(true);
    expect(result.path).toBe(out);
    expect(result.linkedPackages).toEqual([]);
    expect(result.files).toContain("backend/src/server.ts");
    expect(result.files.some((file) => file.startsWith("frontend/"))).toBe(false);
    await rm(dir, {force: true, recursive: true});
  });

  it("fails with usage naming app, mcp, and rules when --name is missing", async () => {
    const io = createIo();
    expect(await runCli(["bootstrap", "mcp"], io)).toBe(1);
    expect(io.stderrLines.join("\n")).toContain("terreno bootstrap <app|mcp|rules>");
  });

  it("rejects a name outside kebab-case and writes nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-cli-mcp-"));
    const io = createIo(dir);
    const out = join(dir, "mcp");
    expect(
      await runCli(
        ["bootstrap", "mcp", "--name", 'x"; bad', "--display-name", "My MCP", "--dir", out],
        io
      )
    ).toBe(1);
    expect(io.stderrLines.join("\n")).toContain("Invalid --name");
    expect(existsSync(out)).toBe(false);
    await rm(dir, {force: true, recursive: true});
  });

  it("rejects an empty --terreno-path with the same message as bootstrap app", async () => {
    const dir = await mkdtemp(join(tmpdir(), "terreno-cli-mcp-"));
    const appIo = createIo(dir);
    const mcpIo = createIo(dir);
    const common = ["--name", "my-mcp", "--display-name", "My MCP", "--terreno-path", ""];
    expect(await runCli(["bootstrap", "app", ...common], appIo)).toBe(1);
    expect(await runCli(["bootstrap", "mcp", ...common], mcpIo)).toBe(1);
    expect(mcpIo.stderrLines.join("\n")).toBe(appIo.stderrLines.join("\n"));
    expect(mcpIo.stderrLines.join("\n")).toContain("--terreno-path");
    await rm(dir, {force: true, recursive: true});
  });

  it("lists bootstrap mcp in help", async () => {
    const io = createIo();
    expect(await runCli(["help", "bootstrap"], io)).toBe(0);
    expect(io.stdoutLines.join("\n")).toContain("bootstrap mcp");
  });
});
