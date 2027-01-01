import {beforeEach, describe, expect, it, spyOn} from "bun:test";
import {createHash, randomBytes} from "node:crypto";
import type express from "express";
import {DateTime} from "luxon";
import mongoose, {model, Schema} from "mongoose";
import supertest from "supertest";
import type TestAgent from "supertest/lib/agent";

import {modelRouter} from "../api";
import type {UserModel as UserModelType} from "../auth";
import {AuthToken} from "../authTokens";
import {BetterAuthApp} from "../betterAuthApp";
import {McpOAuthAuthorization} from "../models/mcpOAuthAuthorization";
import {McpOAuthClient} from "../models/mcpOAuthClient";
import {McpOAuthToken} from "../models/mcpOAuthToken";
import {McpServiceToken} from "../models/mcpServiceToken";
import {Permissions, requireOAuthScope} from "../permissions";
import {getCurrentRequestContext} from "../requestContext";
import {TerrenoApp} from "../terrenoApp";
import {authAsUser, setupDb, UserModel} from "../tests";
import {
  resetAccountSecurityState,
  SecurityUser,
  securityUserModel,
  testBetterAuthConfig,
} from "../tests/accountSecurityTestApp";
import {enrollTwoFactor, PASSWORD, uniqueEmail} from "../tests/betterAuthStubs";
import {type McpOAuthOptions, resolveMcpOAuthOption} from "./oauthMetadata";
import {clearMCPRegistry} from "./registry";

const typedUserModel = UserModel as unknown as UserModelType;

const ISSUER = "https://api.example.com";
const CONSENT_URL = "https://app.example.com/oauth/consent?theme=dark";
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
const RESOURCE_METADATA_URL = `${ISSUER}/.well-known/oauth-protected-resource/mcp`;

const oauthOptions: McpOAuthOptions = {
  allowedRedirectHosts: ["claude.ai", "*.chatgpt.com", "localhost"],
  consentUrl: CONSENT_URL,
  dynamicClientRegistration: true,
  enabled: true,
  issuer: ISSUER,
};

const noteSchema = new Schema({title: {description: "Note title", type: String}});
const OAuthNote =
  (mongoose.models.OAuthNote as mongoose.Model<{title?: string}> | undefined) ??
  model<{title?: string}>("OAuthNote", noteSchema);

const noteRouter = () =>
  modelRouter("/oauth-notes", OAuthNote, {
    collectionActions: {
      whoami: {
        handler: async ({user}) => ({
          credential: getCurrentRequestContext()?.credential ?? null,
          userId: String(user?._id),
        }),
        mcp: {name: "oauth_whoami"},
        method: "GET",
        permissions: [Permissions.IsAuthenticated],
      },
    },
    permissions: {
      create: [],
      delete: [],
      list: [Permissions.IsAuthenticated],
      read: [Permissions.IsAuthenticated],
      update: [],
    },
  });

const buildApp = (
  {mcpOAuth}: {mcpOAuth?: McpOAuthOptions} = {mcpOAuth: oauthOptions}
): express.Application =>
  new TerrenoApp({
    mcpOAuth,
    mcpServiceTokens: true,
    skipListen: true,
    userModel: typedUserModel,
  })
    .register(noteRouter())
    .build();

const createPkce = (): {challenge: string; verifier: string} => {
  const verifier = randomBytes(32).toString("base64url");
  return {challenge: createHash("sha256").update(verifier).digest("base64url"), verifier};
};

const whoamiCall = {
  id: 1,
  jsonrpc: "2.0",
  method: "tools/call",
  params: {arguments: {}, name: "oauth_whoami"},
};

const callMcp = (app: express.Application, bearer?: string) => {
  const request = supertest(app).post("/mcp").set("accept", "application/json, text/event-stream");
  if (bearer) {
    request.set("Authorization", `Bearer ${bearer}`);
  }
  return request.send(whoamiCall);
};

const toolPayload = (text: string): Record<string, unknown> => {
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  const rpc = JSON.parse(dataLine ? dataLine.slice("data:".length) : text);
  return JSON.parse(rpc.result.content[0].text);
};

const registerClient = async (
  app: express.Application,
  redirectUris: string[] = [REDIRECT_URI]
): Promise<string> => {
  const res = await supertest(app)
    .post("/oauth/register")
    .send({client_name: "Claude", redirect_uris: redirectUris});
  expect(res.status).toBe(201);
  return res.body.client_id as string;
};

const startAuthorization = (
  app: express.Application,
  params: Record<string, string>
): supertest.Test => supertest(app).get("/oauth/authorize").query(params);

const requestIdFrom = (location: string): string =>
  new URL(location).searchParams.get("request") as string;

interface Flow {
  clientId: string;
  code: string;
  verifier: string;
}

/** Register, authorize, and approve; returns an authorization code ready to exchange. */
const approvedCode = async (
  app: express.Application,
  agent: TestAgent,
  registeredId?: string
): Promise<Flow> => {
  const clientId = registeredId ?? (await registerClient(app));
  const {challenge, verifier} = createPkce();
  const authorize = await startAuthorization(app, {
    client_id: clientId,
    code_challenge: challenge,
    code_challenge_method: "S256",
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    state: "state-123",
  });
  const approve = await agent.post(
    `/oauth/authorize/${requestIdFrom(authorize.headers.location)}/approve`
  );
  expect(approve.status).toBe(200);
  const redirect = new URL(approve.body.data.redirectUrl);
  return {clientId, code: redirect.searchParams.get("code") as string, verifier};
};

const exchangeCode = (app: express.Application, flow: Flow, overrides = {}) =>
  supertest(app)
    .post("/oauth/token")
    .type("form")
    .send({
      client_id: flow.clientId,
      code: flow.code,
      code_verifier: flow.verifier,
      grant_type: "authorization_code",
      redirect_uri: REDIRECT_URI,
      ...overrides,
    });

const refresh = (app: express.Application, clientId: string, refreshToken: string) =>
  supertest(app).post("/oauth/token").type("form").send({
    client_id: clientId,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });

describe("MCP OAuth authorization server", () => {
  let app: express.Application;
  let agent: TestAgent;
  let notAdminId: mongoose.Types.ObjectId;

  beforeEach(async () => {
    const [, notAdmin] = await setupDb();
    notAdminId = notAdmin._id as mongoose.Types.ObjectId;
    await Promise.all([
      McpOAuthAuthorization.deleteMany({}),
      McpOAuthClient.deleteMany({}),
      McpOAuthToken.deleteMany({}),
      McpServiceToken.collection.deleteMany({}),
    ]);
    clearMCPRegistry();
    app = buildApp();
    agent = await authAsUser(app, "notAdmin");
  });

  describe("discovery", () => {
    it("serves RFC 9728 protected-resource metadata at both well-known paths", async () => {
      const root = await supertest(app).get("/.well-known/oauth-protected-resource");
      const suffixed = await supertest(app).get("/.well-known/oauth-protected-resource/mcp");

      expect(suffixed.body).toEqual(root.body);
      expect(root.body).not.toHaveProperty("requestId");
      expect(root.body).toMatchObject({
        authorization_servers: [ISSUER],
        bearer_methods_supported: ["header"],
        resource: `${ISSUER}/mcp`,
      });
    });

    it("serves RFC 8414 authorization-server metadata", async () => {
      const res = await supertest(app).get("/.well-known/oauth-authorization-server");

      expect(res.body).toMatchObject({
        authorization_endpoint: `${ISSUER}/oauth/authorize`,
        code_challenge_methods_supported: ["S256"],
        grant_types_supported: ["authorization_code", "refresh_token", "client_credentials"],
        issuer: ISSUER,
        registration_endpoint: `${ISSUER}/oauth/register`,
        response_types_supported: ["code"],
        revocation_endpoint: `${ISSUER}/oauth/revoke`,
        token_endpoint: `${ISSUER}/oauth/token`,
        token_endpoint_auth_methods_supported: [
          "none",
          "client_secret_basic",
          "client_secret_post",
        ],
      });
    });
  });

  describe("dynamic client registration", () => {
    it("registers a desktop client with an app-scheme redirect", async () => {
      const {allowedRedirectHosts: _hosts, ...rest} = oauthOptions;
      const open = buildApp({mcpOAuth: rest});
      const res = await supertest(open)
        .post("/oauth/register")
        .send({
          client_name: "Cursor",
          redirect_uris: ["cursor://anysphere.cursor-mcp/oauth/callback"],
        });

      expect(res.status).toBe(201);
      expect(res.body.token_endpoint_auth_method).toBe("none");
      const stored = await McpOAuthClient.findOneOrNone({clientId: res.body.client_id});
      expect(stored?.dynamicallyRegistered).toBe(true);
    });

    it("keeps an explicit host allowlist strict for loopback and app schemes", async () => {
      const {allowedRedirectHosts: _hosts, ...rest} = oauthOptions;
      const strict = buildApp({mcpOAuth: {...rest, allowedRedirectHosts: ["claude.ai"]}});

      const loopback = await supertest(strict)
        .post("/oauth/register")
        .send({redirect_uris: ["http://localhost:33418/callback"]});
      const appScheme = await supertest(strict)
        .post("/oauth/register")
        .send({redirect_uris: ["cursor://anysphere.cursor-mcp/oauth/callback"]});

      expect(loopback.status).toBe(400);
      expect(appScheme.status).toBe(400);
    });

    it("prunes unused clients a day old when the total cap is reached", async () => {
      const {allowedRedirectHosts: _hosts, ...rest} = oauthOptions;
      const small = buildApp({mcpOAuth: {...rest, maxRegisteredClients: 2}});
      const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
      await McpOAuthClient.insertMany(
        ["a", "b"].map((id) => ({
          clientId: `old-${id}`,
          created: old,
          dynamicallyRegistered: true,
          redirectUris: [REDIRECT_URI],
        }))
      );

      const res = await supertest(small)
        .post("/oauth/register")
        .send({redirect_uris: [REDIRECT_URI]});

      expect(res.status).toBe(201);
      expect(await McpOAuthClient.countDocuments({dynamicallyRegistered: true})).toBe(1);
    });

    it("refuses redirects that run code or carry credentials", async () => {
      for (const uri of [
        "javascript:alert(1)",
        "data:text/html,x",
        "file:///etc/passwd",
        "https://user:pw@claude.ai/callback",
        "cursor://host/cb#frag",
      ]) {
        const res = await supertest(app)
          .post("/oauth/register")
          .send({redirect_uris: [uri]});

        expect(res.status).toBe(400);
        expect(res.body.error).toBe("invalid_redirect_uri");
      }
    });

    it("stops registering after 20 clients in an hour", async () => {
      await McpOAuthClient.insertMany(
        Array.from({length: 20}, (_, index) => ({
          clientId: `dyn-${index}`,
          created: new Date(),
          dynamicallyRegistered: true,
          redirectUris: [REDIRECT_URI],
        }))
      );

      const res = await supertest(app)
        .post("/oauth/register")
        .send({redirect_uris: [REDIRECT_URI]});

      expect(res.status).toBe(429);
      expect(res.body.error).toBe("temporarily_unavailable");
    });

    it("answers CORS preflight even when the app restricts its own corsOrigin", async () => {
      const restricted = new TerrenoApp({
        corsOrigin: ["https://app.example.com"],
        mcpOAuth: oauthOptions,
        mcpServiceTokens: true,
        skipListen: true,
        userModel: typedUserModel,
      })
        .register(noteRouter())
        .build();

      const res = await supertest(restricted)
        .options("/oauth/register")
        .set("Origin", "https://client.example")
        .set("Access-Control-Request-Method", "POST");

      expect(res.headers["access-control-allow-origin"]).toBe("*");
    });

    it("keeps a day-old client that still holds a token when pruning", async () => {
      const {allowedRedirectHosts: _hosts, ...rest} = oauthOptions;
      const small = buildApp({mcpOAuth: {...rest, maxRegisteredClients: 1}});
      await McpOAuthClient.insertMany([
        {
          clientId: "old-live",
          created: new Date(Date.now() - 2 * 24 * 3600 * 1000),
          dynamicallyRegistered: true,
          redirectUris: [REDIRECT_URI],
        },
      ]);
      await McpOAuthToken.collection.insertOne({
        accessTokenHash: "h",
        clientId: "old-live",
        familyId: "f",
        refreshExpiresAt: new Date(Date.now() + 3600_000),
      });

      const res = await supertest(small)
        .post("/oauth/register")
        .send({redirect_uris: [REDIRECT_URI]});

      expect(res.status).toBe(429);
      expect(await McpOAuthClient.countDocuments({clientId: "old-live"})).toBe(1);
    });

    it("answers CORS preflight on the registration and token endpoints", async () => {
      for (const path of ["/oauth/register", "/oauth/token"]) {
        const res = await supertest(app)
          .options(path)
          .set("Origin", "https://client.example")
          .set("Access-Control-Request-Method", "POST");

        expect(res.status).toBe(204);
        expect(res.headers["access-control-allow-origin"]).toBe("*");
      }
    });

    it("rejects a redirect URI outside allowedRedirectHosts", async () => {
      const res = await supertest(app)
        .post("/oauth/register")
        .send({redirect_uris: ["https://evil.example/callback"]});

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_redirect_uri");
    });

    it("rejects http redirects except on loopback hosts", async () => {
      const insecure = await supertest(app)
        .post("/oauth/register")
        .send({redirect_uris: ["http://claude.ai/callback"]});
      const loopback = await supertest(app)
        .post("/oauth/register")
        .send({redirect_uris: ["http://localhost:33418/callback"]});

      expect(insecure.body.error).toBe("invalid_redirect_uri");
      expect(loopback.status).toBe(201);
    });

    it("matches wildcard subdomains but not the bare domain", async () => {
      const sub = await supertest(app)
        .post("/oauth/register")
        .send({redirect_uris: ["https://connectors.chatgpt.com/callback"]});
      const bare = await supertest(app)
        .post("/oauth/register")
        .send({redirect_uris: ["https://chatgpt.com/callback"]});

      expect(sub.status).toBe(201);
      expect(bare.body.error).toBe("invalid_redirect_uri");
    });

    it("rejects unsupported token authentication methods", async () => {
      const res = await supertest(app)
        .post("/oauth/register")
        .send({
          redirect_uris: [REDIRECT_URI],
          token_endpoint_auth_method: "private_key_jwt",
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_client_metadata");
    });

    for (const method of ["client_secret_basic", "client_secret_post"]) {
      it(`registers a ${method} connector and requires its secret for code and refresh grants`, async () => {
        const res = await supertest(app)
          .post("/oauth/register")
          .send({
            redirect_uris: [REDIRECT_URI],
            token_endpoint_auth_method: method,
          });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({
          client_secret_expires_at: 0,
          grant_types: ["authorization_code", "refresh_token"],
          token_endpoint_auth_method: method,
        });
        const {client_id: id, client_secret: secret} = res.body;
        expect(secret).toStartWith("mcpcs_");
        const stored = await McpOAuthClient.findOne({clientId: id});
        expect(stored?.clientSecretHash).toBe(createHash("sha256").update(secret).digest("hex"));
        expect(stored?.userId).toBeUndefined();
        const flow = await approvedCode(app, agent, id);
        expect((await exchangeCode(app, flow)).status).toBe(401);
        const authenticated = (request: supertest.Test) =>
          method === "client_secret_basic"
            ? request.auth(id, secret)
            : request.send({client_secret: secret});
        const token = await authenticated(exchangeCode(app, flow));
        expect(token.status).toBe(200);
        const rotate = () => refresh(app, id, token.body.refresh_token);
        expect((await rotate()).status).toBe(401);
        expect((await authenticated(rotate())).status).toBe(200);
        const machine = await supertest(app)
          .post("/oauth/register")
          .send({
            grant_types: ["authorization_code", "client_credentials"],
            redirect_uris: [REDIRECT_URI],
            token_endpoint_auth_method: method,
          });
        expect(machine.body.error).toBe("invalid_client_metadata");
      });
    }

    it("registers a public client", async () => {
      const res = await supertest(app)
        .post("/oauth/register")
        .send({client_name: "Claude", redirect_uris: [REDIRECT_URI]});

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        client_name: "Claude",
        grant_types: ["authorization_code", "refresh_token"],
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
      });
      expect(res.body.client_id).toBeString();
      expect(res.body).not.toHaveProperty("client_secret");
    });
  });

  describe("authorization code flow", () => {
    describe("under mcpOAuth.grants: readOnly", () => {
      const authorizeWithScope = async (
        scope: string,
        grants: McpOAuthOptions["grants"] = "readOnly"
      ): Promise<supertest.Response> => {
        const readOnlyApp = buildApp({
          mcpOAuth: {...oauthOptions, grants},
        });
        const clientId = await registerClient(readOnlyApp);
        return startAuthorization(readOnlyApp, {
          client_id: clientId,
          code_challenge: createPkce().challenge,
          code_challenge_method: "S256",
          redirect_uri: REDIRECT_URI,
          resource: `${ISSUER}/mcp`,
          response_type: "code",
          scope,
          state: "state-ro",
        });
      };

      it("redirects scope=mcp:write with error=invalid_scope", async () => {
        const res = await authorizeWithScope("mcp:write");

        expect(res.status).toBe(302);
        const redirect = new URL(res.headers.location);
        expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT_URI);
        expect(redirect.searchParams.get("error")).toBe("invalid_scope");
        expect(redirect.searchParams.get("state")).toBe("state-ro");
      });

      it("redirects the legacy scope=mcp with error=invalid_scope", async () => {
        const res = await authorizeWithScope("mcp");

        expect(new URL(res.headers.location).searchParams.get("error")).toBe("invalid_scope");
      });

      it("accepts scope=mcp:write under readWrite", async () => {
        const res = await authorizeWithScope("mcp:write", "readWrite");

        const redirect = new URL(res.headers.location);
        expect(redirect.origin).toBe("https://app.example.com");
        expect(redirect.searchParams.get("error")).toBeNull();
      });

      it("accepts scope=mcp:read and goes on to the consent page", async () => {
        const res = await authorizeWithScope("mcp:read");

        expect(res.status).toBe(302);
        const redirect = new URL(res.headers.location);
        expect(redirect.origin).toBe("https://app.example.com");
        expect(redirect.searchParams.get("error")).toBeNull();
        expect(redirect.searchParams.get("request")).toBeTruthy();
      });
    });

    it("issues access and refresh tokens that call /mcp as the approving user", async () => {
      const clientId = await registerClient(app);
      const {challenge, verifier} = createPkce();
      const authorize = await startAuthorization(app, {
        client_id: clientId,
        code_challenge: challenge,
        code_challenge_method: "S256",
        redirect_uri: REDIRECT_URI,
        resource: `${ISSUER}/mcp`,
        response_type: "code",
        state: "state-123",
      });

      expect(authorize.status).toBe(302);
      const consent = new URL(authorize.headers.location);
      expect(`${consent.origin}${consent.pathname}`).toBe("https://app.example.com/oauth/consent");
      expect(consent.searchParams.get("theme")).toBe("dark");
      const requestId = consent.searchParams.get("request") as string;

      const pending = await agent.get(`/oauth/authorize/${requestId}`);
      expect(pending.body.data).toMatchObject({
        clientName: "Claude",
        redirectHost: "claude.ai",
        scope: "mcp",
      });

      const approve = await agent.post(`/oauth/authorize/${requestId}/approve`);
      const redirect = new URL(approve.body.data.redirectUrl);
      expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT_URI);
      expect(redirect.searchParams.get("state")).toBe("state-123");
      expect(redirect.searchParams.get("iss")).toBe(ISSUER);

      const token = await exchangeCode(app, {
        clientId,
        code: redirect.searchParams.get("code") as string,
        verifier,
      });

      expect(token.status).toBe(200);
      expect(token.headers["cache-control"]).toBe("no-store");
      expect(token.body).toMatchObject({expires_in: 3600, scope: "mcp", token_type: "Bearer"});
      expect(token.body.access_token).toStartWith("mcpat_");
      expect(token.body.refresh_token).toStartWith("mcprt_");

      const mcp = await callMcp(app, token.body.access_token);
      expect(toolPayload(mcp.text)).toEqual({credential: "oauth", userId: String(notAdminId)});
    });

    it("redirects with invalid_request for plain PKCE", async () => {
      const clientId = await registerClient(app);
      const {verifier} = createPkce();

      const res = await startAuthorization(app, {
        client_id: clientId,
        code_challenge: verifier,
        code_challenge_method: "plain",
        redirect_uri: REDIRECT_URI,
        response_type: "code",
        state: "s",
      });

      const redirect = new URL(res.headers.location);
      expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT_URI);
      expect(redirect.searchParams.get("error")).toBe("invalid_request");
      expect(redirect.searchParams.get("state")).toBe("s");
    });

    it("rejects authorization for a revoked client without redirecting", async () => {
      const clientId = await registerClient(app);
      await McpOAuthClient.revoke(clientId);
      const {challenge} = createPkce();

      const res = await startAuthorization(app, {
        client_id: clientId,
        code_challenge: challenge,
        code_challenge_method: "S256",
        redirect_uri: REDIRECT_URI,
        response_type: "code",
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_request");
      expect(res.headers.location).toBeUndefined();
    });

    it("answers in place, without redirecting, for an unregistered redirect_uri", async () => {
      const clientId = await registerClient(app);
      const {challenge} = createPkce();

      const res = await startAuthorization(app, {
        client_id: clientId,
        code_challenge: challenge,
        code_challenge_method: "S256",
        redirect_uri: "https://claude.ai/other",
        response_type: "code",
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_request");
    });

    it("sends the authorization code to the requested loopback port", async () => {
      await McpOAuthClient.create({
        clientId: "claude-code",
        clientName: "Claude Code",
        grantTypes: ["authorization_code", "refresh_token"],
        redirectUris: ["http://127.0.0.1:33418/callback"],
        responseTypes: ["code"],
      });
      const {challenge} = createPkce();

      const authorize = await startAuthorization(app, {
        client_id: "claude-code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        redirect_uri: "http://127.0.0.1:54321/callback",
        response_type: "code",
        state: "loopback-state",
      });

      expect(authorize.status).toBe(302);
      const approve = await agent.post(
        `/oauth/authorize/${requestIdFrom(authorize.headers.location)}/approve`
      );
      expect(approve.status).toBe(200);
      const redirect = new URL(approve.body.data.redirectUrl);
      expect(redirect.origin).toBe("http://127.0.0.1:54321");
      expect(redirect.pathname).toBe("/callback");
      expect(redirect.searchParams.get("code")).toBeString();
      expect(redirect.searchParams.get("state")).toBe("loopback-state");
    });

    it("accepts any port for localhost and [::1] loopback redirects", async () => {
      await McpOAuthClient.create({
        clientId: "claude-code-localhost",
        grantTypes: ["authorization_code"],
        redirectUris: ["http://localhost:33418/callback", "http://[::1]:33418/callback"],
        responseTypes: ["code"],
      });
      const {challenge} = createPkce();

      const localhost = await startAuthorization(app, {
        client_id: "claude-code-localhost",
        code_challenge: challenge,
        code_challenge_method: "S256",
        redirect_uri: "http://localhost:9/callback",
        response_type: "code",
      });
      const ipv6 = await startAuthorization(app, {
        client_id: "claude-code-localhost",
        code_challenge: challenge,
        code_challenge_method: "S256",
        redirect_uri: "http://[::1]:9/callback",
        response_type: "code",
      });

      expect(localhost.status).toBe(302);
      expect(ipv6.status).toBe(302);
    });

    it("keeps loopback matching exact for path, query, host, and non-loopback ports", async () => {
      await McpOAuthClient.create({
        clientId: "claude-code-strict",
        grantTypes: ["authorization_code"],
        redirectUris: [
          "http://localhost:33418/callback",
          "https://claude.ai/api/mcp/auth_callback",
        ],
        responseTypes: ["code"],
      });
      const {challenge} = createPkce();
      const attempt = (redirectUri: string) =>
        startAuthorization(app, {
          client_id: "claude-code-strict",
          code_challenge: challenge,
          code_challenge_method: "S256",
          redirect_uri: redirectUri,
          response_type: "code",
        });

      const otherPath = await attempt("http://localhost:9/other");
      const otherQuery = await attempt("http://localhost:9/callback?extra=1");
      const otherHost = await attempt("http://127.0.0.1:9/callback");
      const otherPublicPort = await attempt("https://claude.ai:8443/api/mcp/auth_callback");

      expect(otherPath.status).toBe(400);
      expect(otherQuery.status).toBe(400);
      expect(otherHost.status).toBe(400);
      expect(otherPublicPort.status).toBe(400);
      expect(otherPath.body.error).toBe("invalid_request");
    });

    it("rejects a wrong code_verifier and burns the code", async () => {
      const flow = await approvedCode(app, agent);

      const wrong = await exchangeCode(app, flow, {code_verifier: createPkce().verifier});
      const retry = await exchangeCode(app, flow);

      expect(wrong.status).toBe(400);
      expect(wrong.body.error).toBe("invalid_grant");
      expect(retry.body.error).toBe("invalid_grant");
    });

    it("rejects a reused code and revokes the tokens it issued", async () => {
      const flow = await approvedCode(app, agent);
      const first = await exchangeCode(app, flow);

      const reuse = await exchangeCode(app, flow);
      const mcp = await callMcp(app, first.body.access_token);

      expect(reuse.status).toBe(400);
      expect(reuse.body.error).toBe("invalid_grant");
      expect(mcp.status).toBe(401);
    });

    it("revokes every token when a code is exchanged twice at once", async () => {
      const flow = await approvedCode(app, agent);

      const results = await Promise.all([exchangeCode(app, flow), exchangeCode(app, flow)]);

      // Depending on interleaving the winner may also lose its pair; it never keeps one.
      expect(results.filter((res) => res.status === 200).length).toBeLessThanOrEqual(1);
      expect(results.some((res) => res.body.error === "invalid_grant")).toBe(true);
      expect(await McpOAuthToken.countDocuments({revokedAt: {$exists: false}})).toBe(0);
    });

    it("revokes the tokens when a code is replayed after issue but before the exchange returns", async () => {
      const flow = await approvedCode(app, agent);
      const realIssue = McpOAuthToken.issue.bind(McpOAuthToken);
      let replay: supertest.Response | undefined;
      const issueSpy = spyOn(McpOAuthToken, "issue").mockImplementation(async (options) => {
        const issued = await realIssue(options);
        replay = await exchangeCode(app, flow);
        return issued;
      });
      let first: supertest.Response;
      try {
        first = await exchangeCode(app, flow);
      } finally {
        issueSpy.mockRestore();
      }

      expect(replay?.body.error).toBe("invalid_grant");
      expect((await callMcp(app, first.body.access_token)).status).toBe(401);
      expect((await refresh(app, flow.clientId, first.body.refresh_token)).body.error).toBe(
        "invalid_grant"
      );
    });

    it("refuses to issue tokens when the code is replayed before they are issued", async () => {
      const flow = await approvedCode(app, agent);
      const realIssue = McpOAuthToken.issue.bind(McpOAuthToken);
      let replay: supertest.Response | undefined;
      const issueSpy = spyOn(McpOAuthToken, "issue").mockImplementation(async (options) => {
        replay = await exchangeCode(app, flow);
        return realIssue(options);
      });
      let first: supertest.Response;
      try {
        first = await exchangeCode(app, flow);
      } finally {
        issueSpy.mockRestore();
      }

      expect(replay?.body.error).toBe("invalid_grant");
      expect(first.status).toBe(400);
      expect(first.body.error).toBe("invalid_grant");
      expect(await McpOAuthToken.countDocuments({revokedAt: {$exists: false}})).toBe(0);
    });

    it("rejects approving an expired pending request", async () => {
      const clientId = await registerClient(app);
      const authorize = await startAuthorization(app, {
        client_id: clientId,
        code_challenge: createPkce().challenge,
        code_challenge_method: "S256",
        response_type: "code",
      });
      const requestId = requestIdFrom(authorize.headers.location);
      await McpOAuthAuthorization.updateOne(
        {requestId},
        {$set: {expiresAt: DateTime.now().minus({minutes: 1}).toJSDate()}}
      );

      const res = await agent.post(`/oauth/authorize/${requestId}/approve`);

      expect(res.status).toBe(400);
      expect(res.body.title).toBe("Authorization request expired");
    });

    it("rejects an expired authorization code", async () => {
      const flow = await approvedCode(app, agent);
      await McpOAuthAuthorization.updateMany(
        {},
        {$set: {codeExpiresAt: DateTime.now().minus({seconds: 1}).toJSDate()}}
      );

      const res = await exchangeCode(app, flow);

      expect(res.body.error).toBe("invalid_grant");
    });

    it("redirects with access_denied when the user denies", async () => {
      const clientId = await registerClient(app);
      const authorize = await startAuthorization(app, {
        client_id: clientId,
        code_challenge: createPkce().challenge,
        code_challenge_method: "S256",
        response_type: "code",
        state: "deny-state",
      });
      const requestId = requestIdFrom(authorize.headers.location);

      const deny = await agent.post(`/oauth/authorize/${requestId}/deny`);
      const approveAfter = await agent.post(`/oauth/authorize/${requestId}/approve`);

      const redirect = new URL(deny.body.data.redirectUrl);
      expect(redirect.searchParams.get("error")).toBe("access_denied");
      expect(redirect.searchParams.get("state")).toBe("deny-state");
      expect(approveAfter.status).toBe(409);
    });

    it("refuses delegated MCP credentials on the consent endpoints", async () => {
      const flow = await approvedCode(app, agent);
      const {access_token: accessToken} = (await exchangeCode(app, flow)).body;
      const clientId = await registerClient(app);
      const authorize = await startAuthorization(app, {
        client_id: clientId,
        code_challenge: createPkce().challenge,
        code_challenge_method: "S256",
        response_type: "code",
      });

      const res = await supertest(app)
        .post(`/oauth/authorize/${requestIdFrom(authorize.headers.location)}/approve`)
        .set("Authorization", `Bearer ${accessToken}`);

      expect(res.status).toBe(401);
    });

    it("discards an authorization-code exchange when the client is revoked during issuance", async () => {
      const flow = await approvedCode(app, agent);
      const realIssue = McpOAuthToken.issue.bind(McpOAuthToken);
      const issueSpy = spyOn(McpOAuthToken, "issue").mockImplementation(async (options) => {
        await McpOAuthClient.revoke(options.clientId);
        return realIssue(options);
      });
      let token: supertest.Response;
      try {
        token = await exchangeCode(app, flow);
      } finally {
        issueSpy.mockRestore();
      }

      expect(token.status).toBe(401);
      expect(token.body.error).toBe("invalid_client");
      expect(
        await McpOAuthToken.countDocuments({clientId: flow.clientId, revokedAt: {$exists: false}})
      ).toBe(0);
    });
  });

  describe("refresh tokens", () => {
    it("rotates the refresh token on every exchange", async () => {
      const flow = await approvedCode(app, agent);
      const first = (await exchangeCode(app, flow)).body;

      const second = await refresh(app, flow.clientId, first.refresh_token);

      expect(second.status).toBe(200);
      expect(second.body.refresh_token).not.toBe(first.refresh_token);
      expect((await callMcp(app, second.body.access_token)).status).toBe(200);
      expect((await callMcp(app, first.access_token)).status).toBe(401);
    });

    it("revokes the whole chain when a rotated refresh token is reused", async () => {
      const flow = await approvedCode(app, agent);
      const first = (await exchangeCode(app, flow)).body;
      const second = (await refresh(app, flow.clientId, first.refresh_token)).body;

      const reuse = await refresh(app, flow.clientId, first.refresh_token);
      const third = await refresh(app, flow.clientId, second.refresh_token);

      expect(reuse.body.error).toBe("invalid_grant");
      expect(third.body.error).toBe("invalid_grant");
      expect((await callMcp(app, second.access_token)).status).toBe(401);
    });

    it("revokes the whole chain when a refresh token is exchanged twice at once", async () => {
      const flow = await approvedCode(app, agent);
      const first = (await exchangeCode(app, flow)).body;

      const results = await Promise.all([
        refresh(app, flow.clientId, first.refresh_token),
        refresh(app, flow.clientId, first.refresh_token),
      ]);

      // Depending on interleaving the winner may also lose its pair; it never keeps one.
      expect(results.filter((res) => res.status === 200).length).toBeLessThanOrEqual(1);
      expect(results.some((res) => res.body.error === "invalid_grant")).toBe(true);
      expect(await McpOAuthToken.countDocuments({revokedAt: {$exists: false}})).toBe(0);
    });

    it("revokes the chain when two exchanges of one refresh token read it at the same time", async () => {
      const flow = await approvedCode(app, agent);
      const first = (await exchangeCode(app, flow)).body;
      // Hold each lookup until both requests have read the token, so both start from the same state.
      const realLookup = McpOAuthToken.findOneOrNone.bind(McpOAuthToken);
      let lookups = 0;
      let releaseLookups = (): void => {};
      const bothLookedUp = new Promise<void>((resolve) => {
        releaseLookups = resolve;
      });
      const lookupSpy = spyOn(McpOAuthToken, "findOneOrNone").mockImplementation((async (
        ...args: Parameters<typeof realLookup>
      ) => {
        const found = await realLookup(...args);
        lookups += 1;
        if (lookups === 2) {
          releaseLookups();
        }
        await bothLookedUp;
        return found;
      }) as typeof McpOAuthToken.findOneOrNone);
      let responses: supertest.Response[];
      try {
        responses = await Promise.all([
          refresh(app, flow.clientId, first.refresh_token),
          refresh(app, flow.clientId, first.refresh_token),
        ]);
      } finally {
        lookupSpy.mockRestore();
      }

      expect(responses.some((res) => res.body.error === "invalid_grant")).toBe(true);
      for (const res of responses.filter((candidate) => candidate.status === 200)) {
        expect((await callMcp(app, res.body.access_token)).status).toBe(401);
        expect((await refresh(app, flow.clientId, res.body.refresh_token)).body.error).toBe(
          "invalid_grant"
        );
      }
    });

    it("keeps the chain revoked when the winning exchange issues after the loser revoked it", async () => {
      const flow = await approvedCode(app, agent);
      const first = (await exchangeCode(app, flow)).body;
      // The exchange that wins the rotation waits in issue until the losing exchange has answered.
      const realIssue = McpOAuthToken.issue.bind(McpOAuthToken);
      let markLoserDone = (): void => {};
      const loserDone = new Promise<void>((resolve) => {
        markLoserDone = resolve;
      });
      const issueSpy = spyOn(McpOAuthToken, "issue").mockImplementation(async (options) => {
        await loserDone;
        return realIssue(options);
      });
      let responses: supertest.Response[];
      try {
        responses = await Promise.all(
          [0, 1].map(async () => {
            const res = await refresh(app, flow.clientId, first.refresh_token);
            markLoserDone();
            return res;
          })
        );
      } finally {
        issueSpy.mockRestore();
      }

      expect(responses.map((res) => res.body.error)).toEqual(["invalid_grant", "invalid_grant"]);
      expect(await McpOAuthToken.countDocuments({revokedAt: {$exists: false}})).toBe(0);
    });

    it("discards a refresh when the client is revoked during issuance", async () => {
      const flow = await approvedCode(app, agent);
      const first = await exchangeCode(app, flow);
      expect(first.status).toBe(200);
      const realIssue = McpOAuthToken.issue.bind(McpOAuthToken);
      const issueSpy = spyOn(McpOAuthToken, "issue").mockImplementation(async (options) => {
        await McpOAuthClient.revoke(options.clientId);
        return realIssue(options);
      });
      let refreshed: supertest.Response;
      try {
        refreshed = await refresh(app, flow.clientId, first.body.refresh_token as string);
      } finally {
        issueSpy.mockRestore();
      }

      expect(refreshed.status).toBe(401);
      expect(refreshed.body.error).toBe("invalid_client");
      expect((await callMcp(app, first.body.access_token as string)).status).toBe(401);
      expect(
        await McpOAuthToken.countDocuments({clientId: flow.clientId, revokedAt: {$exists: false}})
      ).toBe(0);
    });
  });

  describe("revocation", () => {
    it("revokes an access token and always answers 200", async () => {
      const flow = await approvedCode(app, agent);
      const {access_token: accessToken} = (await exchangeCode(app, flow)).body;

      const res = await supertest(app)
        .post("/oauth/revoke")
        .type("form")
        .send({client_id: flow.clientId, token: accessToken});
      const unknown = await supertest(app)
        .post("/oauth/revoke")
        .type("form")
        .send({token: "mcpat_unknown"});

      expect(res.status).toBe(200);
      expect(unknown.status).toBe(200);
      expect((await callMcp(app, accessToken)).status).toBe(401);
    });

    it("revokes the chain when a refresh token is revoked", async () => {
      const flow = await approvedCode(app, agent);
      const tokens = (await exchangeCode(app, flow)).body;

      await supertest(app).post("/oauth/revoke").send({token: tokens.refresh_token});

      expect((await callMcp(app, tokens.access_token)).status).toBe(401);
      expect((await refresh(app, flow.clientId, tokens.refresh_token)).body.error).toBe(
        "invalid_grant"
      );
    });
  });

  describe("/mcp resource server", () => {
    it("challenges a credential-less request with the resource metadata URL", async () => {
      const res = await callMcp(app);

      expect(res.status).toBe(401);
      expect(res.headers["www-authenticate"]).toBe(
        `Bearer resource_metadata="${RESOURCE_METADATA_URL}"`
      );
    });

    it("marks a presented but rejected token as invalid_token", async () => {
      const res = await callMcp(app, "mcpat_not-a-real-token");

      expect(res.status).toBe(401);
      expect(res.headers["www-authenticate"]).toContain('error="invalid_token"');
    });

    it("rejects an expired access token", async () => {
      const flow = await approvedCode(app, agent);
      const {access_token: accessToken} = (await exchangeCode(app, flow)).body;
      await McpOAuthToken.updateMany(
        {},
        {$set: {accessExpiresAt: DateTime.now().minus({seconds: 1}).toJSDate()}}
      );

      expect((await callMcp(app, accessToken)).status).toBe(401);
    });

    it("rejects a disabled user's access token", async () => {
      const flow = await approvedCode(app, agent);
      const {access_token: accessToken} = (await exchangeCode(app, flow)).body;
      await UserModel.updateOne({_id: notAdminId}, {$set: {disabled: true}});

      expect((await callMcp(app, accessToken)).status).toBe(401);
    });

    it("keeps accepting JWT and mcp_ service tokens", async () => {
      const created = await agent.post("/mcp/service-tokens/create").send({name: "Agent"});

      const jwtCall = await agent
        .post("/mcp")
        .set("accept", "application/json, text/event-stream")
        .send(whoamiCall);
      const tokenCall = await callMcp(app, created.body.data.token);

      expect(toolPayload(jwtCall.text).credential).toBe("jwt");
      expect(toolPayload(tokenCall.text).credential).toBe("mcp-service-token");
    });
  });

  describe("credential events", () => {
    const resetPassword = async (): Promise<void> => {
      const issued = await AuthToken.issueFor({_id: String(notAdminId)}, "passwordReset");
      const res = await supertest(app)
        .post("/auth/resetPassword")
        .send({password: "reset-password-123", token: issued.token});
      expect(res.status).toBe(200);
    };

    it("ends service tokens, access tokens, and refresh tokens issued before a password reset", async () => {
      const serviceToken = (await agent.post("/mcp/service-tokens/create").send({name: "Agent"}))
        .body.data.token as string;
      const flow = await approvedCode(app, agent);
      const oauth = (await exchangeCode(app, flow)).body;
      expect((await callMcp(app, serviceToken)).status).toBe(200);
      expect((await callMcp(app, oauth.access_token)).status).toBe(200);

      await resetPassword();

      const serviceCall = await callMcp(app, serviceToken);
      expect(serviceCall.status).toBe(401);
      expect(serviceCall.headers["www-authenticate"]).toContain('error="invalid_token"');
      expect((await callMcp(app, oauth.access_token)).status).toBe(401);
      const refreshed = await refresh(app, flow.clientId, oauth.refresh_token);
      expect(refreshed.status).toBe(400);
      expect(refreshed.body.error).toBe("invalid_grant");
    });

    it("lists service tokens from before a password reset as revoked", async () => {
      await agent.post("/mcp/service-tokens/create").send({name: "Before reset"});

      await resetPassword();

      const list = await agent.get("/mcp/service-tokens");
      expect(list.body.data).toHaveLength(1);
      expect(list.body.data[0].revokedAt).not.toBeNull();
    });

    it("refuses to exchange a code approved before a password reset", async () => {
      const flow = await approvedCode(app, agent);

      await resetPassword();

      const exchanged = await exchangeCode(app, flow);
      expect(exchanged.status).toBe(400);
      expect(exchanged.body.error).toBe("invalid_grant");
    });

    it("ends MCP credentials on any tokenEpoch bump, such as a Better Auth session revocation", async () => {
      const serviceToken = (await agent.post("/mcp/service-tokens/create").send({name: "Agent"}))
        .body.data.token as string;
      const flow = await approvedCode(app, agent);
      const oauth = (await exchangeCode(app, flow)).body;

      await UserModel.updateOne({_id: notAdminId}, {$inc: {tokenEpoch: 1}});

      expect((await callMcp(app, serviceToken)).status).toBe(401);
      expect((await callMcp(app, oauth.access_token)).status).toBe(401);
      expect((await refresh(app, flow.clientId, oauth.refresh_token)).body.error).toBe(
        "invalid_grant"
      );
    });

    it("accepts MCP credentials issued after a password reset", async () => {
      await resetPassword();

      const serviceToken = (await agent.post("/mcp/service-tokens/create").send({name: "After"}))
        .body.data.token as string;
      const flow = await approvedCode(app, agent);
      const oauth = (await exchangeCode(app, flow)).body;
      const refreshed = await refresh(app, flow.clientId, oauth.refresh_token);

      expect((await callMcp(app, serviceToken)).status).toBe(200);
      expect(refreshed.status).toBe(200);
      expect((await callMcp(app, refreshed.body.access_token)).status).toBe(200);
    });
  });

  it("approves consent when middleware already set req.user", async () => {
    const user = await UserModel.findById(notAdminId);
    const consentApp = new TerrenoApp({
      mcpOAuth: oauthOptions,
      skipListen: true,
      userModel: typedUserModel,
    })
      .addMiddleware((req, _res, next) => {
        if (req.path.startsWith("/oauth/authorize/")) {
          req.user = (user ?? undefined) as unknown as typeof req.user;
        }
        next();
      })
      .register(noteRouter())
      .build();
    const clientId = await registerClient(consentApp);
    const {challenge, verifier} = createPkce();
    const authorize = await startAuthorization(consentApp, {
      client_id: clientId,
      code_challenge: challenge,
      code_challenge_method: "S256",
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      state: "consent-user",
    });
    const requestId = requestIdFrom(authorize.headers.location);
    const unsigned = await supertest(app).post(`/oauth/authorize/${requestId}/approve`);
    const pending = await supertest(consentApp).get(`/oauth/authorize/${requestId}`);
    const approve = await supertest(consentApp).post(`/oauth/authorize/${requestId}/approve`);

    expect(unsigned.status).toBe(401);
    expect(pending.status).toBe(200);
    expect(pending.body.data.clientName).toBe("Claude");
    expect(approve.status).toBe(200);
    const redirect = new URL(approve.body.data.redirectUrl);
    const token = await exchangeCode(consentApp, {
      clientId,
      code: redirect.searchParams.get("code") as string,
      verifier,
    });
    expect(token.status).toBe(200);
    expect(toolPayload((await callMcp(consentApp, token.body.access_token)).text)).toEqual({
      credential: "oauth",
      userId: String(notAdminId),
    });
  });

  it("documents the consent endpoints in OpenAPI", async () => {
    const res = await agent.get("/openapi.json");

    expect(res.body.paths["/oauth/authorize/{request}/approve"].post.operationId).toBe(
      "approveMcpOAuthRequest"
    );
  });
  describe("consent scope narrowing and grant metadata", () => {
    const rwOptions: McpOAuthOptions = {...oauthOptions, grants: "readWrite"};

    interface Pending {
      clientId: string;
      requestId: string;
      rwApp: express.Application;
      rwAgent: TestAgent;
      verifier: string;
    }

    const startPending = async (
      scope: string | undefined,
      mcpOAuth: McpOAuthOptions = rwOptions
    ): Promise<Pending> => {
      const rwApp = buildApp({mcpOAuth});
      const rwAgent = await authAsUser(rwApp, "notAdmin");
      const clientId = await registerClient(rwApp);
      const {challenge, verifier} = createPkce();
      const params: Record<string, string> = {
        client_id: clientId,
        code_challenge: challenge,
        code_challenge_method: "S256",
        redirect_uri: REDIRECT_URI,
        response_type: "code",
        state: "state-t3",
      };
      if (scope !== undefined) {
        params.scope = scope;
      }
      const authorize = await startAuthorization(rwApp, params);
      expect(authorize.status).toBe(302);
      return {
        clientId,
        requestId: requestIdFrom(authorize.headers.location),
        rwAgent,
        rwApp,
        verifier,
      };
    };

    const approveAndExchange = async (
      pending: Pending,
      body?: Record<string, unknown>
    ): Promise<supertest.Response> => {
      const approve =
        body === undefined
          ? await pending.rwAgent.post(`/oauth/authorize/${pending.requestId}/approve`)
          : await pending.rwAgent.post(`/oauth/authorize/${pending.requestId}/approve`).send(body);
      expect(approve.status).toBe(200);
      const code = new URL(approve.body.data.redirectUrl).searchParams.get("code") as string;
      return exchangeCode(pending.rwApp, {
        clientId: pending.clientId,
        code,
        verifier: pending.verifier,
      });
    };

    it("GET lists each requested grant with its preset label, in requested order", async () => {
      const pending = await startPending("mcp:read mcp:write");

      const res = await pending.rwAgent.get(`/oauth/authorize/${pending.requestId}`);

      expect(res.status).toBe(200);
      expect(res.body.data.grants).toEqual([
        {
          access: "read",
          description: "See your records. It cannot change anything.",
          label: "Read your data",
          scope: "mcp:read",
        },
        {
          access: "write",
          description: "Create, update, and delete records for you.",
          label: "Change your data",
          scope: "mcp:write",
        },
      ]);
    });

    it("GET keeps the requested order when the client asks for write first", async () => {
      const pending = await startPending("mcp:write mcp:read");

      const res = await pending.rwAgent.get(`/oauth/authorize/${pending.requestId}`);

      expect(res.body.data.grants.map((grant: {scope: string}) => grant.scope)).toEqual([
        "mcp:write",
        "mcp:read",
      ]);
    });

    it("GET lists only the requested subset of the grants", async () => {
      const pending = await startPending("mcp:read");

      const res = await pending.rwAgent.get(`/oauth/authorize/${pending.requestId}`);

      expect(res.body.data.grants).toHaveLength(1);
      expect(res.body.data.grants[0]).toMatchObject({label: "Read your data", scope: "mcp:read"});
    });

    it("GET synthesizes a write grant per scope when grants is unset", async () => {
      const pending = await startPending("mcp", oauthOptions);

      const res = await pending.rwAgent.get(`/oauth/authorize/${pending.requestId}`);

      expect(res.body.data.grants).toEqual([
        {access: "write", description: null, label: "mcp", scope: "mcp"},
      ]);
    });

    it("approve {scope: mcp:read} issues a token and a refresh with scope mcp:read", async () => {
      const pending = await startPending("mcp:read mcp:write");

      const token = await approveAndExchange(pending, {scope: "mcp:read"});

      expect(token.status).toBe(200);
      expect(token.body.scope).toBe("mcp:read");
      const refreshed = await refresh(pending.rwApp, pending.clientId, token.body.refresh_token);
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.scope).toBe("mcp:read");
      const second = await refresh(pending.rwApp, pending.clientId, refreshed.body.refresh_token);
      expect(second.body.scope).toBe("mcp:read");
    });

    it("refreshing a narrowed token ignores a wider scope parameter", async () => {
      const pending = await startPending("mcp:read mcp:write");
      const token = await approveAndExchange(pending, {scope: "mcp:read"});

      const refreshed = await supertest(pending.rwApp).post("/oauth/token").type("form").send({
        client_id: pending.clientId,
        grant_type: "refresh_token",
        refresh_token: token.body.refresh_token,
        scope: "mcp:read mcp:write",
      });

      expect(refreshed.status).toBe(200);
      expect(refreshed.body.scope).toBe("mcp:read");
      const stored = await McpOAuthToken.find({clientId: pending.clientId});
      expect(stored.map((row) => row.scope)).toEqual(["mcp:read", "mcp:read"]);
    });

    it("approve with no body grants the full requested scope", async () => {
      const pending = await startPending("mcp:read mcp:write");

      const token = await approveAndExchange(pending);

      expect(token.status).toBe(200);
      expect(token.body.scope).toBe("mcp:read mcp:write");
    });

    it("approve with an empty JSON object grants the full requested scope", async () => {
      const pending = await startPending("mcp:read mcp:write");

      const token = await approveAndExchange(pending, {});

      expect(token.body.scope).toBe("mcp:read mcp:write");
    });

    it("approve {scope: ''} is a 400 and leaves the request pending", async () => {
      const pending = await startPending("mcp:read mcp:write");

      const empty = await pending.rwAgent
        .post(`/oauth/authorize/${pending.requestId}/approve`)
        .send({scope: ""});
      const whitespace = await pending.rwAgent
        .post(`/oauth/authorize/${pending.requestId}/approve`)
        .send({scope: "   "});

      expect(empty.status).toBe(400);
      expect(empty.body.title).toBe("Choose at least one permission");
      expect(whitespace.status).toBe(400);
      expect(whitespace.body.title).toBe("Choose at least one permission");
      const token = await approveAndExchange(pending, {scope: "mcp:read"});
      expect(token.body.scope).toBe("mcp:read");
    });

    it("approve {scope: 'mcp:write admin'} is a 400 Scope was not requested", async () => {
      const pending = await startPending("mcp:read mcp:write");

      const res = await pending.rwAgent
        .post(`/oauth/authorize/${pending.requestId}/approve`)
        .send({scope: "mcp:write admin"});

      expect(res.status).toBe(400);
      expect(res.body.title).toBe("Scope was not requested");
    });

    it("never widens: approving mcp:write on a read-only request is a 400", async () => {
      const pending = await startPending("mcp:read");

      const res = await pending.rwAgent
        .post(`/oauth/authorize/${pending.requestId}/approve`)
        .send({scope: "mcp:write"});

      expect(res.status).toBe(400);
      expect(await McpOAuthToken.countDocuments({})).toBe(0);
    });

    it("a scope outside the request issues no code and the request stays pending", async () => {
      const pending = await startPending("mcp:read");

      const res = await pending.rwAgent
        .post(`/oauth/authorize/${pending.requestId}/approve`)
        .send({scope: "mcp:write"});

      expect(res.status).toBe(400);
      const stored = await McpOAuthAuthorization.findOne({requestId: pending.requestId});
      expect(stored?.status).toBe("pending");
      expect(stored?.codeHash).toBeUndefined();
      expect(stored?.scope).toBe("mcp:read");
    });

    it("a rejected narrowing leaves the request pending for a valid approve", async () => {
      const pending = await startPending("mcp:read");

      await pending.rwAgent
        .post(`/oauth/authorize/${pending.requestId}/approve`)
        .send({scope: "mcp:write"});
      const token = await approveAndExchange(pending, {scope: "mcp:read"});

      expect(token.body.scope).toBe("mcp:read");
    });

    it("approve without a session is 401", async () => {
      const pending = await startPending("mcp:read mcp:write");

      const res = await supertest(pending.rwApp)
        .post(`/oauth/authorize/${pending.requestId}/approve`)
        .send({scope: "mcp:read"});

      expect(res.status).toBe(401);
    });

    it("approve twice with a narrowed scope is 409 on the second call", async () => {
      const pending = await startPending("mcp:read mcp:write");

      await approveAndExchange(pending, {scope: "mcp:read"});
      const again = await pending.rwAgent
        .post(`/oauth/authorize/${pending.requestId}/approve`)
        .send({scope: "mcp:read"});

      expect(again.status).toBe(409);
    });

    it("client_credentials under readWrite with no stored scope gets mcp:read mcp:write", async () => {
      const rwApp = buildApp({mcpOAuth: rwOptions});
      const created = await McpOAuthClient.issueConfidential({
        clientName: "Sandbox agent",
        tokenEndpointAuthMethod: "client_secret_post",
        userId: notAdminId,
      });

      const token = await supertest(rwApp).post("/oauth/token").type("form").send({
        client_id: created.client.clientId,
        client_secret: created.clientSecret,
        grant_type: "client_credentials",
      });

      expect(token.status).toBe(200);
      expect(token.body.scope).toBe("mcp:read mcp:write");
    });

    it("client_credentials under readWrite with stored scope mcp is invalid_scope", async () => {
      const rwApp = buildApp({mcpOAuth: rwOptions});
      const created = await McpOAuthClient.issueConfidential({
        clientName: "Legacy agent",
        scope: "mcp",
        tokenEndpointAuthMethod: "client_secret_post",
        userId: notAdminId,
      });

      const token = await supertest(rwApp).post("/oauth/token").type("form").send({
        client_id: created.client.clientId,
        client_secret: created.clientSecret,
        grant_type: "client_credentials",
      });

      expect(token.status).toBe(400);
      expect(token.body.error).toBe("invalid_scope");
      expect(await McpOAuthToken.countDocuments({})).toBe(0);
    });

    it("client_credentials under readWrite with stored scope mcp:read gets mcp:read", async () => {
      const rwApp = buildApp({mcpOAuth: rwOptions});
      const created = await McpOAuthClient.issueConfidential({
        clientName: "Reader",
        scope: "mcp:read",
        tokenEndpointAuthMethod: "client_secret_post",
        userId: notAdminId,
      });

      const token = await supertest(rwApp).post("/oauth/token").type("form").send({
        client_id: created.client.clientId,
        client_secret: created.clientSecret,
        grant_type: "client_credentials",
      });

      expect(token.status).toBe(200);
      expect(token.body.scope).toBe("mcp:read");
    });
  });

  describe("client credentials", () => {
    const basicAuthorization = (clientId: string, clientSecret: string): string => {
      const encoded = Buffer.from(
        `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`
      ).toString("base64");
      return `Basic ${encoded}`;
    };

    it("issues an access token for client_credentials and no refresh token", async () => {
      const created = await McpOAuthClient.issueConfidential({
        clientName: "Sandbox agent",
        tokenEndpointAuthMethod: "client_secret_basic",
        userId: notAdminId,
      });

      const token = await supertest(app)
        .post("/oauth/token")
        .set("Authorization", basicAuthorization(created.client.clientId, created.clientSecret))
        .type("form")
        .send({grant_type: "client_credentials"});

      expect(token.status).toBe(200);
      expect(token.body.access_token.startsWith("mcpat_")).toBe(true);
      expect(token.body.refresh_token).toBeUndefined();
      expect(token.body.token_type).toBe("Bearer");
      expect(token.headers["cache-control"]).toBe("no-store");
      expect(created.client.clientSecretHash).not.toBe(created.clientSecret);
      const call = await callMcp(app, token.body.access_token as string);
      expect(call.status).toBe(200);
      expect(toolPayload(call.text)).toMatchObject({
        credential: "oauth",
        userId: String(notAdminId),
      });
    });

    it("accepts client_secret_post and rejects the other method, a bad secret, and a public client", async () => {
      const created = await McpOAuthClient.issueConfidential({
        clientName: "Reader",
        tokenEndpointAuthMethod: "client_secret_post",
        userId: notAdminId,
      });
      const posted = await supertest(app).post("/oauth/token").type("form").send({
        client_id: created.client.clientId,
        client_secret: created.clientSecret,
        grant_type: "client_credentials",
      });
      const asBasic = await supertest(app)
        .post("/oauth/token")
        .set("Authorization", basicAuthorization(created.client.clientId, created.clientSecret))
        .type("form")
        .send({grant_type: "client_credentials"});
      const badSecret = await supertest(app).post("/oauth/token").type("form").send({
        client_id: created.client.clientId,
        client_secret: "not-the-secret",
        grant_type: "client_credentials",
      });
      const publicClient = await registerClient(app);
      const publicGrant = await supertest(app).post("/oauth/token").type("form").send({
        client_id: publicClient,
        grant_type: "client_credentials",
      });

      expect(posted.status).toBe(200);
      expect(posted.body.refresh_token).toBeUndefined();
      expect(asBasic.status).toBe(401);
      expect(asBasic.body.error).toBe("invalid_client");
      expect(badSecret.status).toBe(401);
      expect(badSecret.body.error).toBe("invalid_client");
      expect(publicGrant.status).toBe(400);
      expect(publicGrant.body.error).toBe("unsupported_grant_type");
    });

    it("refuses a disabled user and ends the token after a password reset", async () => {
      const created = await McpOAuthClient.issueConfidential({
        clientName: "Sandbox agent",
        tokenEndpointAuthMethod: "client_secret_basic",
        userId: notAdminId,
      });
      const authorization = basicAuthorization(created.client.clientId, created.clientSecret);
      const issued = await supertest(app)
        .post("/oauth/token")
        .set("Authorization", authorization)
        .type("form")
        .send({grant_type: "client_credentials"});
      expect(issued.status).toBe(200);

      const reset = await AuthToken.issueFor({_id: String(notAdminId)}, "passwordReset");
      const passwordReset = await supertest(app)
        .post("/auth/resetPassword")
        .send({password: "reset-password-123", token: reset.token});
      expect(passwordReset.status).toBe(200);
      expect((await callMcp(app, issued.body.access_token as string)).status).toBe(401);

      await UserModel.updateOne({_id: notAdminId}, {$set: {disabled: true}});
      const again = await supertest(app)
        .post("/oauth/token")
        .set("Authorization", authorization)
        .type("form")
        .send({grant_type: "client_credentials"});
      expect(again.status).toBe(400);
      expect(again.body.error).toBe("invalid_grant");
    });

    it("ends every token when the client is revoked or deleted", async () => {
      const revokedClient = await McpOAuthClient.issueConfidential({
        clientName: "Revoked",
        tokenEndpointAuthMethod: "client_secret_basic",
        userId: notAdminId,
      });
      const deletedClient = await McpOAuthClient.issueConfidential({
        clientName: "Deleted",
        tokenEndpointAuthMethod: "client_secret_post",
        userId: notAdminId,
      });
      const revokedToken = await supertest(app)
        .post("/oauth/token")
        .set(
          "Authorization",
          basicAuthorization(revokedClient.client.clientId, revokedClient.clientSecret)
        )
        .type("form")
        .send({grant_type: "client_credentials"});
      const deletedToken = await supertest(app).post("/oauth/token").type("form").send({
        client_id: deletedClient.client.clientId,
        client_secret: deletedClient.clientSecret,
        grant_type: "client_credentials",
      });
      expect(revokedToken.status).toBe(200);
      expect(deletedToken.status).toBe(200);

      await McpOAuthClient.revoke(revokedClient.client.clientId);
      await McpOAuthClient.deleteOne({clientId: deletedClient.client.clientId});

      expect((await callMcp(app, revokedToken.body.access_token as string)).status).toBe(401);
      expect((await callMcp(app, deletedToken.body.access_token as string)).status).toBe(401);
      const afterRevoke = await supertest(app)
        .post("/oauth/token")
        .set(
          "Authorization",
          basicAuthorization(revokedClient.client.clientId, revokedClient.clientSecret)
        )
        .type("form")
        .send({grant_type: "client_credentials"});
      expect(afterRevoke.status).toBe(401);
      expect(afterRevoke.body.error).toBe("invalid_client");
    });

    it("ends tokens when the client is removed with deleteMany", async () => {
      const created = await McpOAuthClient.issueConfidential({
        clientName: "Bulk",
        tokenEndpointAuthMethod: "client_secret_basic",
        userId: notAdminId,
      });
      const issued = await supertest(app)
        .post("/oauth/token")
        .set("Authorization", basicAuthorization(created.client.clientId, created.clientSecret))
        .type("form")
        .send({grant_type: "client_credentials"});
      expect(issued.status).toBe(200);

      await McpOAuthClient.deleteMany({clientId: created.client.clientId});

      expect((await callMcp(app, issued.body.access_token as string)).status).toBe(401);
      const again = await supertest(app)
        .post("/oauth/token")
        .set("Authorization", basicAuthorization(created.client.clientId, created.clientSecret))
        .type("form")
        .send({grant_type: "client_credentials"});
      expect(again.status).toBe(401);
      expect(again.body.error).toBe("invalid_client");
    });

    it("revokes only the client a multi-match deleteOne removes", async () => {
      const kept = await McpOAuthClient.issueConfidential({
        clientName: "Kept",
        tokenEndpointAuthMethod: "client_secret_basic",
        userId: notAdminId,
      });
      const removed = await McpOAuthClient.issueConfidential({
        clientName: "Removed",
        tokenEndpointAuthMethod: "client_secret_basic",
        userId: notAdminId,
      });
      const issue = (clientId: string, clientSecret: string) =>
        supertest(app)
          .post("/oauth/token")
          .set("Authorization", basicAuthorization(clientId, clientSecret))
          .type("form")
          .send({grant_type: "client_credentials"});
      const keptToken = await issue(kept.client.clientId, kept.clientSecret);
      const removedToken = await issue(removed.client.clientId, removed.clientSecret);
      expect(keptToken.status).toBe(200);
      expect(removedToken.status).toBe(200);

      await McpOAuthClient.deleteOne({tokenEndpointAuthMethod: "client_secret_basic"});

      const remaining = await McpOAuthClient.find({
        tokenEndpointAuthMethod: "client_secret_basic",
      }).select({clientId: 1});
      expect(remaining).toHaveLength(1);
      const survivorStillWorks =
        remaining[0]?.clientId === kept.client.clientId
          ? keptToken.body.access_token
          : removedToken.body.access_token;
      const removedAccessToken =
        remaining[0]?.clientId === kept.client.clientId
          ? removedToken.body.access_token
          : keptToken.body.access_token;
      expect((await callMcp(app, survivorStillWorks as string)).status).toBe(200);
      expect((await callMcp(app, removedAccessToken as string)).status).toBe(401);
    });

    it("discards a client_credentials token when the client is revoked during issuance", async () => {
      const created = await McpOAuthClient.issueConfidential({
        clientName: "Racy",
        tokenEndpointAuthMethod: "client_secret_basic",
        userId: notAdminId,
      });
      const realIssue = McpOAuthToken.issue.bind(McpOAuthToken);
      const issueSpy = spyOn(McpOAuthToken, "issue").mockImplementation(async (options) => {
        await McpOAuthClient.revoke(options.clientId);
        return realIssue(options);
      });
      let token: supertest.Response;
      try {
        token = await supertest(app)
          .post("/oauth/token")
          .set("Authorization", basicAuthorization(created.client.clientId, created.clientSecret))
          .type("form")
          .send({grant_type: "client_credentials"});
      } finally {
        issueSpy.mockRestore();
      }

      expect(token.status).toBe(401);
      expect(token.body.error).toBe("invalid_client");
      expect(
        await McpOAuthToken.countDocuments({
          clientId: created.client.clientId,
          revokedAt: {$exists: false},
        })
      ).toBe(0);
    });

    it("rejects client_credentials during dynamic client registration", async () => {
      const res = await supertest(app)
        .post("/oauth/register")
        .send({
          grant_types: ["authorization_code", "client_credentials"],
          redirect_uris: [REDIRECT_URI],
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_client_metadata");
    });
  });
});

describe("MCP OAuth granted scopes", () => {
  let app: express.Application;
  let agent: TestAgent;

  const scopedRouter = () =>
    modelRouter("/scoped-notes", OAuthNote, {
      collectionActions: {
        scopes: {
          handler: async () => ({scopes: getCurrentRequestContext()?.oauthScopes ?? null}),
          mcp: {name: "scoped_scopes"},
          method: "GET",
          permissions: [Permissions.IsAuthenticated],
        },
        write: {
          handler: async () => ({written: true}),
          mcp: {name: "scoped_write"},
          method: "POST",
          permissions: [Permissions.IsAuthenticated, requireOAuthScope("write")],
        },
      },
      permissions: {create: [], delete: [], list: [], read: [], update: []},
    });

  const callTool = (bearer: string, name: string) =>
    supertest(app)
      .post("/mcp")
      .set("accept", "application/json, text/event-stream")
      .set("Authorization", `Bearer ${bearer}`)
      .send({id: 1, jsonrpc: "2.0", method: "tools/call", params: {arguments: {}, name}});

  const rpcResult = (text: string): {content: {text: string}[]; isError?: boolean} => {
    const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
    return JSON.parse(dataLine ? dataLine.slice("data:".length) : text).result;
  };

  const tokenWithScope = async (scope: string, approved?: string): Promise<string> => {
    const clientId = await registerClient(app);
    const {challenge, verifier} = createPkce();
    const authorize = await startAuthorization(app, {
      client_id: clientId,
      code_challenge: challenge,
      code_challenge_method: "S256",
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      scope,
    });
    const approve = await agent
      .post(`/oauth/authorize/${requestIdFrom(authorize.headers.location)}/approve`)
      .send(approved === undefined ? {} : {scope: approved});
    const code = new URL(approve.body.data.redirectUrl).searchParams.get("code") as string;
    const token = await exchangeCode(app, {clientId, code, verifier});
    expect(token.body.scope).toBe(approved ?? scope);
    return token.body.access_token as string;
  };

  beforeEach(async () => {
    await setupDb();
    await Promise.all([
      McpOAuthAuthorization.deleteMany({}),
      McpOAuthClient.deleteMany({}),
      McpOAuthToken.deleteMany({}),
      McpServiceToken.collection.deleteMany({}),
    ]);
    clearMCPRegistry();
    app = new TerrenoApp({
      mcpOAuth: {...oauthOptions, scopesSupported: ["read", "write"]},
      mcpServiceTokens: true,
      skipListen: true,
      userModel: typedUserModel,
    })
      .register(scopedRouter())
      .build();
    agent = await authAsUser(app, "notAdmin");
  });

  it("puts the token's granted scopes in the request context", async () => {
    const token = await tokenWithScope("read");

    const res = await callTool(token, "scoped_scopes");

    expect(JSON.parse(rpcResult(res.text).content[0].text)).toEqual({scopes: ["read"]});
  });

  it("puts only the approved subset in the request context", async () => {
    const token = await tokenWithScope("read write", "read");

    const res = await callTool(token, "scoped_scopes");

    expect(JSON.parse(rpcResult(res.text).content[0].text)).toEqual({scopes: ["read"]});
  });

  it("refuses a scope-gated tool when the user approved a subset without it", async () => {
    const narrowed = await tokenWithScope("read write", "read");
    const full = await tokenWithScope("read write");

    const denied = rpcResult((await callTool(narrowed, "scoped_write")).text);
    const allowed = rpcResult((await callTool(full, "scoped_write")).text);

    expect(denied.isError).toBe(true);
    expect(JSON.parse(allowed.content[0].text)).toEqual({written: true});
  });

  it("refuses a tool that requires a scope the token was not granted", async () => {
    const readToken = await tokenWithScope("read");
    const writeToken = await tokenWithScope("read write");

    const denied = rpcResult((await callTool(readToken, "scoped_write")).text);
    const allowed = rpcResult((await callTool(writeToken, "scoped_write")).text);

    expect(denied.isError).toBe(true);
    expect(JSON.parse(allowed.content[0].text)).toEqual({written: true});
  });

  it("does not apply OAuth scopes to the user's own JWT or service token", async () => {
    const serviceToken = (await agent.post("/mcp/service-tokens/create").send({name: "Agent"})).body
      .data.token as string;

    const viaServiceToken = rpcResult((await callTool(serviceToken, "scoped_write")).text);
    const viaScopes = rpcResult((await callTool(serviceToken, "scoped_scopes")).text);

    expect(JSON.parse(viaServiceToken.content[0].text)).toEqual({written: true});
    expect(JSON.parse(viaScopes.content[0].text)).toEqual({scopes: null});
  });
});

describe("resolveMcpOAuthOption", () => {
  it("returns undefined while disabled", () => {
    expect(resolveMcpOAuthOption(undefined)).toBeUndefined();
    expect(resolveMcpOAuthOption({...oauthOptions, enabled: false})).toBeUndefined();
  });

  it("fills defaults", () => {
    expect(resolveMcpOAuthOption(oauthOptions)).toMatchObject({
      accessTokenTtlSeconds: 3600,
      issuer: ISSUER,
      resource: `${ISSUER}/mcp`,
      resourceMetadataUrl: RESOURCE_METADATA_URL,
      scopesSupported: ["mcp"],
    });
  });

  it("throws at boot for an issuer with a path or without https", () => {
    expect(() => resolveMcpOAuthOption({...oauthOptions, issuer: `${ISSUER}/api`})).toThrow(
      "MCP OAuth is misconfigured"
    );
    expect(() =>
      resolveMcpOAuthOption({...oauthOptions, issuer: "http://api.example.com"})
    ).toThrow("MCP OAuth is misconfigured");
  });

  it("turns dynamic client registration on by default, with any https host allowed", () => {
    const {allowedRedirectHosts: _hosts, dynamicClientRegistration: _dcr, ...rest} = oauthOptions;

    expect(resolveMcpOAuthOption(rest)).toMatchObject({
      allowedRedirectHosts: [],
      dynamicClientRegistration: true,
    });
  });

  it("turns dynamic client registration off when asked to", () => {
    expect(
      resolveMcpOAuthOption({...oauthOptions, dynamicClientRegistration: false})
    ).toMatchObject({dynamicClientRegistration: false});
  });
});

describe("MCP OAuth opt-in", () => {
  const oauthPaths: [string, string][] = [
    ["get", "/.well-known/oauth-protected-resource"],
    ["get", "/.well-known/oauth-protected-resource/mcp"],
    ["get", "/.well-known/oauth-authorization-server"],
    ["post", "/oauth/register"],
    ["get", "/oauth/authorize"],
    ["post", "/oauth/token"],
    ["post", "/oauth/revoke"],
  ];

  beforeEach(async () => {
    await setupDb();
    await Promise.all([
      McpOAuthAuthorization.deleteMany({}),
      McpOAuthClient.deleteMany({}),
      McpOAuthToken.deleteMany({}),
    ]);
    clearMCPRegistry();
  });

  it("mounts no OAuth routes, metadata, or /mcp challenge without mcpOAuth", async () => {
    for (const mcpOAuth of [undefined, {...oauthOptions, enabled: false}]) {
      const app = new TerrenoApp({
        corsOrigin: ["https://app.example.com"],
        mcpOAuth,
        mcpServiceTokens: true,
        skipListen: true,
        userModel: typedUserModel,
      })
        .register(noteRouter())
        .build();

      for (const [method, path] of oauthPaths) {
        const res = await (method === "get" ? supertest(app).get(path) : supertest(app).post(path));
        expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 404`);
      }
      const preflight = await supertest(app)
        .options("/oauth/register")
        .set("Origin", "https://evil.example")
        .set("Access-Control-Request-Method", "POST");
      expect(preflight.headers["access-control-allow-origin"]).not.toBe("*");
      const mcp = await callMcp(app);
      expect(mcp.status).toBe(401);
      expect(mcp.headers["www-authenticate"]).toBeUndefined();
    }
  });

  describe("with dynamic client registration off", () => {
    let app: express.Application;
    let agent: TestAgent;

    beforeEach(async () => {
      const {allowedRedirectHosts: _hosts, ...rest} = oauthOptions;
      app = buildApp({mcpOAuth: {...rest, dynamicClientRegistration: false}});
      agent = await authAsUser(app, "notAdmin");
    });

    it("answers /oauth/register with 404 and leaves it out of the metadata", async () => {
      const register = await supertest(app)
        .post("/oauth/register")
        .send({client_name: "Anyone", redirect_uris: [REDIRECT_URI]});
      const metadata = await supertest(app).get("/.well-known/oauth-authorization-server");

      expect(register.status).toBe(404);
      expect(await McpOAuthClient.countDocuments({})).toBe(0);
      expect(metadata.status).toBe(200);
      expect(metadata.body.registration_endpoint).toBeUndefined();
      expect(metadata.body.token_endpoint).toBe(`${ISSUER}/oauth/token`);
    });

    it("still runs the flow for a client the app created", async () => {
      const client = await McpOAuthClient.create({
        clientId: "preconfigured-claude",
        clientName: "Claude",
        grantTypes: ["authorization_code", "refresh_token"],
        redirectUris: [REDIRECT_URI],
        responseTypes: ["code"],
      });
      const {challenge, verifier} = createPkce();
      const authorize = await startAuthorization(app, {
        client_id: client.clientId,
        code_challenge: challenge,
        code_challenge_method: "S256",
        redirect_uri: REDIRECT_URI,
        response_type: "code",
      });
      const approve = await agent.post(
        `/oauth/authorize/${requestIdFrom(authorize.headers.location)}/approve`
      );
      const code = new URL(approve.body.data.redirectUrl).searchParams.get("code") as string;

      const tokens = await exchangeCode(app, {clientId: client.clientId, code, verifier});

      expect(tokens.status).toBe(200);
      expect((await callMcp(app, tokens.body.access_token)).status).toBe(200);
    });
  });
});

describe("MCP OAuth client ID metadata documents", () => {
  const CLAUDE_AI = "https://claude.ai/oauth/mcp-oauth-client-metadata";
  const CLAUDE_CODE = "https://claude.ai/oauth/claude-code-client-metadata";

  const claudeAiDocument = {
    client_id: CLAUDE_AI,
    client_name: "Claude",
    grant_types: ["authorization_code", "refresh_token"],
    redirect_uris: [REDIRECT_URI],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  const claudeCodeDocument = {
    client_id: CLAUDE_CODE,
    client_name: "Claude Code",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    token_endpoint_auth_method: "none",
  };

  /** A fake network: each URL answers with the Response its factory builds. Records every fetch. */
  const fakeNetwork = (
    routes: Record<string, () => Response>
  ): {
    calls: {init?: RequestInit; url: string}[];
    fetch: (url: string, init?: RequestInit) => Promise<Response>;
  } => {
    const calls: {init?: RequestInit; url: string}[] = [];
    return {
      calls,
      fetch: async (url: string, init?: RequestInit): Promise<Response> => {
        calls.push({init, url});
        const route = routes[url];
        return route ? route() : new Response("not found", {status: 404});
      },
    };
  };

  const jsonResponse = (body: unknown): Response =>
    new Response(JSON.stringify(body), {
      headers: {"content-type": "application/json"},
      status: 200,
    });

  const cimdApp = (
    fetch: (url: string, init?: RequestInit) => Promise<Response>,
    allowedClientIds: string[] = [CLAUDE_AI, CLAUDE_CODE]
  ): express.Application => {
    const {allowedRedirectHosts: _hosts, dynamicClientRegistration: _dcr, ...rest} = oauthOptions;
    return buildApp({
      mcpOAuth: {...rest, clientIdMetadataDocuments: {allowedClientIds, fetch}},
    });
  };

  const authorizeAs = (
    app: express.Application,
    clientId: string,
    redirectUri: string,
    challenge: string
  ): supertest.Test =>
    startAuthorization(app, {
      client_id: clientId,
      code_challenge: challenge,
      code_challenge_method: "S256",
      redirect_uri: redirectUri,
      response_type: "code",
      state: "cimd-state",
    });

  beforeEach(async () => {
    await setupDb();
    await Promise.all([
      McpOAuthAuthorization.deleteMany({}),
      McpOAuthClient.deleteMany({}),
      McpOAuthToken.deleteMany({}),
    ]);
    clearMCPRegistry();
  });

  describe("metadata", () => {
    it("advertises client_id_metadata_document_supported only with a non-empty allowlist", async () => {
      const {fetch} = fakeNetwork({});
      const withList = await supertest(cimdApp(fetch)).get(
        "/.well-known/oauth-authorization-server"
      );
      const emptyList = await supertest(cimdApp(fetch, [])).get(
        "/.well-known/oauth-authorization-server"
      );
      const without = await supertest(buildApp()).get("/.well-known/oauth-authorization-server");

      expect(withList.body.client_id_metadata_document_supported).toBe(true);
      expect(withList.body.token_endpoint_auth_methods_supported).toContain("none");
      expect(emptyList.body.client_id_metadata_document_supported).toBeUndefined();
      expect(without.body.client_id_metadata_document_supported).toBeUndefined();
    });
  });

  describe("authorize", () => {
    it("fetches an allowlisted document once and redirects to consent", async () => {
      const network = fakeNetwork({[CLAUDE_AI]: () => jsonResponse(claudeAiDocument)});
      const app = cimdApp(network.fetch);
      const {challenge} = createPkce();

      const first = await authorizeAs(app, CLAUDE_AI, REDIRECT_URI, challenge);
      const second = await authorizeAs(app, CLAUDE_AI, REDIRECT_URI, challenge);

      expect(first.status).toBe(302);
      expect(first.headers.location.startsWith("https://app.example.com/oauth/consent?")).toBe(
        true
      );
      expect(second.status).toBe(302);
      expect(network.calls.map((call) => call.url)).toEqual([CLAUDE_AI]);
      expect(network.calls[0].init?.redirect).toBe("manual");
      expect(network.calls[0].init?.signal).toBeDefined();
      const stored = await McpOAuthClient.findOneOrNone({clientId: CLAUDE_AI});
      expect(stored?.clientName).toBe("Claude");
      expect(stored?.redirectUris).toEqual([REDIRECT_URI]);
      expect(stored?.tokenEndpointAuthMethod).toBe("none");
      expect(stored?.grantTypes).toEqual(["authorization_code", "refresh_token"]);
    });

    it("shows the document's client name on the consent request", async () => {
      const network = fakeNetwork({[CLAUDE_AI]: () => jsonResponse(claudeAiDocument)});
      const app = cimdApp(network.fetch);
      const agent = await authAsUser(app, "notAdmin");
      const {challenge} = createPkce();

      const authorize = await authorizeAs(app, CLAUDE_AI, REDIRECT_URI, challenge);
      const consent = await agent.get(
        `/oauth/authorize/${requestIdFrom(authorize.headers.location)}`
      );

      expect(consent.status).toBe(200);
      expect(consent.body.data.clientId).toBe(CLAUDE_AI);
      expect(consent.body.data.clientName).toBe("Claude");
    });

    it("answers Unknown client_id for a URL that is not allowlisted, without fetching it", async () => {
      const other = "https://evil.example.com/client.json";
      const network = fakeNetwork({
        [other]: () => jsonResponse({...claudeAiDocument, client_id: other}),
      });
      const app = cimdApp(network.fetch);
      const {challenge} = createPkce();

      const res = await authorizeAs(app, other, REDIRECT_URI, challenge);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({error: "invalid_request", error_description: "Unknown client_id"});
      expect(res.headers.location).toBeUndefined();
      expect(network.calls).toEqual([]);
    });

    const badDocuments: [string, () => Response, string][] = [
      [
        "a client_id that differs from the URL",
        () => jsonResponse({...claudeAiDocument, client_id: CLAUDE_CODE}),
        "client_id does not match its URL",
      ],
      ["a 404", () => new Response("missing", {status: 404}), "answered HTTP 404"],
      [
        "a redirect from the document host",
        () =>
          new Response(null, {headers: {location: "https://evil.example.com/doc"}, status: 302}),
        "answered HTTP 302",
      ],
      [
        "a body over 16 KiB",
        () => jsonResponse({...claudeAiDocument, padding: "x".repeat(20 * 1024)}),
        "too large",
      ],
      ["invalid JSON", () => new Response("{not json", {status: 200}), "not valid JSON"],
      [
        "redirect_uris that is not an array",
        () => jsonResponse({...claudeAiDocument, redirect_uris: REDIRECT_URI}),
        "redirect_uris must list",
      ],
      [
        "redirect_uris with a non-string entry",
        () => jsonResponse({...claudeAiDocument, redirect_uris: [REDIRECT_URI, 42]}),
        "redirect_uris must list",
      ],
      [
        "an empty redirect_uris",
        () => jsonResponse({...claudeAiDocument, redirect_uris: []}),
        "redirect_uris must list",
      ],
      [
        "a confidential token_endpoint_auth_method",
        () =>
          jsonResponse({...claudeAiDocument, token_endpoint_auth_method: "client_secret_basic"}),
        "Only public clients",
      ],
    ];
    for (const [label, respond, reason] of badDocuments) {
      it(`answers 400 without redirecting for ${label}`, async () => {
        const network = fakeNetwork({[CLAUDE_AI]: respond});
        const app = cimdApp(network.fetch);
        const {challenge} = createPkce();

        const res = await authorizeAs(app, CLAUDE_AI, REDIRECT_URI, challenge);

        expect(res.status).toBe(400);
        expect(res.body.error).toBe("invalid_request");
        expect(res.body.error_description).toContain(reason);
        expect(res.headers.location).toBeUndefined();
        expect(network.calls).toHaveLength(1);
        expect(await McpOAuthClient.countDocuments({clientId: CLAUDE_AI})).toBe(0);
      });
    }

    it("answers 400 when the fetch throws (timeout or network error)", async () => {
      const app = cimdApp(async () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      });
      const {challenge} = createPkce();

      const res = await authorizeAs(app, CLAUDE_AI, REDIRECT_URI, challenge);

      expect(res.status).toBe(400);
      expect(res.body.error_description).toContain("could not be fetched");
      expect(res.headers.location).toBeUndefined();
    });

    it("answers 400 when the body stalls or breaks mid-read", async () => {
      const app = cimdApp(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull: (controller) => {
                controller.error(new DOMException("The operation timed out.", "TimeoutError"));
              },
            }),
            {status: 200}
          )
      );
      const {challenge} = createPkce();

      const res = await authorizeAs(app, CLAUDE_AI, REDIRECT_URI, challenge);

      expect(res.status).toBe(400);
      expect(res.body.error_description).toContain("could not be read");
      expect(res.headers.location).toBeUndefined();
    });

    it("does not cache a failed fetch", async () => {
      let attempt = 0;
      const network = fakeNetwork({
        [CLAUDE_AI]: () => {
          attempt += 1;
          return attempt === 1
            ? new Response("busy", {status: 503})
            : jsonResponse(claudeAiDocument);
        },
      });
      const app = cimdApp(network.fetch);
      const {challenge} = createPkce();

      const first = await authorizeAs(app, CLAUDE_AI, REDIRECT_URI, challenge);
      const second = await authorizeAs(app, CLAUDE_AI, REDIRECT_URI, challenge);

      expect(first.status).toBe(400);
      expect(second.status).toBe(302);
      expect(network.calls).toHaveLength(2);
    });

    it("matches the Claude Code document's loopback redirects on any port", async () => {
      const network = fakeNetwork({[CLAUDE_CODE]: () => jsonResponse(claudeCodeDocument)});
      const app = cimdApp(network.fetch);
      const {challenge} = createPkce();

      const localhost = await authorizeAs(
        app,
        CLAUDE_CODE,
        "http://localhost:51234/callback",
        challenge
      );
      const ipv4 = await authorizeAs(
        app,
        CLAUDE_CODE,
        "http://127.0.0.1:40000/callback",
        challenge
      );

      expect(localhost.status).toBe(302);
      expect(ipv4.status).toBe(302);
    });

    it("keeps non-loopback redirects exact: an https redirect on another port is refused", async () => {
      const network = fakeNetwork({[CLAUDE_AI]: () => jsonResponse(claudeAiDocument)});
      const app = cimdApp(network.fetch);
      const {challenge} = createPkce();

      const res = await authorizeAs(
        app,
        CLAUDE_AI,
        "https://claude.ai:8443/api/mcp/auth_callback",
        challenge
      );

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_request");
      expect(res.headers.location).toBeUndefined();
    });
  });

  describe("flow", () => {
    it("completes code, token, /mcp, and refresh for a CIMD client", async () => {
      const network = fakeNetwork({[CLAUDE_AI]: () => jsonResponse(claudeAiDocument)});
      const app = cimdApp(network.fetch);
      const agent = await authAsUser(app, "notAdmin");
      const {challenge, verifier} = createPkce();

      const authorize = await authorizeAs(app, CLAUDE_AI, REDIRECT_URI, challenge);
      const approve = await agent.post(
        `/oauth/authorize/${requestIdFrom(authorize.headers.location)}/approve`
      );
      const redirect = new URL(approve.body.data.redirectUrl);
      expect(redirect.searchParams.get("state")).toBe("cimd-state");
      expect(redirect.searchParams.get("iss")).toBe(ISSUER);
      const tokens = await exchangeCode(app, {
        clientId: CLAUDE_AI,
        code: redirect.searchParams.get("code") as string,
        verifier,
      });
      expect(tokens.status).toBe(200);

      const mcp = await callMcp(app, tokens.body.access_token);
      expect(mcp.status).toBe(200);
      expect(toolPayload(mcp.text).credential).toBe("oauth");

      const refreshed = await refresh(app, CLAUDE_AI, tokens.body.refresh_token);
      expect(refreshed.status).toBe(200);
      expect((await callMcp(app, refreshed.body.access_token)).status).toBe(200);
      expect(network.calls).toHaveLength(1);
    });

    it("keeps a revoked CIMD client revoked: its tokens end and authorize answers 400", async () => {
      const network = fakeNetwork({[CLAUDE_AI]: () => jsonResponse(claudeAiDocument)});
      const app = cimdApp(network.fetch);
      const agent = await authAsUser(app, "notAdmin");
      const {challenge, verifier} = createPkce();
      const authorize = await authorizeAs(app, CLAUDE_AI, REDIRECT_URI, challenge);
      const approve = await agent.post(
        `/oauth/authorize/${requestIdFrom(authorize.headers.location)}/approve`
      );
      const tokens = await exchangeCode(app, {
        clientId: CLAUDE_AI,
        code: new URL(approve.body.data.redirectUrl).searchParams.get("code") as string,
        verifier,
      });
      expect(tokens.status).toBe(200);

      await McpOAuthClient.revoke(CLAUDE_AI);

      expect((await callMcp(app, tokens.body.access_token)).status).toBe(401);
      const refreshed = await refresh(app, CLAUDE_AI, tokens.body.refresh_token);
      expect(refreshed.status).toBe(401);
      expect(refreshed.body.error).toBe("invalid_client");
      const again = await authorizeAs(app, CLAUDE_AI, REDIRECT_URI, createPkce().challenge);
      expect(again.status).toBe(400);
      expect(again.body.error).toBe("invalid_request");
      expect(again.headers.location).toBeUndefined();
      const stored = await McpOAuthClient.findOneOrNone({clientId: CLAUDE_AI});
      expect(stored?.revokedAt).toBeInstanceOf(Date);
    });
  });

  it("refuses to show a pending request once its client is revoked", async () => {
    const app = buildApp();
    const agent = await authAsUser(app, "notAdmin");
    const clientId = await registerClient(app);
    const authorize = await startAuthorization(app, {
      client_id: clientId,
      code_challenge: createPkce().challenge,
      code_challenge_method: "S256",
      redirect_uri: REDIRECT_URI,
      response_type: "code",
    });
    const requestId = requestIdFrom(authorize.headers.location);

    await McpOAuthClient.revoke(clientId);
    const res = await agent.get(`/oauth/authorize/${requestId}`);

    expect(res.status).toBe(400);
    expect(res.body.title).toBe("The client was revoked");
  });

  describe("resolveMcpOAuthOption", () => {
    const base: McpOAuthOptions = {consentUrl: CONSENT_URL, enabled: true, issuer: ISSUER};

    it("throws at boot for an allowlisted id that is not a plain https URL", () => {
      for (const id of [
        "http://claude.ai/oauth/mcp-oauth-client-metadata",
        "https://claude.ai/oauth/doc?x=1",
        "https://claude.ai/oauth/doc#frag",
        "not a url",
      ]) {
        let thrown: unknown;
        try {
          resolveMcpOAuthOption({...base, clientIdMetadataDocuments: {allowedClientIds: [id]}});
        } catch (error) {
          thrown = error;
        }
        expect((thrown as {title?: string}).title).toBe("MCP OAuth is misconfigured");
        expect((thrown as {detail?: string}).detail).toContain(
          "clientIdMetadataDocuments.allowedClientIds"
        );
      }
    });

    it("leaves CIMD off for an empty allowlist", () => {
      const resolved = resolveMcpOAuthOption({
        ...base,
        clientIdMetadataDocuments: {allowedClientIds: []},
      });
      expect(resolved?.clientIdMetadataDocuments).toBeUndefined();
    });
  });
});

describe("MCP OAuth approval policy", () => {
  const pendingRequest = async (app: express.Application): Promise<string> => {
    const clientId = await registerClient(app);
    const authorize = await startAuthorization(app, {
      client_id: clientId,
      code_challenge: createPkce().challenge,
      code_challenge_method: "S256",
      redirect_uri: REDIRECT_URI,
      response_type: "code",
    });
    expect(authorize.status).toBe(302);
    return requestIdFrom(authorize.headers.location);
  };

  describe("requireAdmin", () => {
    let app: express.Application;

    beforeEach(async () => {
      await setupDb();
      await Promise.all([
        McpOAuthAuthorization.deleteMany({}),
        McpOAuthClient.deleteMany({}),
        McpOAuthToken.deleteMany({}),
      ]);
      clearMCPRegistry();
      app = buildApp({mcpOAuth: {...oauthOptions, consent: {requireAdmin: true}}});
    });

    it("checks app scopes for the current owner on display and approval", async () => {
      let allowed: string[] = ["mcp:read"];
      const restricted = buildApp({
        mcpOAuth: {
          ...oauthOptions,
          consent: {scopesFor: async ({clientId, userId}) => (clientId && userId ? allowed : [])},
          grants: "readWrite",
        },
      });
      const requestId = await pendingRequest(restricted);
      const account = await authAsUser(restricted, "notAdmin");
      const url = `/oauth/authorize/${requestId}`;
      const details = await account.get(url);
      expect(details.body.data.scope).toBe("mcp:read");
      expect(details.body.data.grants).toHaveLength(1);
      expect((await account.post(`${url}/approve`)).status).toBe(400);
      expect((await account.post(`${url}/approve`).send({scope: "mcp:write"})).status).toBe(400);
      allowed = [];
      expect((await account.post(`${url}/approve`).send({scope: "mcp:read"})).status).toBe(403);
      expect((await McpOAuthAuthorization.findOneOrNone({requestId}))?.codeHash).toBeUndefined();
      allowed = ["mcp:read"];
      expect((await account.post(`${url}/approve`).send({scope: "mcp:read"})).status).toBe(200);
    });

    it("keeps a pending request when an account outside the owner policy denies it", async () => {
      let eligible = "";
      const restricted = buildApp({
        mcpOAuth: {
          ...oauthOptions,
          consent: {scopesFor: async ({userId}) => (userId === eligible ? ["mcp:read"] : [])},
          grants: "readWrite",
        },
      });
      const requestId = await pendingRequest(restricted);
      const outsider = await authAsUser(restricted, "notAdmin");
      const owner = await authAsUser(restricted, "admin");
      eligible = String((await owner.get("/auth/me")).body.data._id);

      const denied = await outsider.post(`/oauth/authorize/${requestId}/deny`);

      expect(denied.status).toBe(403);
      expect((await McpOAuthAuthorization.findOneOrNone({requestId}))?.status).toBe("pending");
      expect(
        (await owner.post(`/oauth/authorize/${requestId}/approve`).send({scope: "mcp:read"})).status
      ).toBe(200);
    });

    it("refuses a non-admin with 403 and leaves the request pending for an admin", async () => {
      const requestId = await pendingRequest(app);
      const notAdmin = await authAsUser(app, "notAdmin");
      const admin = await authAsUser(app, "admin");

      const refused = await notAdmin.post(`/oauth/authorize/${requestId}/approve`);
      const stillPending = await McpOAuthAuthorization.findOneOrNone({requestId});
      const approved = await admin.post(`/oauth/authorize/${requestId}/approve`);

      expect(refused.status).toBe(403);
      expect(refused.body.title).toBe("Only an admin can approve this connection");
      expect(stillPending?.status).toBe("pending");
      expect(stillPending?.codeHash).toBeUndefined();
      expect(approved.status).toBe(200);
      expect(new URL(approved.body.data.redirectUrl).searchParams.get("code")).toBeString();
    });

    it("refuses to approve once the client is revoked, without issuing a code", async () => {
      const requestId = await pendingRequest(app);
      const pending = await McpOAuthAuthorization.findOneOrNone({requestId});
      await McpOAuthClient.revoke(pending?.clientId as string);
      const admin = await authAsUser(app, "admin");

      const res = await admin.post(`/oauth/authorize/${requestId}/approve`);

      expect(res.status).toBe(400);
      expect(res.body.title).toBe("The client was revoked");
      expect((await McpOAuthAuthorization.findOneOrNone({requestId}))?.codeHash).toBeUndefined();
    });

    it("answers 429 once one IP calls approve more than 30 times a minute", async () => {
      const admin = await authAsUser(app, "admin");
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const res = await admin.post("/oauth/authorize/unknown-request/approve");
        expect(res.status).toBe(404);
      }

      const limited = await admin.post("/oauth/authorize/unknown-request/approve");

      expect(limited.status).toBe(429);
    });

    it("still lets a non-admin deny", async () => {
      const requestId = await pendingRequest(app);
      const notAdmin = await authAsUser(app, "notAdmin");

      const denied = await notAdmin.post(`/oauth/authorize/${requestId}/deny`);

      expect(denied.status).toBe(200);
      expect(new URL(denied.body.data.redirectUrl).searchParams.get("error")).toBe("access_denied");
    });
  });

  describe("requireTwoFactor", () => {
    // The consent routes trust req.user when middleware already set it (see "approves consent
    // when middleware already set req.user"); this stands in for a signed-in session.
    let actingEmail: string | undefined;

    const twoFactorApp = (consent: McpOAuthOptions["consent"]): express.Application =>
      new TerrenoApp({
        mcpOAuth: {...oauthOptions, consent},
        skipListen: true,
        userModel: securityUserModel,
      })
        .addMiddleware(async (req, _res, next) => {
          if (actingEmail && req.path.startsWith("/oauth/authorize/")) {
            req.user = (await SecurityUser.findOne({
              email: actingEmail,
            })) as unknown as typeof req.user;
          }
          next();
        })
        .register(new BetterAuthApp({config: testBetterAuthConfig(), userModel: securityUserModel}))
        .register(noteRouter())
        .build();

    const signUpWithoutTwoFactor = async (app: express.Application): Promise<string> => {
      const email = uniqueEmail("no-2fa");
      const res = await supertest(app)
        .post("/api/auth/sign-up/email")
        .set("content-type", "application/json")
        .send({email, name: "No 2FA", password: PASSWORD});
      expect(res.status).toBe(200);
      return email;
    };

    beforeEach(async () => {
      await resetAccountSecurityState();
      await Promise.all([
        McpOAuthAuthorization.deleteMany({}),
        McpOAuthClient.deleteMany({}),
        McpOAuthToken.deleteMany({}),
      ]);
      actingEmail = undefined;
    });

    it("refuses a user without two-factor with 403 and approves one with it", async () => {
      const app = twoFactorApp({requireTwoFactor: true});
      const withoutEmail = await signUpWithoutTwoFactor(app);
      const withEmail = uniqueEmail("with-2fa");
      await enrollTwoFactor(app, withEmail);
      const requestId = await pendingRequest(app);

      actingEmail = withoutEmail;
      const refused = await supertest(app).post(`/oauth/authorize/${requestId}/approve`);
      const stillPending = await McpOAuthAuthorization.findOneOrNone({requestId});
      actingEmail = withEmail;
      const approved = await supertest(app).post(`/oauth/authorize/${requestId}/approve`);

      expect(refused.status).toBe(403);
      expect(refused.body.title).toBe(
        "Turn on two-factor authentication to approve this connection"
      );
      expect(stillPending?.status).toBe("pending");
      expect(approved.status).toBe(200);
    });

    it("needs both when requireAdmin and requireTwoFactor are set", async () => {
      const app = twoFactorApp({requireAdmin: true, requireTwoFactor: true});
      const email = uniqueEmail("owner");
      await enrollTwoFactor(app, email);
      const requestId = await pendingRequest(app);
      actingEmail = email;

      const notYetAdmin = await supertest(app).post(`/oauth/authorize/${requestId}/approve`);
      await SecurityUser.updateOne({email}, {$set: {admin: true}});
      const owner = await supertest(app).post(`/oauth/authorize/${requestId}/approve`);

      expect(notYetAdmin.status).toBe(403);
      expect(owner.status).toBe(200);
    });

    it("lets any signed-in user approve when neither is set", async () => {
      const app = twoFactorApp(undefined);
      actingEmail = await signUpWithoutTwoFactor(app);
      const requestId = await pendingRequest(app);

      const approved = await supertest(app).post(`/oauth/authorize/${requestId}/approve`);

      expect(approved.status).toBe(200);
    });

    it("throws at boot without a Better Auth twoFactor config", () => {
      const build = (betterAuth: boolean): express.Application => {
        const terrenoApp = new TerrenoApp({
          mcpOAuth: {...oauthOptions, consent: {requireTwoFactor: true}},
          skipListen: true,
          userModel: securityUserModel,
        });
        if (betterAuth) {
          terrenoApp.register(
            new BetterAuthApp({
              config: testBetterAuthConfig({twoFactor: undefined}),
              userModel: securityUserModel,
            })
          );
        }
        return terrenoApp.build();
      };

      expect(() => build(false)).toThrow("MCP OAuth is misconfigured");
      expect(() => build(true)).toThrow("MCP OAuth is misconfigured");
    });
  });
});
