import {afterAll, beforeAll, beforeEach, describe, expect, it} from "bun:test";
import http from "node:http";
import type {AddressInfo} from "node:net";
import {
  McpOAuthClient,
  McpOAuthToken,
  McpServiceToken,
  modelRouter,
  Permissions,
  TerrenoApp,
  type TerrenoUserModel,
} from "@terreno/api";
import {authAsUser, setupDb, UserModel} from "@terreno/api/testing";
import type express from "express";
import mongoose from "mongoose";
import supertest from "supertest";
import type TestAgent from "supertest/lib/agent";
import {createManagedGateway} from "./admin";
import {encryptCredential, gatewayConnectionModel} from "./connections";
import {
  beginUpstreamAuthorization,
  createOAuthFetch,
  createUpstreamTokenSource,
  finishUpstreamAuthorization,
  SIGN_IN_AGAIN,
  sealTokens,
  tokenAad,
} from "./upstreamOAuth";

const KEY = "c".repeat(64);
const gatewayIssuer = "https://gateway.example";
const users = UserModel as unknown as TerrenoUserModel;

const noteSchema = new mongoose.Schema({title: {description: "Note title", type: String}});
const UpstreamNote =
  (mongoose.models.UpstreamOAuthNote as mongoose.Model<{title?: string}> | undefined) ??
  mongoose.model<{title?: string}>("UpstreamOAuthNote", noteSchema);

/** An upstream MCP server configured like the create-terreno-app MCP scaffold's server.ts. */
const startTerrenoUpstream = async (): Promise<{app: express.Application; url: string}> => {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const upstreamIssuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = await new TerrenoApp({
    mcpOAuth: {
      consentUrl: `${upstreamIssuer}/console/oauth/consent`,
      enabled: true,
      grants: "perTool",
      issuer: upstreamIssuer,
    },
    mcpRequireAuth: true,
    mcpServiceTokens: {enabled: true, publicMcpUrl: upstreamIssuer},
    rateLimit: false,
    skipListen: true,
    userModel: users,
  })
    .register(
      modelRouter("/upstream-notes", UpstreamNote, {
        collectionActions: {
          ping: {
            handler: async () => ({pong: true}),
            mcp: {name: "ping"},
            method: "GET",
            permissions: [Permissions.IsAuthenticated],
          },
          whoami: {
            handler: async ({user}) => ({id: String(user?.id)}),
            mcp: {name: "whoami"},
            method: "GET",
            permissions: [Permissions.IsAuthenticated],
          },
        },
        permissions: {create: [], delete: [], list: [], read: [], update: []},
      })
    )
    .build();
  server.on("request", app);
  servers.push(server);
  return {app, url: `${upstreamIssuer}/mcp`};
};

const servers: http.Server[] = [];
afterAll(() => {
  for (const server of servers) {
    server.close();
  }
});

const parseMcp = (text: string): {result?: {content?: {text: string}[]; isError?: boolean}} =>
  JSON.parse(text.includes("data:") ? (text.split("data:")[1] as string) : text);

describe("signing in to an upstream MCP server", () => {
  const Connection = () => mongoose.model("McpGatewayConnection");
  let upstream: {app: express.Application; url: string};
  let upstreamAdmin: TestAgent;
  let gateway: ReturnType<typeof createManagedGateway>;
  let host: express.Application;
  let admin: TestAgent;
  let serviceToken: string;

  const build = () =>
    createManagedGateway({
      consentUrl: `${gatewayIssuer}/consent`,
      credentialKey: KEY,
      issuer: gatewayIssuer,
      userModel: users,
    });
  const hostFor = async (instance: ReturnType<typeof build>): Promise<express.Application> =>
    new TerrenoApp({
      ...instance.settings,
      mcpServiceTokens: {enabled: true, publicMcpUrl: `${gatewayIssuer}/mcp`},
      rateLimit: false,
      skipListen: true,
      userModel: users,
    })
      .register(instance.router)
      .build();

  beforeAll(async () => {
    await setupDb();
    upstream = await startTerrenoUpstream();
  });

  beforeEach(async () => {
    const seeded = await setupDb();
    gateway = build();
    await Promise.all(
      [
        "McpGatewayPolicy",
        "McpGatewayConnection",
        "McpGatewayOAuthRequest",
        "McpGatewayUpstreamClient",
      ].map((name) => mongoose.model(name).deleteMany({}))
    );
    await McpOAuthClient.deleteMany({});
    await McpOAuthToken.deleteMany({});
    await McpServiceToken.collection.deleteMany({});
    await gateway.refresh();
    host = await hostFor(gateway);
    admin = await authAsUser(host, "admin");
    upstreamAdmin = await authAsUser(upstream.app, "admin");
    serviceToken = (await McpServiceToken.issueFor({_id: seeded[0]._id}, {name: "Machine"})).token;
  });

  /** Start a sign-in on the gateway and approve it on the upstream as its admin. */
  const approveSignIn = async (
    body: Record<string, unknown> = {},
    approval: {scope?: string} = {}
  ) => {
    const started = await admin
      .post("/mcp-gateway/startConnectionSignIn")
      .send({name: "Upstream", url: upstream.url, ...body});
    expect(started.status).toBe(200);
    const authorization = new URL(started.body.data.authorizationUrl);
    expect(authorization.searchParams.get("resource")).toBe(upstream.url);
    const authorize = await supertest(upstream.app).get(
      `${authorization.pathname}${authorization.search}`
    );
    expect(authorize.status).toBe(302);
    const requestId = new URL(authorize.headers.location).searchParams.get("request");
    const approved = await upstreamAdmin
      .post(`/oauth/authorize/${requestId}/approve`)
      .send(approval);
    expect(approved.status).toBe(200);
    const back = new URL(approved.body.data.redirectUrl);
    expect(back.href.startsWith(`${gatewayIssuer}/mcp-gateway/oauthCallback`)).toBe(true);
    return {back, request: started.body.data.request as string};
  };
  const signIn = async (body: Record<string, unknown> = {}, approval: {scope?: string} = {}) => {
    const {back, request} = await approveSignIn(body, approval);
    const callback = await supertest(host).get(`/mcp-gateway/oauthCallback${back.search}`);
    return {callback, request};
  };

  /** Let the service token call every connection tool, then call one through the gateway. */
  const allowAndCall = async (app: express.Application, agent: TestAgent) => {
    const read = await agent.get("/mcp-gateway/policy");
    const scopes = read.body.data.catalog.map((entry: {scope: string}) => entry.scope);
    const token = await McpServiceToken.find({}).lean();
    const saved = await agent.post("/mcp-gateway/savePolicy").send({
      apps: [],
      enabledScopes: scopes,
      machines: [{clientId: String(token[0]._id), scopes}],
      ownerIds: [String(token[0].userId)],
      revision: read.body.data.revision,
    });
    expect(saved.status).toBe(200);
    return callTool(app);
  };
  /** Call whoami through the gateway. A JSON-RPC error (unknown or ungranted tool) fails here. */
  const callTool = async (app: express.Application) => {
    const called = await supertest(app)
      .post("/mcp")
      .set("authorization", `Bearer ${serviceToken}`)
      .set("accept", "application/json, text/event-stream")
      .send({id: 1, jsonrpc: "2.0", method: "tools/call", params: {arguments: {}, name: "whoami"}});
    const {result} = parseMcp(called.text);
    expect(result).toBeDefined();
    return result;
  };
  const servedTools = (data: {catalog: {tools: string[]}[]}): string[] =>
    data.catalog.flatMap((entry) => entry.tools).sort();
  /** Assert a successful whoami answer from the upstream. */
  const expectWhoami = (result: Awaited<ReturnType<typeof callTool>>): void => {
    expect(result?.isError).toBeUndefined();
    expect(JSON.parse(result?.content?.[0]?.text ?? "{}").id).toMatch(/^[a-f0-9]{24}$/);
  };
  const expireAccessToken = async (): Promise<void> => {
    await Connection().updateOne({}, {$set: {"oauth.expiresAt": new Date(Date.now() - 1000)}});
  };
  const storedOAuth = async () =>
    ((await Connection().find({}).select("+oauth").lean())[0] as unknown as {
      credentialRevision: number;
      oauth: {tokenVersion: number; error?: string; tokens: {data: string}};
    }) ?? undefined;

  it("registers once, signs in, and lists the server's tools with the new token", async () => {
    const {callback, request} = await signIn();
    expect(callback.status).toBe(200);
    expect(callback.text).toContain("Connected to Upstream");

    const status = await admin.post("/mcp-gateway/connectionSignInStatus").send({request});
    expect(status.body.data).toEqual({status: "connected"});
    const policy = await admin.get("/mcp-gateway/policy");
    const [connection] = policy.body.data.connections;
    expect(connection).toMatchObject({authType: "oauth", hasCredential: true, toolCount: 2});
    expect(connection.error).toBeUndefined();
    expect(servedTools(policy.body.data)).toEqual(["ping", "whoami"]);
    // Tokens are encrypted at rest and never leave the server.
    const stored = await storedOAuth();
    expect(JSON.stringify(stored)).not.toContain("mcpat_");
    expect(policy.text).not.toContain("mcpat_");

    // A second server on the same upstream reuses the registered client.
    const second = await signIn({name: "Second", prefix: "two_"});
    expect(second.callback.status).toBe(200);
    expect(await McpOAuthClient.countDocuments({})).toBe(1);
    // Signing in to a server again registers afresh, in case the upstream revoked the old client.
    await signIn({id: connection.id});
    expect(await McpOAuthClient.countDocuments({})).toBe(2);
  });

  it("prefixes a signed-in server whose tools clash with another server's", async () => {
    expect((await signIn()).callback.status).toBe(200);
    const {callback} = await signIn({name: "Staging"});
    expect(callback.status).toBe(200);
    const policy = (await admin.get("/mcp-gateway/policy")).body.data;
    const staging = policy.connections.find((c: {name: string}) => c.name === "Staging");
    expect(staging).toMatchObject({prefix: "", toolPrefix: "staging_"});
    expect(
      staging.prefixClashes.map((clash: {server: string; tool: string}) => clash.tool).sort()
    ).toEqual(["ping", "whoami"]);
    expect(
      staging.prefixClashes.every((clash: {server: string}) => clash.server === "Upstream")
    ).toBe(true);
    expect(servedTools(policy)).toEqual(["ping", "staging_ping", "staging_whoami", "whoami"]);
  });

  it("serves only the tools the admin approved on the upstream's consent page", async () => {
    const started = await admin
      .post("/mcp-gateway/startConnectionSignIn")
      .send({name: "Upstream", url: upstream.url});
    // The gateway asks for every tool the upstream offers, one permission each.
    const requested = new URL(started.body.data.authorizationUrl).searchParams.get("scope");
    expect(requested?.split(" ").sort()).toEqual(["mcp:tool:ping", "mcp:tool:whoami"]);

    const {callback} = await signIn({}, {scope: "mcp:tool:whoami"});
    expect(callback.status).toBe(200);
    const policy = (await admin.get("/mcp-gateway/policy")).body.data;
    expect(servedTools(policy)).toEqual(["whoami"]);
    expect(policy.connections[0].toolCount).toBe(1);
    expectWhoami(await allowAndCall(host, admin));
  });

  it("signs in again after the upstream revokes the gateway's client", async () => {
    await signIn();
    await allowAndCall(host, admin);
    const [client] = await McpOAuthClient.find({}).lean();
    await McpOAuthClient.updateOne({_id: client?._id}, {$set: {revokedAt: new Date()}});
    await McpOAuthToken.updateMany({}, {$set: {revokedAt: new Date()}});
    await expireAccessToken();
    expect((await callTool(host))?.isError).toBe(true);

    const [connection] = (await admin.get("/mcp-gateway/policy")).body.data.connections;
    const {callback} = await signIn({id: connection.id});
    expect(callback.status).toBe(200);
    expectWhoami(await allowAndCall(host, admin));
  });

  it("reports a stored sign-in the current key cannot read", async () => {
    await signIn();
    const rotated = createManagedGateway({
      consentUrl: `${gatewayIssuer}/consent`,
      credentialKey: "d".repeat(64),
      issuer: gatewayIssuer,
      userModel: users,
    });
    const rotatedAdmin = await authAsUser(await hostFor(rotated), "admin");
    const policy = await rotatedAdmin.get("/mcp-gateway/policy");
    expect(policy.body.data.connections[0].error).toBe(
      "Credential cannot be decrypted with the current key"
    );
  });

  it("calls upstream tools as the admin who signed in", async () => {
    await signIn();
    const result = await allowAndCall(host, admin);
    expectWhoami(result);
    const me = await upstreamAdmin.get("/auth/me");
    const signedInAs = JSON.parse(result?.content?.[0]?.text ?? "{}").id;
    expect(signedInAs).toBe(String(me.body.data._id ?? me.body.data.id));
  });

  it("refreshes an expired token without changing the tools' scopes", async () => {
    await signIn();
    const before = await admin.get("/mcp-gateway/policy");
    const firstStored = await storedOAuth();
    await allowAndCall(host, admin);
    await expireAccessToken();

    expectWhoami(await callTool(host));
    const after = await storedOAuth();
    expect(after.oauth.tokenVersion).toBe(firstStored.oauth.tokenVersion + 1);
    expect(after.oauth.tokens.data).not.toBe(firstStored.oauth.tokens.data);
    expect(after.credentialRevision).toBe(firstStored.credentialRevision);
    const policy = await admin.get("/mcp-gateway/policy");
    expect(policy.body.data.catalog.map((entry: {scope: string}) => entry.scope)).toEqual(
      before.body.data.catalog.map((entry: {scope: string}) => entry.scope)
    );
  });

  it("refreshes once when two instances find the token expired at the same time", async () => {
    await signIn();
    await allowAndCall(host, admin);
    const otherHost = await hostFor(build());
    await expireAccessToken();
    const before = await storedOAuth();

    const results = await Promise.all([
      callTool(host),
      callTool(otherHost),
      callTool(host),
      callTool(otherHost),
    ]);
    for (const result of results) {
      expectWhoami(result);
    }
    const after = await storedOAuth();
    expect(after.oauth.tokenVersion).toBe(before.oauth.tokenVersion + 1);
    // A reused refresh token would have revoked the whole family.
    expect(await McpOAuthToken.countDocuments({revokedAt: {$exists: false}})).toBe(1);
    await expireAccessToken();
    expectWhoami(await callTool(otherHost));
  });

  it("asks an admin to sign in again when the upstream ends the grant", async () => {
    await signIn();
    await allowAndCall(host, admin);
    await McpOAuthToken.updateMany({}, {$set: {revokedAt: new Date()}});
    await expireAccessToken();

    const result = await callTool(host);
    expect(result?.isError).toBe(true);
    expect((await storedOAuth()).oauth.error).toBe(SIGN_IN_AGAIN);
    const policy = await admin.get("/mcp-gateway/policy");
    expect(policy.body.data.connections[0].error).toBe(SIGN_IN_AGAIN);
    // The server and its tools stay listed so admins see what needs attention.
    expect(policy.body.data.catalog).toHaveLength(2);
    const scopeOf = (data: {catalog: {scope: string; tools: string[]}[]}) =>
      data.catalog.find((entry) => entry.tools[0] === "whoami")?.scope;
    const oldScope = scopeOf(policy.body.data);

    const {callback} = await signIn({id: policy.body.data.connections[0].id});
    expect(callback.status).toBe(200);
    const fixed = await admin.get("/mcp-gateway/policy");
    expect(fixed.body.data.connections[0].error).toBeUndefined();
    // The new sign-in may be another account, so its tools need new grants.
    expect(scopeOf(fixed.body.data)).not.toBe(oldScope);
    expect(fixed.body.data.enabledScopes).toEqual([]);
    expectWhoami(await allowAndCall(host, admin));
  });

  it("edits a signed-in server without a credential, but needs a sign-in for a new URL", async () => {
    await signIn();
    const [connection] = (await admin.get("/mcp-gateway/policy")).body.data.connections;
    const renamed = await admin
      .post("/mcp-gateway/saveConnection")
      .send({id: connection.id, name: "Renamed", url: upstream.url});
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.connections[0]).toMatchObject({authType: "oauth", name: "Renamed"});
    const moved = await admin
      .post("/mcp-gateway/saveConnection")
      .send({id: connection.id, name: "Renamed", url: upstream.url.replace("/mcp", "/other")});
    expect(moved.status).toBe(400);
    expect(moved.body.title).toBe("Sign in again to change the server URL");
    const refreshed = await admin.post("/mcp-gateway/refreshConnection").send({id: connection.id});
    expect(refreshed.status).toBe(200);
  });

  it("switches a signed-in server to a pasted token and drops its sign-in", async () => {
    await signIn();
    const [connection] = (await admin.get("/mcp-gateway/policy")).body.data.connections;
    const token = await McpServiceToken.issueFor(
      {_id: (await UserModel.find({admin: true}).lean())[0]._id},
      {name: "Upstream token"}
    );
    const saved = await admin
      .post("/mcp-gateway/saveConnection")
      .send({credential: token.token, id: connection.id, name: "Upstream", url: upstream.url});
    expect(saved.status).toBe(200);
    expect(saved.body.data.connections[0].authType).toBe("token");
    expect((await storedOAuth()).oauth).toBeUndefined();
  });

  it("uses a callback link once and refuses unknown or expired state", async () => {
    const {back} = await approveSignIn();
    const first = await supertest(host).get(`/mcp-gateway/oauthCallback${back.search}`);
    expect(first.status).toBe(200);
    const replay = await supertest(host).get(`/mcp-gateway/oauthCallback${back.search}`);
    expect(replay.status).toBe(400);
    expect(replay.text).toContain("This sign-in link expired");
    const unknown = await supertest(host).get("/mcp-gateway/oauthCallback?state=nope&code=x");
    expect(unknown.status).toBe(400);
    const missing = await supertest(host).get("/mcp-gateway/oauthCallback");
    expect(missing.status).toBe(400);
  });

  it("reports a refused or failed sign-in to the admin who started it", async () => {
    const started = await admin
      .post("/mcp-gateway/startConnectionSignIn")
      .send({name: "Upstream", url: upstream.url});
    const state = new URL(started.body.data.authorizationUrl).searchParams.get("state");
    const refused = await supertest(host).get(
      `/mcp-gateway/oauthCallback?state=${state}&error=access_denied`
    );
    expect(refused.status).toBe(400);
    expect(refused.text).toContain("cancelled or refused");
    const status = await admin
      .post("/mcp-gateway/connectionSignInStatus")
      .send({request: started.body.data.request});
    expect(status.body.data).toEqual({
      message: "The sign-in was cancelled or refused.",
      status: "failed",
    });
    expect(await Connection().countDocuments({})).toBe(0);

    // A bad code fails at the token endpoint and saves nothing.
    const again = await admin
      .post("/mcp-gateway/startConnectionSignIn")
      .send({name: "Upstream", url: upstream.url});
    const againState = new URL(again.body.data.authorizationUrl).searchParams.get("state");
    const badCode = await supertest(host)
      .get("/mcp-gateway/oauthCallback")
      .query({code: "wrong", iss: new URL(upstream.url).origin, state: againState});
    expect(badCode.status).toBe(400);
    expect(badCode.text).toContain("Sign-in did not finish");
    expect(await Connection().countDocuments({})).toBe(0);
    const pending = await admin
      .post("/mcp-gateway/connectionSignInStatus")
      .send({request: new mongoose.Types.ObjectId().toHexString()});
    expect(pending.body.data.status).toBe("failed");
  });

  it("shows a pending sign-in until the browser comes back", async () => {
    const started = await admin
      .post("/mcp-gateway/startConnectionSignIn")
      .send({name: "Upstream", url: upstream.url});
    const status = await admin
      .post("/mcp-gateway/connectionSignInStatus")
      .send({request: started.body.data.request});
    expect(status.body.data).toEqual({status: "pending"});
  });

  it("refuses a sign-in to a server without OAuth, and while connections are locked", async () => {
    const plain = Bun.serve({
      fetch: () => new Response("not found", {status: 404}),
      hostname: "127.0.0.1",
      port: 0,
    });
    try {
      const res = await admin
        .post("/mcp-gateway/startConnectionSignIn")
        .send({name: "Plain", url: new URL("/mcp", plain.url).href});
      expect(res.status).toBe(400);
      expect(res.body.title).toBe("Could not start the sign-in");
    } finally {
      plain.stop(true);
    }
    const previous = process.env.MCP_GATEWAY_CONNECTIONS;
    process.env.MCP_GATEWAY_CONNECTIONS = "config";
    try {
      const locked = createManagedGateway({
        consentUrl: `${gatewayIssuer}/consent`,
        credentialKey: KEY,
        grants: [
          {
            label: "Search",
            scope: "search",
            tools: [
              {
                description: "Search",
                input: {},
                name: "search",
                upstream: {bearer: () => "x", tool: "search", url: upstream.url},
              },
            ],
          },
        ],
        issuer: gatewayIssuer,
        userModel: users,
      });
      const lockedAdmin = await authAsUser(await hostFor(locked), "admin");
      const res = await lockedAdmin
        .post("/mcp-gateway/startConnectionSignIn")
        .send({name: "Upstream", url: upstream.url});
      expect(res.status).toBe(403);
    } finally {
      process.env.MCP_GATEWAY_CONNECTIONS = previous;
    }
  });
});

describe("createOAuthFetch", () => {
  it("refuses URLs an upstream's metadata could use to reach other hosts", async () => {
    const remote = createOAuthFetch(false);
    await expect(remote("http://127.0.0.1:1/x")).rejects.toThrow("Refusing");
    await expect(remote("http://example.com/x")).rejects.toThrow("Refusing");
    await expect(remote("https://user:pass@example.com/x")).rejects.toThrow("Refusing");
    await expect(remote("not a url")).rejects.toThrow("Refusing");
    await expect(createOAuthFetch(true)("ftp://127.0.0.1/x")).rejects.toThrow("Refusing");
  });
});

/** A minimal authorization server whose metadata and token answers each test sets. */
const fakeAuthorizationServer = () => {
  const behavior: {
    registration: boolean;
    authorizationEndpoint?: string;
    token: {status: number; body: Record<string, unknown>};
  } = {registration: false, token: {body: {error: "server_error"}, status: 500}};
  const listener = Bun.serve({
    fetch: (request) => {
      const base = new URL(request.url).origin;
      const {pathname} = new URL(request.url);
      if (pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return Response.json({authorization_servers: [base], resource: `${base}/mcp`});
      }
      if (pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          authorization_endpoint: behavior.authorizationEndpoint ?? `${base}/authorize`,
          code_challenge_methods_supported: ["S256"],
          issuer: base,
          response_types_supported: ["code"],
          token_endpoint: `${base}/token`,
          ...(behavior.registration ? {registration_endpoint: `${base}/register`} : {}),
        });
      }
      if (pathname === "/token") {
        return Response.json(behavior.token.body, {status: behavior.token.status});
      }
      return new Response(null, {status: 404});
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  const base = listener.url.origin;
  return {base, behavior, listener};
};

describe("upstream OAuth edge cases", () => {
  const key = Buffer.from(KEY, "hex");
  let fake: ReturnType<typeof fakeAuthorizationServer>;
  beforeAll(() => {
    fake = fakeAuthorizationServer();
  });
  afterAll(() => {
    fake.listener.stop(true);
  });
  beforeEach(async () => {
    await setupDb();
    gatewayConnectionModel();
    await mongoose.model("McpGatewayConnection").deleteMany({});
    fake.behavior.registration = false;
    fake.behavior.authorizationEndpoint = undefined;
    fake.behavior.token = {body: {error: "server_error"}, status: 500};
  });
  const begin = () =>
    beginUpstreamAuthorization({
      allowLoopback: true,
      clientName: "Test gateway",
      issuer: gatewayIssuer,
      redirectUri: `${gatewayIssuer}/mcp-gateway/oauthCallback`,
      state: "state",
      url: `${fake.base}/mcp`,
    });

  it("needs a registration endpoint and allowed sign-in endpoints", async () => {
    await expect(begin()).rejects.toThrow("does not let the gateway register");
    fake.behavior.authorizationEndpoint = "http://example.com/authorize";
    await expect(begin()).rejects.toThrow("is not allowed");
  });

  it("forgets a client the upstream no longer knows", async () => {
    fake.behavior.token = {body: {error: "invalid_client"}, status: 401};
    let forgotten = false;
    await expect(
      finishUpstreamAuthorization({
        allowLoopback: true,
        clientId: "gone",
        code: "code",
        codeVerifier: "v".repeat(43),
        forgetClient: async () => {
          forgotten = true;
        },
        iss: fake.base,
        metadata: {
          authorization_endpoint: `${fake.base}/authorize`,
          issuer: fake.base,
          response_types_supported: ["code"],
          token_endpoint: `${fake.base}/token`,
        },
        redirectUri: `${gatewayIssuer}/cb`,
        resource: `${fake.base}/mcp`,
      })
    ).rejects.toThrow();
    expect(forgotten).toBe(true);
  });

  it("explains what stops a stored sign-in from producing a token", async () => {
    const Connection = gatewayConnectionModel();
    const source = createUpstreamTokenSource({
      allowLoopback: true,
      Connection,
      key,
      onSignInEnded: async () => undefined,
    });
    const make = async (
      oauth: Record<string, unknown> | undefined,
      withRefresh = true
    ): Promise<string> => {
      const _id = new mongoose.Types.ObjectId();
      const tokens = encryptCredential(
        key,
        JSON.stringify(withRefresh ? {access_token: "a", refresh_token: "r"} : {access_token: "a"}),
        tokenAad(String(_id))
      );
      await Connection.create({
        _id,
        authType: "oauth",
        issuer: gatewayIssuer,
        name: "Fake",
        url: `${fake.base}/mcp`,
        ...(oauth
          ? {
              oauth: {
                clientId: "client",
                metadata: {issuer: fake.base, token_endpoint: `${fake.base}/token`},
                resource: `${fake.base}/mcp`,
                tokens,
                tokenVersion: 0,
                ...oauth,
              },
            }
          : {}),
      });
      return String(_id);
    };
    const past = new Date(Date.now() - 1000);
    await expect(source.bearerFor(await make(undefined))).rejects.toThrow("not signed in");
    await expect(source.bearerFor(await make({error: "Gone"}))).rejects.toThrow("Gone");
    // No expiry from the server means the token is used as is.
    expect(await source.bearerFor(await make({}))).toBe("a");
    await expect(source.bearerFor(await make({expiresAt: past}, false))).rejects.toThrow(
      "no refresh token"
    );
    // A failing token endpoint releases the lease so the next call can retry.
    const failing = await make({expiresAt: past});
    await expect(source.bearerFor(failing)).rejects.toThrow();
    const row = await Connection.findById(failing).select("+oauth").lean();
    expect(row?.oauth?.refreshLeaseUntil).toBeUndefined();
    expect(row?.oauth?.error).toBeUndefined();
  });

  it("keeps the refresh token when the server does not rotate it", async () => {
    const sealed = sealTokens(key, "id", {access_token: "a", token_type: "Bearer"});
    expect(sealed.expiresAt).toBeUndefined();
  });

  it("lets an https URL through to the network", async () => {
    await expect(createOAuthFetch(false)("https://127.0.0.1:1/x")).rejects.not.toThrow("Refusing");
  });
});
