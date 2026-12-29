import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {createHash, randomBytes} from "node:crypto";
import type express from "express";
import mongoose, {model, Schema} from "mongoose";
import supertest from "supertest";
import type TestAgent from "supertest/lib/agent";

import {modelRouter} from "../api";
import type {UserModel as UserModelType} from "../auth";
import {BetterAuthApp} from "../betterAuthApp";
import {logger} from "../logger";
import {McpOAuthAuthorization} from "../models/mcpOAuthAuthorization";
import {McpOAuthClient} from "../models/mcpOAuthClient";
import {McpOAuthToken} from "../models/mcpOAuthToken";
import {McpServiceToken} from "../models/mcpServiceToken";
import {Permissions} from "../permissions";
import {TerrenoApp} from "../terrenoApp";
import {authAsUser, setupDb, UserModel} from "../tests";
import {
  resetAccountSecurityState,
  securityUserModel,
  testBetterAuthConfig,
} from "../tests/accountSecurityTestApp";
import type {McpOAuthOptions, ResolvedMcpOAuthOptions} from "./oauthMetadata";
import {clearMCPRegistry} from "./registry";

const typedUserModel = UserModel as unknown as UserModelType;

const ISSUER = "https://api.example.com";
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

const oauthOptions: McpOAuthOptions = {
  allowedRedirectHosts: ["claude.ai"],
  consentUrl: "https://app.example.com/oauth/consent",
  dynamicClientRegistration: true,
  enabled: true,
  issuer: ISSUER,
};

const noteSchema = new Schema({title: {description: "Note title", type: String}});
const RuntimeNote =
  (mongoose.models.OAuthRuntimeNote as mongoose.Model<{title?: string}> | undefined) ??
  model<{title?: string}>("OAuthRuntimeNote", noteSchema);

const noteRouter = () =>
  modelRouter("/oauth-runtime-notes", RuntimeNote, {
    collectionActions: {
      ping: {
        handler: async () => ({pong: true}),
        mcp: {name: "oauth_runtime_ping"},
        method: "GET",
        permissions: [Permissions.IsAuthenticated],
      },
    },
    permissions: {create: [], delete: [], list: [], read: [], update: []},
  });

const flag = {value: true};
let throwing = false;
const isEnabled = async (): Promise<boolean> => {
  if (throwing) {
    throw new Error("flag store down");
  }
  return flag.value;
};

const buildApp = (
  mcpOAuth: McpOAuthOptions = {...oauthOptions, isEnabled},
  requireAuth = true
): express.Application =>
  new TerrenoApp({
    mcpOAuth,
    mcpRequireAuth: requireAuth,
    mcpServiceTokens: true,
    skipListen: true,
    userModel: typedUserModel,
  })
    .register(noteRouter())
    .build();

const postMcp = (app: express.Application, bearer?: string): supertest.Test => {
  const request = supertest(app).post("/mcp").set("accept", "application/json, text/event-stream");
  if (bearer) {
    request.set("Authorization", `Bearer ${bearer}`);
  }
  return request.send({id: 1, jsonrpc: "2.0", method: "tools/list", params: {}});
};

const createPkce = (): {challenge: string; verifier: string} => {
  const verifier = randomBytes(32).toString("base64url");
  return {challenge: createHash("sha256").update(verifier).digest("base64url"), verifier};
};

const registerClient = async (app: express.Application): Promise<string> => {
  const res = await supertest(app)
    .post("/oauth/register")
    .send({client_name: "Claude", redirect_uris: [REDIRECT_URI]});
  expect(res.status).toBe(201);
  return res.body.client_id as string;
};

const authorize = (app: express.Application, clientId: string, challenge: string): supertest.Test =>
  supertest(app).get("/oauth/authorize").query({
    client_id: clientId,
    code_challenge: challenge,
    code_challenge_method: "S256",
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    state: "state-runtime",
  });

const requestIdFrom = (location: string): string =>
  new URL(location).searchParams.get("request") as string;

/** Runs the full flow while OAuth is on and returns an OAuth access token plus its client. */
const mintAccessToken = async (
  app: express.Application,
  agent: TestAgent
): Promise<{accessToken: string; clientId: string; refreshToken: string}> => {
  const clientId = await registerClient(app);
  const {challenge, verifier} = createPkce();
  const start = await authorize(app, clientId, challenge);
  expect(start.status).toBe(302);
  const approve = await agent.post(
    `/oauth/authorize/${requestIdFrom(start.headers.location)}/approve`
  );
  expect(approve.status).toBe(200);
  const code = new URL(approve.body.data.redirectUrl).searchParams.get("code") as string;
  const token = await supertest(app).post("/oauth/token").type("form").send({
    client_id: clientId,
    code,
    code_verifier: verifier,
    grant_type: "authorization_code",
    redirect_uri: REDIRECT_URI,
  });
  expect(token.status).toBe(200);
  return {
    accessToken: token.body.access_token as string,
    clientId,
    refreshToken: token.body.refresh_token as string,
  };
};

describe("mcpOAuth.isEnabled runtime switch", () => {
  let app: express.Application;
  let agent: TestAgent;
  let user: mongoose.Document;

  beforeEach(async () => {
    const [, notAdmin] = await setupDb();
    user = notAdmin as unknown as mongoose.Document;
    await Promise.all([
      McpOAuthAuthorization.deleteMany({}),
      McpOAuthClient.deleteMany({}),
      McpOAuthToken.deleteMany({}),
      McpServiceToken.collection.deleteMany({}),
    ]);
    clearMCPRegistry();
    flag.value = true;
    throwing = false;
    app = buildApp();
    agent = await authAsUser(app, "notAdmin");
  });

  afterEach(() => {
    flag.value = true;
    throwing = false;
  });

  it("serves authorization-server metadata, hides it when off, and restores it when on", async () => {
    const on = await supertest(app).get("/.well-known/oauth-authorization-server");
    flag.value = false;
    const off = await supertest(app).get("/.well-known/oauth-authorization-server");
    flag.value = true;
    const back = await supertest(app).get("/.well-known/oauth-authorization-server");

    expect(on.status).toBe(200);
    expect(on.body.issuer).toBe(ISSUER);
    expect(off.status).toBe(404);
    expect(back.status).toBe(200);
    expect(back.body.issuer).toBe(ISSUER);
  });

  it("answers 404 on both protected-resource URLs when off", async () => {
    flag.value = false;

    const root = await supertest(app).get("/.well-known/oauth-protected-resource");
    const suffixed = await supertest(app).get("/.well-known/oauth-protected-resource/mcp");

    expect(root.status).toBe(404);
    expect(suffixed.status).toBe(404);
  });

  it("serves protected-resource metadata while on", async () => {
    const root = await supertest(app).get("/.well-known/oauth-protected-resource");
    const suffixed = await supertest(app).get("/.well-known/oauth-protected-resource/mcp");

    expect(root.status).toBe(200);
    expect(suffixed.status).toBe(200);
  });

  it("answers 404 on POST /oauth/register when off", async () => {
    flag.value = false;

    const res = await supertest(app)
      .post("/oauth/register")
      .send({client_name: "Claude", redirect_uris: [REDIRECT_URI]});

    expect(res.status).toBe(404);
  });

  it("answers 404 on /oauth/authorize when off", async () => {
    const clientId = await registerClient(app);
    const {challenge} = createPkce();
    flag.value = false;

    const res = await authorize(app, clientId, challenge);

    expect(res.status).toBe(404);
  });

  it("answers 404 on /oauth/authorize/:request read, approve, and deny when off", async () => {
    const clientId = await registerClient(app);
    const {challenge} = createPkce();
    const start = await authorize(app, clientId, challenge);
    const requestId = requestIdFrom(start.headers.location);
    flag.value = false;

    const read = await agent.get(`/oauth/authorize/${requestId}`);
    const approve = await agent.post(`/oauth/authorize/${requestId}/approve`);
    const deny = await agent.post(`/oauth/authorize/${requestId}/deny`);

    expect(read.status).toBe(404);
    expect(approve.status).toBe(404);
    expect(deny.status).toBe(404);
    const stillPending = await McpOAuthAuthorization.findOneOrNone({requestId});
    expect(stillPending?.status).toBe("pending");
  });

  it("answers 404 on /oauth/token and /oauth/revoke when off", async () => {
    const {clientId, refreshToken} = await mintAccessToken(app, agent);
    flag.value = false;

    const token = await supertest(app).post("/oauth/token").type("form").send({
      client_id: clientId,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    const revoke = await supertest(app)
      .post("/oauth/revoke")
      .type("form")
      .send({client_id: clientId, token: refreshToken});

    expect(token.status).toBe(404);
    expect(revoke.status).toBe(404);
  });

  it("rejects an OAuth access token on /mcp while off and accepts it again when on", async () => {
    const {accessToken} = await mintAccessToken(app, agent);
    const before = await postMcp(app, accessToken);
    flag.value = false;
    const during = await postMcp(app, accessToken);
    flag.value = true;
    const after = await postMcp(app, accessToken);

    expect(accessToken).toStartWith("mcpat_");
    expect(before.status).toBe(200);
    expect(during.status).toBe(401);
    expect(after.status).toBe(200);
  });

  it("answers 404 on differently-cased OAuth paths when off, as Express routes them", async () => {
    flag.value = false;

    const register = await supertest(app)
      .post("/OAuth/Register")
      .send({client_name: "Claude", redirect_uris: [REDIRECT_URI]});
    const authorizeRes = await supertest(app).get("/OAUTH/authorize");
    const metadata = await supertest(app).get("/.well-known/OAuth-Authorization-Server");
    const resource = await supertest(app).get("/.well-known/OAuth-Protected-Resource/mcp");

    expect(register.status).toBe(404);
    expect(authorizeRes.status).toBe(404);
    expect(metadata.status).toBe(404);
    expect(resource.status).toBe(404);
  });

  it("refuses an issued OAuth bearer while off even when anonymous MCP access is allowed", async () => {
    const {accessToken} = await mintAccessToken(app, agent);
    const anonymousApp = buildApp({...oauthOptions, isEnabled}, false);
    flag.value = false;
    const anonymous = await postMcp(anonymousApp);

    const bearer = await postMcp(anonymousApp, accessToken);

    expect(anonymous.status).toBe(200);
    expect(bearer.status).toBe(401);
  });

  it("keeps the previous public resolved-options shape assignable", () => {
    // Compile-time check: a resolved object without the runtime-switch keys still typechecks.
    const legacy: ResolvedMcpOAuthOptions = {} as Omit<ResolvedMcpOAuthOptions, "isEnabled">;
    const legacyCimd: NonNullable<ResolvedMcpOAuthOptions["clientIdMetadataDocuments"]> = {
      allowedClientIds: [],
      fetch: async () => new Response(),
    };
    expect(legacy).toBeDefined();
    expect(legacyCimd.isEnabled).toBeUndefined();
  });

  it("answers a plain 401 with no OAuth challenge when off and unauthenticated", async () => {
    flag.value = false;

    const res = await postMcp(app);

    expect(res.status).toBe(401);
    expect(res.body.title).toBe("Authentication required");
    expect(res.headers["www-authenticate"]).toBeUndefined();
  });

  it("still sends the OAuth challenge when on and unauthenticated", async () => {
    const res = await postMcp(app);

    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toStartWith("Bearer resource_metadata=");
  });

  it("leaves service tokens working when off", async () => {
    const {token} = await McpServiceToken.issueFor(user as never, {name: "Agent"});
    flag.value = false;

    const res = await postMcp(app, token);

    expect(res.status).toBe(200);
    expect(res.text).toContain("oauth_runtime_ping");
  });

  it("treats a throwing isEnabled as off and logs one error line", async () => {
    throwing = true;
    const errorSpy = spyOn(logger, "error").mockImplementation(() => logger);
    try {
      const res = await supertest(app).get("/.well-known/oauth-authorization-server");

      expect(res.status).toBe(404);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("keeps OAuth always on when isEnabled is absent", async () => {
    const plain = buildApp(oauthOptions);

    const metadata = await supertest(plain).get("/.well-known/oauth-authorization-server");
    const register = await supertest(plain)
      .post("/oauth/register")
      .send({client_name: "Claude", redirect_uris: [REDIRECT_URI]});

    expect(metadata.status).toBe(200);
    expect(register.status).toBe(201);
  });

  it("supports a synchronous isEnabled returning false", async () => {
    const syncApp = buildApp({...oauthOptions, isEnabled: () => false});

    const res = await supertest(syncApp).get("/.well-known/oauth-authorization-server");

    expect(res.status).toBe(404);
  });

  describe("built-in consent page", () => {
    it("answers 404 on /oauth/consent/:request when off", async () => {
      await resetAccountSecurityState();
      const builtinApp = new TerrenoApp({
        mcpOAuth: {
          ...oauthOptions,
          consent: {mode: "builtin", requireAdmin: true},
          consentUrl: undefined,
          isEnabled,
        },
        skipListen: true,
        userModel: securityUserModel,
      })
        .register(new BetterAuthApp({config: testBetterAuthConfig(), userModel: securityUserModel}))
        .register(noteRouter())
        .build();
      const clientId = await registerClient(builtinApp);
      const {challenge} = createPkce();
      const start = await authorize(builtinApp, clientId, challenge);
      expect(start.status).toBe(302);
      const consentPath = new URL(start.headers.location).pathname;
      const on = await supertest(builtinApp).get(consentPath);
      flag.value = false;

      const get = await supertest(builtinApp).get(consentPath);
      const post = await supertest(builtinApp).post(consentPath).send({});

      expect(on.status).toBe(200);
      expect(get.status).toBe(404);
      expect(post.status).toBe(404);
    });
  });
});

describe("switching mcpOAuth.grants from readWrite to perTool", () => {
  beforeEach(async () => {
    await setupDb();
    await Promise.all([
      McpOAuthAuthorization.deleteMany({}),
      McpOAuthClient.deleteMany({}),
      McpOAuthToken.deleteMany({}),
    ]);
    clearMCPRegistry();
  });

  it("keeps tokens issued before the switch working, through a refresh", async () => {
    const before = buildApp({...oauthOptions, grants: "readWrite"});
    const minted = await mintAccessToken(before, await authAsUser(before, "notAdmin"));

    // Restart on per-tool grants against the same database.
    clearMCPRegistry();
    const after = buildApp({...oauthOptions, grants: "perTool"});
    const listed = await postMcp(after, minted.accessToken);
    expect(listed.status).toBe(200);
    expect(listed.text).toContain("oauth_runtime_ping");

    const refreshed = await supertest(after).post("/oauth/token").type("form").send({
      client_id: minted.clientId,
      grant_type: "refresh_token",
      refresh_token: minted.refreshToken,
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.scope).toBe("mcp:read mcp:write");
    const relisted = await postMcp(after, refreshed.body.access_token);
    expect(relisted.text).toContain("oauth_runtime_ping");

    // New connections ask tool by tool; the old umbrella scopes are no longer offered.
    const {challenge} = createPkce();
    const umbrella = await authorize(after, minted.clientId, challenge).query({scope: "mcp:read"});
    expect(umbrella.headers.location ?? "").not.toContain("/oauth/consent");
  });

  it("serves a per-tool token only the tools it was granted", async () => {
    const app = buildApp({...oauthOptions, grants: "perTool"});
    const agent = await authAsUser(app, "notAdmin");
    const clientId = await registerClient(app);
    const {challenge, verifier} = createPkce();
    const start = await authorize(app, clientId, challenge);
    const requestId = requestIdFrom(start.headers.location);
    const pending = await agent.get(`/oauth/authorize/${requestId}`);
    expect(pending.body.data.grants).toContainEqual({
      access: "read",
      description: expect.any(String),
      label: "oauth_runtime_ping",
      scope: "mcp:tool:oauth_runtime_ping",
    });
    const approve = await agent
      .post(`/oauth/authorize/${requestId}/approve`)
      .send({scope: "mcp:tool:oauth_runtime_ping"});
    const code = new URL(approve.body.data.redirectUrl).searchParams.get("code") as string;
    const token = await supertest(app).post("/oauth/token").type("form").send({
      client_id: clientId,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: REDIRECT_URI,
    });
    expect(token.body.scope).toBe("mcp:tool:oauth_runtime_ping");
    expect((await postMcp(app, token.body.access_token)).text).toContain("oauth_runtime_ping");
  });
});
