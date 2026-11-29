import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {createHash, randomBytes} from "node:crypto";
import type express from "express";
import mongoose, {model, Schema} from "mongoose";
import supertest from "supertest";

import {modelRouter} from "../api";
import {BetterAuthApp} from "../betterAuthApp";
import {logger} from "../logger";
import {McpOAuthAuthorization} from "../models/mcpOAuthAuthorization";
import {McpOAuthClient} from "../models/mcpOAuthClient";
import {McpOAuthConsentAttempt} from "../models/mcpOAuthConsentAttempt";
import {McpOAuthToken} from "../models/mcpOAuthToken";
import {Permissions} from "../permissions";
import {TerrenoApp} from "../terrenoApp";
import {
  resetAccountSecurityState,
  SecurityUser,
  securityUserModel,
  testBetterAuthConfig,
} from "../tests/accountSecurityTestApp";
import {enrollTwoFactor, PASSWORD, totpCode, uniqueEmail} from "../tests/betterAuthStubs";
import type {McpOAuthOptions} from "./oauthMetadata";
import {clearMCPRegistry} from "./registry";

const ISSUER = "https://api.example.com";
const CONSENT_URL = "https://app.example.com/oauth/consent";
const CLAUDE_AI = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

const claudeDocument = {
  client_id: CLAUDE_AI,
  client_name: "Claude",
  redirect_uris: [REDIRECT_URI],
  token_endpoint_auth_method: "none",
};

const noteSchema = new Schema({title: {description: "Note title", type: String}});
const CimdRuntimeNote =
  (mongoose.models.OAuthCimdRuntimeNote as mongoose.Model<{title?: string}> | undefined) ??
  model<{title?: string}>("OAuthCimdRuntimeNote", noteSchema);

const noteRouter = () =>
  modelRouter("/oauth-cimd-runtime-notes", CimdRuntimeNote, {
    collectionActions: {
      ping: {
        handler: async () => ({pong: true}),
        mcp: {name: "oauth_cimd_runtime_ping"},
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

type CimdOptions = NonNullable<McpOAuthOptions["clientIdMetadataDocuments"]>;

const buildApp = ({
  cimd = {},
  betterAuth = true,
  twoFactor = true,
}: {
  betterAuth?: boolean;
  cimd?: Partial<CimdOptions>;
  twoFactor?: boolean;
} = {}): express.Application => {
  const mcpOAuth = {
    allowedRedirectHosts: ["claude.ai"],
    clientIdMetadataDocuments: {
      allowedClientIds: [CLAUDE_AI],
      fetch: async () =>
        new Response(JSON.stringify(claudeDocument), {
          headers: {"content-type": "application/json"},
          status: 200,
        }),
      isEnabled,
      ...cimd,
    },
    consentUrl: CONSENT_URL,
    dynamicClientRegistration: true,
    enabled: true,
    issuer: ISSUER,
  } as McpOAuthOptions;
  const terreno = new TerrenoApp({mcpOAuth, skipListen: true, userModel: securityUserModel});
  if (betterAuth) {
    terreno.register(
      new BetterAuthApp({
        config: testBetterAuthConfig(twoFactor ? {} : {twoFactor: undefined}),
        userModel: securityUserModel,
      })
    );
  }
  return terreno.register(noteRouter()).build();
};

const createPkce = (): {challenge: string; verifier: string} => {
  const verifier = randomBytes(32).toString("base64url");
  return {challenge: createHash("sha256").update(verifier).digest("base64url"), verifier};
};

const authorize = (app: express.Application, clientId: string, challenge: string): supertest.Test =>
  supertest(app).get("/oauth/authorize").query({
    client_id: clientId,
    code_challenge: challenge,
    code_challenge_method: "S256",
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    state: "cimd-runtime-state",
  });

interface Owner {
  email: string;
  secret: Buffer;
}

const createOwner = async (app: express.Application, admin = true): Promise<Owner> => {
  const email = uniqueEmail("owner");
  const {secret} = await enrollTwoFactor(app, email);
  if (admin) {
    await SecurityUser.updateOne({email}, {$set: {admin: true}});
  }
  return {email, secret};
};

const approveAs = (app: express.Application, path: string, owner: Owner): supertest.Test =>
  supertest(app)
    .post(path)
    .type("form")
    .send({
      decision: "approve",
      email: owner.email,
      password: PASSWORD,
      totp: totpCode(owner.secret),
    });

const exchange = (app: express.Application, code: string, verifier: string): supertest.Test =>
  supertest(app).post("/oauth/token").type("form").send({
    client_id: CLAUDE_AI,
    code,
    code_verifier: verifier,
    grant_type: "authorization_code",
    redirect_uri: REDIRECT_URI,
  });

const refresh = (app: express.Application, refreshToken: string): supertest.Test =>
  supertest(app).post("/oauth/token").type("form").send({
    client_id: CLAUDE_AI,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });

describe("mcpOAuth.clientIdMetadataDocuments.isEnabled runtime switch", () => {
  let app: express.Application;

  beforeEach(async () => {
    await resetAccountSecurityState();
    await Promise.all([
      McpOAuthAuthorization.deleteMany({}),
      McpOAuthClient.deleteMany({}),
      McpOAuthConsentAttempt.deleteMany({}),
      McpOAuthToken.deleteMany({}),
    ]);
    clearMCPRegistry();
    flag.value = true;
    throwing = false;
    app = buildApp();
  });

  afterEach(() => {
    flag.value = true;
    throwing = false;
  });

  it("refuses a URL client_id while off, like an unlisted client, with an empty database", async () => {
    flag.value = false;

    const res = await authorize(app, CLAUDE_AI, createPkce().challenge);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({error: "invalid_request", error_description: "Unknown client_id"});
    expect(res.headers.location).toBeUndefined();
  });

  it("accepts the client while on and sends consent to the built-in page", async () => {
    const res = await authorize(app, CLAUDE_AI, createPkce().challenge);

    expect(res.status).toBe(302);
    expect(new URL(res.headers.location).pathname).toStartWith("/oauth/consent/");
    expect(res.headers.location).toStartWith(`${ISSUER}/oauth/consent/`);
  });

  it("advertises client_id_metadata_document_supported only while on", async () => {
    const on = await supertest(app).get("/.well-known/oauth-authorization-server");
    flag.value = false;
    const off = await supertest(app).get("/.well-known/oauth-authorization-server");
    flag.value = true;
    const back = await supertest(app).get("/.well-known/oauth-authorization-server");

    expect(on.status).toBe(200);
    expect(on.body.client_id_metadata_document_supported).toBe(true);
    expect(off.status).toBe(200);
    expect(off.body.client_id_metadata_document_supported).toBeUndefined();
    expect(back.body.client_id_metadata_document_supported).toBe(true);
  });

  it("locks out a connected client when turned off: authorize and refresh are refused, and back on restores it", async () => {
    const owner = await createOwner(app);
    const {challenge, verifier} = createPkce();
    const start = await authorize(app, CLAUDE_AI, challenge);
    expect(start.status).toBe(302);
    const approved = await approveAs(app, new URL(start.headers.location).pathname, owner);
    expect(approved.status).toBe(302);
    const code = new URL(approved.headers.location).searchParams.get("code") as string;
    const tokens = await exchange(app, code, verifier);
    expect(tokens.status).toBe(200);
    expect(tokens.body.refresh_token).toBeString();
    const storedClient = await McpOAuthClient.findOneOrNone({clientId: CLAUDE_AI});
    expect(storedClient).not.toBeNull();

    flag.value = false;
    const again = await authorize(app, CLAUDE_AI, createPkce().challenge);
    const refreshed = await refresh(app, tokens.body.refresh_token);

    expect(again.status).toBe(400);
    expect(again.body).toEqual({error: "invalid_request", error_description: "Unknown client_id"});
    expect(refreshed.status).toBe(401);
    expect(refreshed.body.error).toBe("invalid_client");

    flag.value = true;
    const restored = await refresh(app, tokens.body.refresh_token);
    expect(restored.status).toBe(200);
  });

  it("refuses a stored URL client once its URL leaves the allowlist, even while the switch is on", async () => {
    const owner = await createOwner(app);
    const {challenge, verifier} = createPkce();
    const start = await authorize(app, CLAUDE_AI, challenge);
    const approved = await approveAs(app, new URL(start.headers.location).pathname, owner);
    const code = new URL(approved.headers.location).searchParams.get("code") as string;
    const tokens = await exchange(app, code, verifier);
    expect(tokens.status).toBe(200);
    expect(await McpOAuthClient.findOneOrNone({clientId: CLAUDE_AI})).not.toBeNull();

    const narrowed = buildApp({cimd: {allowedClientIds: []}});
    const again = await authorize(narrowed, CLAUDE_AI, createPkce().challenge);
    const refreshed = await refresh(narrowed, tokens.body.refresh_token);

    expect(again.status).toBe(400);
    expect(again.body).toEqual({error: "invalid_request", error_description: "Unknown client_id"});
    expect(refreshed.status).toBe(401);
    expect(refreshed.body.error).toBe("invalid_client");
    const mcp = await supertest(narrowed)
      .post("/mcp")
      .set("Authorization", `Bearer ${tokens.body.access_token}`)
      .send({id: 1, jsonrpc: "2.0", method: "tools/list"});
    expect(mcp.status).toBe(401);
  });

  it("refuses the authorization-code exchange at the token route while off", async () => {
    const owner = await createOwner(app);
    const {challenge, verifier} = createPkce();
    const start = await authorize(app, CLAUDE_AI, challenge);
    const approved = await approveAs(app, new URL(start.headers.location).pathname, owner);
    const code = new URL(approved.headers.location).searchParams.get("code") as string;
    flag.value = false;

    const res = await exchange(app, code, verifier);

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("invalid_client");
  });

  it("sends a DCR-registered client to the built-in page while on and to consentUrl while off", async () => {
    const registered = await supertest(app)
      .post("/oauth/register")
      .send({client_name: "Claude", redirect_uris: [REDIRECT_URI]});
    expect(registered.status).toBe(201);
    const clientId = registered.body.client_id as string;

    const on = await authorize(app, clientId, createPkce().challenge);
    flag.value = false;
    const off = await authorize(app, clientId, createPkce().challenge);

    expect(on.status).toBe(302);
    expect(on.headers.location).toStartWith(`${ISSUER}/oauth/consent/`);
    expect(off.status).toBe(302);
    expect(off.headers.location).toStartWith(CONSENT_URL);
  });

  it("answers 404 on the built-in consent page while off", async () => {
    const start = await authorize(app, CLAUDE_AI, createPkce().challenge);
    const path = new URL(start.headers.location).pathname;
    const on = await supertest(app).get(path);
    flag.value = false;

    const get = await supertest(app).get(path);

    expect(on.status).toBe(200);
    expect(get.status).toBe(404);
  });

  it("refuses a non-admin with valid credentials on the built-in page", async () => {
    const owner = await createOwner(app, false);
    const start = await authorize(app, CLAUDE_AI, createPkce().challenge);

    const res = await approveAs(app, new URL(start.headers.location).pathname, owner);

    expect(res.status).toBe(400);
    expect(res.headers.location).toBeUndefined();
    expect(res.text).toContain("Only an admin can approve this connection.");
    expect((await McpOAuthAuthorization.findOneOrNone({}))?.status).toBe("pending");
  });

  it("lets an admin with a valid code approve on the built-in page", async () => {
    const owner = await createOwner(app, true);
    const start = await authorize(app, CLAUDE_AI, createPkce().challenge);

    const res = await approveAs(app, new URL(start.headers.location).pathname, owner);

    expect(res.status).toBe(302);
    expect(new URL(res.headers.location).searchParams.get("code")).toBeString();
  });

  it("lets a non-admin approve when consentWhileEnabled.requireAdmin is false", async () => {
    const openApp = buildApp({cimd: {consentWhileEnabled: {requireAdmin: false}}});
    const owner = await createOwner(openApp, false);
    const start = await authorize(openApp, CLAUDE_AI, createPkce().challenge);

    const res = await approveAs(openApp, new URL(start.headers.location).pathname, owner);

    expect(res.status).toBe(302);
  });

  it("keeps the admin requirement when the flag flips during credential checks", async () => {
    // Reads after the first one (the page gate) resolve false, as if a save landed mid-request.
    let armed = false;
    let reads = 0;
    const flipping = async (): Promise<boolean> => {
      if (!armed) {
        return true;
      }
      reads += 1;
      return reads === 1;
    };
    const flipApp = buildApp({cimd: {isEnabled: flipping}});
    const owner = await createOwner(flipApp, false);
    const start = await authorize(flipApp, CLAUDE_AI, createPkce().challenge);
    armed = true;

    const res = await approveAs(flipApp, new URL(start.headers.location).pathname, owner);

    expect(res.status).toBe(400);
    expect(res.text).toContain("Only an admin can approve this connection.");
    expect((await McpOAuthAuthorization.findOneOrNone({}))?.status).toBe("pending");
  });

  it("refuses an already-issued Claude-identity access token on /mcp while off", async () => {
    const owner = await createOwner(app);
    const {challenge, verifier} = createPkce();
    const start = await authorize(app, CLAUDE_AI, challenge);
    const approved = await approveAs(app, new URL(start.headers.location).pathname, owner);
    const code = new URL(approved.headers.location).searchParams.get("code") as string;
    const tokens = await exchange(app, code, verifier);
    const accessToken = tokens.body.access_token as string;
    const postMcp = (): supertest.Test =>
      supertest(app)
        .post("/mcp")
        .set("accept", "application/json, text/event-stream")
        .set("Authorization", `Bearer ${accessToken}`)
        .send({id: 1, jsonrpc: "2.0", method: "tools/list", params: {}});

    const before = await postMcp();
    flag.value = false;
    const during = await postMcp();
    flag.value = true;
    const after = await postMcp();

    expect(before.status).toBe(200);
    expect(during.status).toBe(401);
    expect(after.status).toBe(200);
  });

  it("refuses the JSON approve route while on, as builtin mode does", async () => {
    const owner = await createOwner(app);
    const sessionApp = new TerrenoApp({
      mcpOAuth: {
        allowedRedirectHosts: ["claude.ai"],
        clientIdMetadataDocuments: {
          allowedClientIds: [CLAUDE_AI],
          fetch: async () => new Response(JSON.stringify(claudeDocument), {status: 200}),
          isEnabled,
        },
        consentUrl: CONSENT_URL,
        enabled: true,
        issuer: ISSUER,
      } as McpOAuthOptions,
      skipListen: true,
      userModel: securityUserModel,
    })
      .addMiddleware(async (req, _res, next) => {
        if (req.path.startsWith("/oauth/authorize/")) {
          req.user = (await SecurityUser.findOne({
            email: owner.email,
          })) as unknown as typeof req.user;
        }
        next();
      })
      .register(new BetterAuthApp({config: testBetterAuthConfig(), userModel: securityUserModel}))
      .register(noteRouter())
      .build();
    const start = await authorize(sessionApp, CLAUDE_AI, createPkce().challenge);
    const requestId = new URL(start.headers.location).pathname.split("/").pop() as string;

    const res = await supertest(sessionApp).post(`/oauth/authorize/${requestId}/approve`);

    expect(res.status).toBe(403);
    expect(res.body.title).toBe("Approve on the built-in consent page");
    expect((await McpOAuthAuthorization.findOneOrNone({requestId}))?.status).toBe("pending");
  });

  it("throws at build when isEnabled is given without twoFactor", () => {
    expect(() => buildApp({twoFactor: false})).toThrow(
      "mcpOAuth.clientIdMetadataDocuments.isEnabled needs Better Auth with twoFactor"
    );
  });

  it("throws at build when isEnabled is given without Better Auth", () => {
    expect(() => buildApp({betterAuth: false})).toThrow(
      "mcpOAuth.clientIdMetadataDocuments.isEnabled needs Better Auth with twoFactor"
    );
  });

  it("treats a throwing isEnabled as off and logs one error line", async () => {
    throwing = true;
    const errorSpy = spyOn(logger, "error").mockImplementation(() => logger);
    try {
      const res = await supertest(app).get("/.well-known/oauth-authorization-server");

      expect(res.status).toBe(200);
      expect(res.body.client_id_metadata_document_supported).toBeUndefined();
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("refuses a URL client_id at authorize when isEnabled throws", async () => {
    throwing = true;
    const errorSpy = spyOn(logger, "error").mockImplementation(() => logger);
    try {
      const res = await authorize(app, CLAUDE_AI, createPkce().challenge);

      expect(res.status).toBe(400);
      expect(res.body.error_description).toBe("Unknown client_id");
    } finally {
      errorSpy.mockRestore();
    }
  });
});
