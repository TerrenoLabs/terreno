import {describe, expect, it} from "bun:test";
import type {MCPAuthResult} from "@terreno/api";
import {z} from "zod";
import {createMcpGateway, type GatewayOptions} from "./index";

const issuer = "https://gateway.example";
const clientId = "client";
const owner = {_id: "one", admin: false, id: "one"};
const base: GatewayOptions = {
  auth: {
    apps: [
      {clientId, scopes: ["logs", "issues"]},
      {clientId: "limited", scopes: ["issues"]},
    ],
    ownerIds: ["one", "two"],
  },
  consentUrl: `${issuer}/consent`,
  grants: ["logs", "issues"].map((scope) => ({
    label: scope,
    scope,
    tools: [
      {
        description: scope,
        input: {q: z.string()},
        name: scope,
        upstream: {bearer: () => "private", tool: scope, url: "https://private.example/mcp"},
      },
    ],
  })),
  issuer,
};
const gateway = createMcpGateway(base);
const scopesFor = gateway.mcpOAuth.consent?.scopesFor;
const granted = Array.isArray(gateway.mcpOAuth.grants)
  ? gateway.mcpOAuth.grants.map((g) => g.scope)
  : [];
const identity: MCPAuthResult = {
  credential: "oauth",
  oauthClientId: clientId,
  oauthFamilyId: "family",
  oauthHasRefreshToken: true,
  oauthResource: `${issuer}/mcp`,
  scopes: granted.slice(0, 1),
  user: owner,
};
const names = async (overrides: Partial<MCPAuthResult>) =>
  (await gateway.mcpToolProvider({...identity, ...overrides})).map((tool) => tool.name);

describe("gateway access", () => {
  it("intersects owners, app permissions and consent", async () => {
    expect(granted).toHaveLength(2);
    expect(await names({})).toEqual(["logs"]);
    expect(await names({scopes: granted.slice(1), user: {...owner, id: "two"}})).toEqual([
      "issues",
    ]);
    expect(await names({oauthClientId: "limited"})).toEqual([]);
    expect(await names({oauthClientId: "limited", scopes: granted})).toEqual(["issues"]);
    expect(await scopesFor?.({clientId, userId: "other"})).toEqual([]);
  });
  it("accepts a trailing-slash resource but not another audience", async () => {
    expect(await names({oauthResource: `${issuer}/mcp/`})).toEqual(["logs"]);
    expect(await names({oauthResource: "https://other.example/mcp"})).toEqual([]);
  });
  it("denies unverified or unrelated credentials", async () => {
    for (const change of [
      {credential: "jwt"},
      {credential: "better-auth-session"},
      {credential: "mcp-service-token", serviceTokenId: "abc"},
      {oauthResource: "https://other.example/mcp"},
      {oauthFamilyId: undefined},
      {oauthHasRefreshToken: false},
      {oauthHasRefreshToken: undefined},
      {oauthClientId: "unknown"},
      {scopes: []},
      {user: {...owner, id: "other"}},
    ] satisfies Partial<MCPAuthResult>[]) {
      expect(await names(change)).toEqual([]);
    }
  });
  it("requires a fresh scope for writes without changing existing read approvals", async () => {
    const grant = base.grants[0];
    const reads = createMcpGateway({...base, grants: [{...grant, access: "read"}]});
    expect(await reads.mcpToolProvider(identity)).toHaveLength(1);
    const writes = createMcpGateway({...base, grants: [{...grant, access: "write"}]});
    expect(await writes.mcpToolProvider(identity)).toEqual([]);
    const scopes = await writes.mcpOAuth.consent?.scopesFor?.({clientId, userId: "one"});
    const tools = await writes.mcpToolProvider({...identity, scopes: scopes?.slice()});
    expect(tools.map((t) => t.access)).toEqual(["write"]);
    expect(writes.mcpOAuth.grants).toMatchObject([{access: "write", label: "Write · logs"}]);
  });
  it("requires fresh consent after expanding a tool set or changing targets", async () => {
    const grant = base.grants[0];
    const tool = grant.tools[0];
    for (const tools of [
      [tool, {...tool, name: "more"}],
      [{...tool, upstream: {...tool.upstream, tool: "other"}}],
    ]) {
      const changed = createMcpGateway({...base, grants: [{...grant, tools}]});
      expect(await changed.mcpToolProvider(identity)).toEqual([]);
    }
  });
  it("rechecks policy and maps machine scopes only by explicit token ID", async () => {
    const custom = createMcpGateway({
      ...base,
      auth: {
        scopesForApp: () => {
          throw new Error("offline");
        },
        scopesForServiceToken: ({serviceTokenId}) => (serviceTokenId === "known" ? ["issues"] : []),
      },
    });
    expect(await custom.mcpToolProvider(identity)).toEqual([]);
    const machine = {...identity, credential: "mcp-service-token" as const};
    expect(await custom.mcpToolProvider({...machine, serviceTokenId: "unknown"})).toEqual([]);
    expect(
      (await custom.mcpToolProvider({...machine, serviceTokenId: "known"})).map((t) => t.name)
    ).toEqual(["issues"]);
  });
  it("rejects insecure targets and collisions", () => {
    const grant = base.grants[0];
    const tool = grant.tools[0];
    expect(() => createMcpGateway({...base, grants: [grant, grant]})).toThrow();
    expect(() => createMcpGateway({...base, grants: [{...grant, tools: [tool, tool]}]})).toThrow();
    expect(() => createMcpGateway({...base, grants: []})).toThrow();
    for (const url of [
      "http://private.example",
      "https://user:pass@example.com",
      "https://example.com?token=x",
    ]) {
      expect(() =>
        createMcpGateway({
          ...base,
          grants: [{...grant, tools: [{...tool, upstream: {...tool.upstream, url}}]}],
        })
      ).toThrow();
    }
  });
  it("never follows a redirect to another service", async () => {
    let followed = false;
    const target = Bun.serve({
      fetch: () => {
        followed = true;
        return new Response("secret");
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    const source = Bun.serve({
      fetch: () => Response.redirect(target.url.href, 307),
      hostname: "127.0.0.1",
      port: 0,
    });
    try {
      const grant = base.grants[0];
      const tool = grant.tools[0];
      const proxy = createMcpGateway({
        ...base,
        grants: [
          {...grant, tools: [{...tool, upstream: {...tool.upstream, url: source.url.href}}]},
        ],
      });
      const scopes = await proxy.mcpOAuth.consent?.scopesFor?.({clientId, userId: "one"});
      const [route] = await proxy.mcpToolProvider({...identity, scopes: scopes?.slice()});
      expect(await route.handler({q: "query"})).toEqual({
        content: [{text: "Upstream unavailable", type: "text"}],
        isError: true,
      });
      expect(followed).toBe(false);
    } finally {
      source.stop(true);
      target.stop(true);
    }
  });
});
