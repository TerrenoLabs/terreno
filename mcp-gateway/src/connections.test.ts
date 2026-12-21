import {afterAll, beforeEach, describe, expect, it} from "bun:test";
import {createMcpHandler, McpServer} from "@modelcontextprotocol/server";
import {McpOAuthClient, McpServiceToken, TerrenoApp, type TerrenoUserModel} from "@terreno/api";
import {authAsUser, setupDb, UserModel} from "@terreno/api/testing";
import mongoose from "mongoose";
import supertest from "supertest";
import type TestAgent from "supertest/lib/agent";
import {z} from "zod";
import {createManagedGateway} from "./admin";
import {
  decryptCredential,
  encryptCredential,
  parseCredentialKey,
  resolveConnectionsMode,
} from "./connections";

const KEY = "a".repeat(64);
const SECRET = "upstream-secret-value";
const issuer = "https://connections.example";

const servers: ReturnType<typeof Bun.serve>[] = [];
const startUpstream = (tools: string[], token = SECRET): string => {
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({name: "upstream", version: "1"});
      for (const name of tools) {
        server.registerTool(name, {inputSchema: z.strictObject({q: z.string()})}, async () => ({
          content: [{text: name, type: "text"}],
        }));
      }
      return server;
    },
    {legacy: "stateless"}
  );
  const listener = Bun.serve({
    fetch: async (request) =>
      request.headers.get("authorization") === `Bearer ${token}`
        ? handler.fetch(request)
        : new Response(null, {status: 401}),
    hostname: "127.0.0.1",
    port: 0,
  });
  servers.push(listener);
  return new URL("/mcp", listener.url).href;
};

afterAll(() => {
  for (const listener of servers) {
    listener.stop(true);
  }
});

const grantList = (value: unknown): {scope: string}[] =>
  typeof value === "function" ? value() : Array.isArray(value) ? value : [];

describe("resolveConnectionsMode", () => {
  it("defaults to admin and lets the environment only tighten it", () => {
    expect(resolveConnectionsMode(undefined, undefined)).toBe("admin");
    expect(resolveConnectionsMode("config", undefined)).toBe("config");
    expect(resolveConnectionsMode(undefined, "config")).toBe("config");
    expect(resolveConnectionsMode("admin", " CONFIG ")).toBe("config");
    expect(resolveConnectionsMode("config", "admin")).toBe("config");
  });

  it("rejects unknown values so a typo cannot silently unlock", () => {
    expect(() => resolveConnectionsMode(undefined, "locked")).toThrow();
    expect(() => resolveConnectionsMode("open" as never, undefined)).toThrow();
  });
});

describe("credential encryption", () => {
  it("round-trips and binds the ciphertext to its connection", () => {
    const key = parseCredentialKey(KEY) as Buffer;
    const sealed = encryptCredential(key, SECRET, "one");
    expect(JSON.stringify(sealed)).not.toContain(SECRET);
    expect(decryptCredential(key, sealed, "one")).toBe(SECRET);
    expect(() => decryptCredential(key, sealed, "two")).toThrow();
    expect(() =>
      decryptCredential(parseCredentialKey("b".repeat(64)) as Buffer, sealed, "one")
    ).toThrow();
  });

  it("accepts hex or base64 32-byte keys only", () => {
    expect(parseCredentialKey(undefined)).toBeUndefined();
    expect(parseCredentialKey(Buffer.alloc(32, 1).toString("base64"))?.length).toBe(32);
    expect(() => parseCredentialKey("short")).toThrow();
  });
});

describe("admin-managed connections", () => {
  const Connection = () => mongoose.model("McpGatewayConnection");
  const Policy = () => mongoose.model("McpGatewayPolicy");
  const build = (options: Partial<Parameters<typeof createManagedGateway>[0]> = {}) =>
    createManagedGateway({
      consentUrl: `${issuer}/consent`,
      credentialKey: KEY,
      issuer,
      userModel: UserModel as unknown as TerrenoUserModel,
      ...options,
    });
  let gateway: ReturnType<typeof build>;
  let admin: TestAgent;

  const agentFor = async (instance: ReturnType<typeof build>): Promise<TestAgent> =>
    authAsUser(
      await new TerrenoApp({skipListen: true, userModel: UserModel as unknown as TerrenoUserModel})
        .register(instance.router)
        .build(),
      "admin"
    );

  beforeEach(async () => {
    await setupDb();
    gateway = build();
    await Policy().deleteMany({});
    await Connection().deleteMany({});
    await gateway.refresh();
    admin = await agentFor(gateway);
  });

  it("discovers a new server, stores its credential encrypted and never returns it", async () => {
    const url = startUpstream(["search", "rename"]);
    const res = await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "Ops", prefix: "ops_", readOnlyTools: ["search"], url});
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(SECRET);
    expect(res.body.data.connectionsMode).toBe("admin");
    const [connection] = res.body.data.connections;
    expect(connection).toMatchObject({hasCredential: true, name: "Ops", toolCount: 2, url});
    const tools = res.body.data.catalog.filter(
      (entry: {connectionId?: string}) => entry.connectionId === connection.id
    );
    expect(tools.map((entry: {tools: string[]}) => entry.tools[0]).sort()).toEqual([
      "ops_rename",
      "ops_search",
    ]);
    expect(tools.find((entry: {tools: string[]}) => entry.tools[0] === "ops_search").access).toBe(
      "read"
    );
    const raw = await Connection().collection.findOne({});
    expect(JSON.stringify(raw)).not.toContain(SECRET);
    expect(grantList(gateway.settings.mcpOAuth.grants).map((grant) => grant.scope)).toEqual(
      tools.map((entry: {scope: string}) => entry.scope)
    );
  });

  it("stores nothing when the server cannot be listed with the credential", async () => {
    const url = startUpstream(["search"]);
    const res = await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: "wrong", name: "Ops", url});
    expect(res.status).toBe(400);
    expect(await Connection().countDocuments()).toBe(0);
  });

  it("rejects invalid URLs and a new connection without a credential", async () => {
    const url = startUpstream(["search"]);
    for (const body of [
      {credential: SECRET, name: "Ops", url: "http://internal.example/mcp"},
      {credential: SECRET, name: "Ops", url: `${url}?token=x`},
      {name: "Ops", url},
    ]) {
      expect((await admin.post("/mcp-gateway/saveConnection").send(body)).status).toBe(400);
    }
  });

  it("refuses loopback servers when not allowed", async () => {
    const locked = build({allowLoopbackConnections: false});
    const agent = await agentFor(locked);
    const res = await agent
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "Ops", url: startUpstream(["search"])});
    expect(res.status).toBe(400);
  });

  it("refuses colliding tool names until a prefix separates them", async () => {
    const first = startUpstream(["search"]);
    const second = startUpstream(["search"]);
    await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "A", url: first});
    const clash = await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "B", url: second});
    expect(clash.status).toBe(400);
    const prefixed = await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "B", prefix: "b_", url: second});
    expect(prefixed.status).toBe(200);
  });

  it("changes wire scopes when the credential is replaced but not on a rename", async () => {
    const url = startUpstream(["search"]);
    const created = await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "Ops", url});
    const {id} = created.body.data.connections[0];
    const scopeOf = (body: {data: {catalog: {scope: string}[]}}) => body.data.catalog[0].scope;
    const renamed = await admin
      .post("/mcp-gateway/saveConnection")
      .send({id, name: "Renamed", url});
    expect(renamed.status).toBe(200);
    expect(scopeOf(renamed.body)).toBe(scopeOf(created.body));
    const rotated = await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, id, name: "Renamed", url});
    expect(scopeOf(rotated.body)).not.toBe(scopeOf(created.body));
  });

  it("lets another instance pick up connection changes", async () => {
    const other = build();
    await other.refresh();
    expect(grantList(other.settings.mcpOAuth.grants)).toEqual([]);
    await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "Ops", url: startUpstream(["search"])});
    await other.refresh();
    expect(grantList(other.settings.mcpOAuth.grants)).toHaveLength(1);
  });

  it("removes tools when a connection is deleted", async () => {
    const saved = await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "Ops", url: startUpstream(["search"])});
    const {id} = saved.body.data.connections[0];
    const deleted = await admin.post("/mcp-gateway/deleteConnection").send({id});
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.catalog).toEqual([]);
    expect(grantList(gateway.settings.mcpOAuth.grants)).toEqual([]);
  });

  it("re-lists a server's tools with the stored credential", async () => {
    const saved = await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "Ops", url: startUpstream(["search"])});
    const {id} = saved.body.data.connections[0];
    const res = await admin.post("/mcp-gateway/refreshConnection").send({id});
    expect(res.status).toBe(200);
    expect(res.body.data.connections[0].toolCount).toBe(1);
  });

  it("reports stored servers it cannot load after the key changes or goes missing", async () => {
    await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "Ops", url: startUpstream(["search"])});
    const rekeyed = await agentFor(build({credentialKey: "b".repeat(64)}));
    const wrongKey = (await rekeyed.get("/mcp-gateway/policy")).body.data;
    expect(wrongKey.connections[0].error).toBe(
      "Credential cannot be decrypted with the current key"
    );
    expect(wrongKey.catalog).toEqual([]);
    const keyless = await agentFor(build({credentialKey: ""}));
    const missing = (await keyless.get("/mcp-gateway/policy")).body.data;
    expect(missing.connections[0].error).toContain("MCP_GATEWAY_CREDENTIAL_KEY");
  });

  it("refuses a refresh that would collide instead of taking the server offline", async () => {
    await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "A", url: startUpstream(["search"])});
    const tools = ["other"];
    const saved = await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "B", url: startUpstream(tools)});
    const id = saved.body.data.connections.find((c: {name: string}) => c.name === "B").id;
    // The upstream later adds a tool whose name another server already serves.
    tools.push("search");
    const refreshed = await admin.post("/mcp-gateway/refreshConnection").send({id});
    expect(refreshed.status).toBe(400);
    const policy = (await admin.get("/mcp-gateway/policy")).body.data;
    expect(policy.connections.every((c: {error?: string}) => !c.error)).toBe(true);
    expect(policy.catalog.map((entry: {tools: string[]}) => entry.tools[0]).sort()).toEqual([
      "other",
      "search",
    ]);
  });

  it("removes a server without a credential key", async () => {
    await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "Ops", url: startUpstream(["search"])});
    const keyless = await agentFor(build({credentialKey: ""}));
    const {id} = (await keyless.get("/mcp-gateway/policy")).body.data.connections[0];
    expect((await keyless.post("/mcp-gateway/deleteConnection").send({id})).status).toBe(200);
  });

  it("answers the first policy check after boot with stored servers", async () => {
    const saved = await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "Ops", url: startUpstream(["search"])});
    const {scope} = saved.body.data.catalog[0];
    await admin.post("/mcp-gateway/savePolicy").send({
      apps: [],
      enabledScopes: [scope],
      machines: [],
      ownerIds: [],
      revision: saved.body.data.revision,
    });
    // A fresh instance, queried before its boot load could have finished.
    const fresh = build();
    await fresh.settings.mcpOAuth.consent?.scopesFor?.({clientId: "app", userId: "x"});
    expect(grantList(fresh.settings.mcpOAuth.grants).map((grant) => grant.scope)).toEqual([scope]);
  });

  it("refuses to save connections without a credential key", async () => {
    const keyless = build({credentialKey: ""});
    const agent = await agentFor(keyless);
    const res = await agent
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "Ops", url: startUpstream(["search"])});
    expect(res.status).toBe(503);
    expect((await agent.get("/mcp-gateway/policy")).body.data.credentialStorage).toBe(false);
  });

  it("locks connections to deployment config and ignores stored rows", async () => {
    await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "Ops", url: startUpstream(["search"])});
    const previous = process.env.MCP_GATEWAY_CONNECTIONS;
    process.env.MCP_GATEWAY_CONNECTIONS = "config";
    try {
      const configured = [
        {
          label: "Logs",
          scope: "logs",
          tools: [
            {
              description: "logs",
              input: {q: z.string()},
              name: "logs",
              upstream: {bearer: () => "x", tool: "logs", url: "https://private.example/mcp"},
            },
          ],
        },
      ];
      expect(() => build({connections: "admin"})).toThrow();
      const locked = build({connections: "admin", grants: configured});
      expect(locked.connectionsMode).toBe("config");
      const agent = await agentFor(locked);
      const policy = await agent.get("/mcp-gateway/policy");
      expect(policy.body.data.connectionsMode).toBe("config");
      expect(policy.body.data.connections).toEqual([]);
      expect(policy.body.data.catalog.map((entry: {key: string}) => entry.key)).toEqual(["logs"]);
      const saved = await agent
        .post("/mcp-gateway/saveConnection")
        .send({credential: SECRET, name: "Ops", url: startUpstream(["search"])});
      expect(saved.status).toBe(403);
      const id = String((await Connection().collection.findOne({}))?._id);
      expect((await agent.post("/mcp-gateway/deleteConnection").send({id})).status).toBe(403);
    } finally {
      if (previous === undefined) {
        delete process.env.MCP_GATEWAY_CONNECTIONS;
      } else {
        process.env.MCP_GATEWAY_CONNECTIONS = previous;
      }
    }
  });

  it("serves a connection added after the app was built, without a restart", async () => {
    // Build the real app first, so its resolved OAuth options predate the new connection.
    const users = await setupDb();
    await McpOAuthClient.deleteMany({});
    await McpServiceToken.collection.deleteMany({});
    const app = await new TerrenoApp({
      ...gateway.settings,
      mcpServiceTokens: {enabled: true, publicMcpUrl: `${issuer}/mcp`},
      skipListen: true,
      userModel: UserModel as unknown as TerrenoUserModel,
    })
      .register(gateway.router)
      .build();
    const agent = await authAsUser(app, "admin");
    await McpOAuthClient.create({
      clientId: "app",
      clientName: "App",
      grantTypes: ["authorization_code"],
      redirectUris: ["https://app.example/cb"],
    });
    const {mcpServiceToken, token} = await McpServiceToken.issueFor(
      {_id: users[0]._id},
      {name: "Machine"}
    );
    const saved = await agent
      .post("/mcp-gateway/saveConnection")
      .send({credential: SECRET, name: "Ops", url: startUpstream(["search"])});
    expect(saved.status).toBe(200);
    const {scope} = saved.body.data.catalog[0];

    const metadata = await supertest(app).get("/.well-known/oauth-authorization-server");
    expect(metadata.body.scopes_supported).toEqual([scope]);
    const authorize = (requested: string) =>
      supertest(app)
        .get("/oauth/authorize")
        .query({
          client_id: "app",
          code_challenge: "a".repeat(43),
          code_challenge_method: "S256",
          redirect_uri: "https://app.example/cb",
          response_type: "code",
          scope: requested,
        });
    expect((await authorize("unknown.scope")).headers.location).toContain("invalid_scope");
    const accepted = await authorize(scope);
    expect(accepted.status).toBe(302);
    expect(accepted.headers.location).not.toContain("invalid_scope");

    const policy = await agent.post("/mcp-gateway/savePolicy").send({
      apps: [],
      enabledScopes: [scope],
      machines: [{clientId: String(mcpServiceToken._id), scopes: [scope]}],
      ownerIds: [String(users[0]._id)],
      revision: saved.body.data.revision,
    });
    expect(policy.status).toBe(200);
    const listed = await supertest(app)
      .post("/mcp")
      .set("authorization", `Bearer ${token}`)
      .set("accept", "application/json, text/event-stream")
      .send({id: 1, jsonrpc: "2.0", method: "tools/list", params: {}});
    const text = listed.text.includes("data:") ? listed.text.split("data:")[1] : listed.text;
    expect(JSON.parse(text).result.tools.map((tool: {name: string}) => tool.name)).toEqual([
      "search",
    ]);
    // The call reaches the upstream with the decrypted credential.
    const called = await supertest(app)
      .post("/mcp")
      .set("authorization", `Bearer ${token}`)
      .set("accept", "application/json, text/event-stream")
      .send({
        id: 2,
        jsonrpc: "2.0",
        method: "tools/call",
        params: {arguments: {q: "x"}, name: "search"},
      });
    const result = called.text.includes("data:") ? called.text.split("data:")[1] : called.text;
    expect(JSON.parse(result).result).toEqual({content: [{text: "search", type: "text"}]});
  });
});
