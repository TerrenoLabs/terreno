import {afterAll, beforeAll, describe, expect, it, setDefaultTimeout} from "bun:test";
import {z} from "zod";
import {runDoctor} from "../doctor";
import {clearMCPRegistry, registerMCPTool} from "../mcp/registry";
import {TerrenoApp, withoutExpressOnlyPaths} from "../terrenoApp";
import {setupDb, UserModel} from "../tests";
import {toFetch} from "./toFetch";

setDefaultTimeout(120_000);

// MCP OAuth, consent, and service tokens are Express-only. A fetch app reports them in the doctor
// report and never advertises them in its OpenAPI document or in the /mcp challenge.
const buildApp = (): TerrenoApp => {
  return new TerrenoApp({
    legacyAuth: false,
    mcpOAuth: {
      consentUrl: "https://app.example.com/oauth/consent",
      enabled: true,
      issuer: "https://api.example.com",
    },
    mcpRequireAuth: true,
    mcpServiceTokens: true,
    rateLimit: false,
    skipListen: true,
    userModel: UserModel as never,
  } as never);
};

describe("MCP OAuth and service tokens under fetch", () => {
  beforeAll(async () => {
    await setupDb();
  });

  afterAll(() => {
    clearMCPRegistry();
  });

  it("doctor lists both as Express-only errors for the fetch transport", async () => {
    const problems = await runDoctor(buildApp(), {strictModels: false, transport: "fetch"});
    const messages = problems
      .filter((problem) => problem.code === "express-only-plugin")
      .map((problem) => problem.message)
      .join("\n");
    expect(messages).toContain("MCP OAuth");
    expect(messages).toContain("MCP service tokens");
  });

  it("doctor does not report them for Express", async () => {
    const problems = await runDoctor(buildApp(), {strictModels: false, transport: "express"});
    expect(problems.some((problem) => problem.code === "express-only-plugin")).toBe(false);
  });

  it("serves /mcp with a plain challenge that names no OAuth metadata", async () => {
    registerMCPTool({
      description: "Echo a message",
      handler: async (args) => ({content: [{text: JSON.stringify(args), type: "text"}]}),
      name: "echo_message",
      zodSchema: z.object({message: z.string()}).strict(),
    });
    const setup = buildApp().fetchSetup();
    const paths = setup.table.routes.map((route) => route.path);
    expect(paths).toContain("/mcp");
    expect(paths.some((path) => path.startsWith("/oauth"))).toBe(false);
    expect(paths.some((path) => path.includes("service-tokens"))).toBe(false);
    const res = await toFetch(setup.table, {rateLimit: false} as never)(
      new Request("http://localhost/mcp", {
        body: JSON.stringify({id: 1, jsonrpc: "2.0", method: "tools/list"}),
        headers: {"content-type": "application/json"},
        method: "POST",
      })
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate") ?? "").not.toContain("resource_metadata");
  });

  it("leaves the OAuth, well-known, and service-token paths out of the OpenAPI document", () => {
    const document = withoutExpressOnlyPaths({
      paths: {
        "/.well-known/oauth-authorization-server": {},
        "/.well-known/oauth-protected-resource": {},
        "/foods": {},
        "/mcp": {},
        "/mcp/service-tokens": {},
        "/oauth/token": {},
        "/oauthish": {},
      },
    }) as {paths: Record<string, unknown>};
    expect(Object.keys(document.paths).sort()).toEqual(["/foods", "/mcp", "/oauthish"]);
    expect(withoutExpressOnlyPaths(undefined)).toBeUndefined();
  });

  it("keeps them out of the document the fetch app builds", () => {
    const app = buildApp();
    const document = withoutExpressOnlyPaths(app.openApiDocument()) as {
      paths: Record<string, unknown>;
    };
    const advertised = Object.keys(document.paths).filter((path) => {
      return path.startsWith("/oauth") || path.startsWith("/.well-known/oauth-");
    });
    expect(advertised).toEqual([]);
    expect(Object.keys(document.paths).some((path) => path.includes("service-tokens"))).toBe(false);
  });
});
