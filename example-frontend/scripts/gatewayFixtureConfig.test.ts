import {describe, expect, it} from "bun:test";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";

interface ServerSummary {
  command?: string;
  env?: Record<string, string>;
  reuseExistingServer?: boolean;
  url?: string;
}

interface ConfigSummary {
  projects: {
    grep?: string;
    name: string;
    testIgnore?: string[] | string;
    testMatch?: string[] | string;
  }[];
  webServer: ServerSummary[];
}

const appDirectory = resolve(import.meta.dir, "..");
const repositoryRoot = resolve(appDirectory, "..");

// Loads playwright.config.ts in a fresh process so each run sees its own environment.
const loadConfig = (
  env: Record<string, string>,
  file = "./playwright.config.ts"
): ConfigSummary => {
  const script = `
    const config = (await import("${file}")).default;
    const text = (_key, value) => (value instanceof RegExp ? value.source : value);
    console.log(JSON.stringify({projects: config.projects, webServer: config.webServer}, text));
  `;
  const baseEnv = {...process.env, CI: "true"} as Record<string, string | undefined>;
  delete baseEnv.GATEWAY_FIXTURE;
  delete baseEnv.MCP_GATEWAY_UPSTREAM;
  delete baseEnv.E2E_CROSS_SITE_BEARER;
  const result = Bun.spawnSync(["bun", "-e", script], {
    cwd: appDirectory,
    env: {...baseEnv, ...env},
    stderr: "pipe",
    stdout: "pipe",
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return JSON.parse(result.stdout.toString()) as ConfigSummary;
};

const backendServer = (config: ConfigSummary): ServerSummary => {
  const server = config.webServer.find((entry) => entry.command?.includes("example-backend"));
  expect(server).toBeDefined();
  return server as ServerSummary;
};

describe("gateway fixture e2e configuration", (): void => {
  it("runs the backend in gateway mode against a loopback upstream with no vendor secrets", (): void => {
    const env = backendServer(loadConfig({GATEWAY_FIXTURE: "1"})).env ?? {};

    expect(env.MCP_GATEWAY_UPSTREAM).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    expect(env.MCP_OAUTH_ENABLED).toBe("true");
    expect(env.MCP_OAUTH_CONSENT_URL).toBe("http://localhost:8082/oauth/consent");
    expect(env.PUBLIC_API_URL).toBe("http://localhost:4000");
    expect(env.MCP_GATEWAY_BEARER ?? "").not.toMatch(/gcp|sentry|vercel|expo/i);
  });

  it("starts the loopback fake with the fixture so it stops with it", (): void => {
    const config = loadConfig({GATEWAY_FIXTURE: "1"});
    const backendIndex = config.webServer.findIndex((entry) =>
      entry.command?.includes("example-backend")
    );
    const upstream = config.webServer.slice(0, backendIndex);

    expect(upstream.length).toBeGreaterThanOrEqual(1);
  });

  it("selects only the two gateway consent flows", (): void => {
    const config = loadConfig({GATEWAY_FIXTURE: "1"});
    const flows = config.projects.filter((project) => project.name !== "setup");
    const matches = flows.flatMap((project) => [project.testMatch ?? []].flat());

    expect(flows.length).toBeGreaterThanOrEqual(1);
    expect(matches.join("|")).toContain("gateway");
    expect(matches.join("|")).toContain("mcpOAuthConsent");
    expect(flows.every((project) => project.testIgnore === undefined)).toBe(true);
  });

  it("gives the gateway job its own CircleCI invocation with no skips", (): void => {
    const circle = readFileSync(resolve(repositoryRoot, ".circleci/continue-config.yml"), "utf8");

    expect(circle).toContain("GATEWAY_FIXTURE");
    expect(circle).toContain("gateway.spec.ts");
    expect(circle).toContain("mcpOAuthConsent.spec.ts");
    expect(circle).toMatch(
      /GATEWAY_FIXTURE=1[^\n]*MCP_OAUTH_ENABLED=true|MCP_OAUTH_ENABLED=true[^\n]*GATEWAY_FIXTURE=1/
    );
  });

  it("keeps the todo-scope consent tests out of the gateway project", (): void => {
    const config = loadConfig({GATEWAY_FIXTURE: "1"});
    const gateway = config.projects.find((project) => project.name === "gateway");

    const grep = new RegExp(gateway?.grep ?? "^$", "i");

    expect(gateway?.grep).toBeTruthy();
    expect("example app MCP OAuth consent a signed-out user signs in").not.toMatch(grep);
    expect("gateway consent with two approvals for one client").toMatch(grep);
  });

  it("seeds example-backend before the gateway Playwright run", (): void => {
    const circle = readFileSync(resolve(repositoryRoot, ".circleci/continue-config.yml"), "utf8");
    const job = circle.slice(circle.indexOf("  e2e-gateway:"));

    expect(job.indexOf("bun run seed")).toBeGreaterThan(-1);
    expect(job.indexOf("bun run seed")).toBeLessThan(job.indexOf("Playwright gateway flows"));
  });

  it("picks a free loopback port per run instead of a fixed one", (): void => {
    const upstreamUrl = (config: ConfigSummary): string => config.webServer[0]?.url ?? "";
    const first = upstreamUrl(loadConfig({GATEWAY_FIXTURE: "1"}));
    const pinned = upstreamUrl(loadConfig({GATEWAY_FIXTURE: "1", GATEWAY_FIXTURE_PORT: "4555"}));

    expect(first).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/health$/);
    expect(first).not.toContain(":4317/");
    expect(pinned).toBe("http://127.0.0.1:4555/health");
  });

  it("keeps fixture isolation in the CircleCI overlay and reuses only the web server", (): void => {
    const config = loadConfig({GATEWAY_FIXTURE: "1"}, "./playwright.circleci.config.ts");
    const reuse = (entry: ServerSummary | undefined): boolean | undefined =>
      entry?.reuseExistingServer;

    expect(reuse(config.webServer[0])).toBe(false);
    expect(reuse(backendServer(config))).toBe(false);
    expect(reuse(config.webServer.find((entry) => entry.url === "http://localhost:8082"))).toBe(
      true
    );
  });
});
