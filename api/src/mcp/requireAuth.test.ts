import {beforeEach, describe, expect, it} from "bun:test";
import type express from "express";
import mongoose, {model, Schema} from "mongoose";
import supertest from "supertest";

import {modelRouter} from "../api";
import type {UserModel as UserModelType} from "../auth";
import {McpOAuthToken} from "../models/mcpOAuthToken";
import {McpServiceToken} from "../models/mcpServiceToken";
import {Permissions} from "../permissions";
import {TerrenoApp} from "../terrenoApp";
import {setupDb, UserModel} from "../tests";
import type {McpOAuthOptions} from "./oauthMetadata";
import {clearMCPRegistry} from "./registry";

const typedUserModel = UserModel as unknown as UserModelType;

const ISSUER = "https://api.example.com";
const RESOURCE_METADATA_URL = `${ISSUER}/.well-known/oauth-protected-resource/mcp`;

const oauthOptions: McpOAuthOptions = {
  allowedRedirectHosts: ["claude.ai"],
  consentUrl: "https://app.example.com/oauth/consent",
  dynamicClientRegistration: true,
  enabled: true,
  issuer: ISSUER,
};

const noteSchema = new Schema({title: {description: "Note title", type: String}});
const RequireAuthNote =
  (mongoose.models.RequireAuthNote as mongoose.Model<{title?: string}> | undefined) ??
  model<{title?: string}>("RequireAuthNote", noteSchema);

const noteRouter = () =>
  modelRouter("/require-auth-notes", RequireAuthNote, {
    collectionActions: {
      ping: {
        handler: async () => ({pong: true}),
        mcp: {name: "require_auth_ping"},
        method: "GET",
        permissions: [Permissions.IsAuthenticated],
      },
    },
    permissions: {create: [], delete: [], list: [], read: [], update: []},
  });

const buildApp = ({
  mcpOAuth,
  mcpRequireAuth,
}: {
  mcpOAuth?: McpOAuthOptions;
  mcpRequireAuth?: boolean;
}): express.Application =>
  new TerrenoApp({
    mcpOAuth,
    mcpRequireAuth,
    mcpServiceTokens: true,
    skipListen: true,
    userModel: typedUserModel,
  })
    .register(noteRouter())
    .build();

const postMcp = (app: express.Application, authorization?: string): supertest.Test => {
  const request = supertest(app).post("/mcp").set("accept", "application/json, text/event-stream");
  if (authorization) {
    request.set("Authorization", authorization);
  }
  return request.send({id: 1, jsonrpc: "2.0", method: "tools/list", params: {}});
};

describe("mcpRequireAuth", () => {
  let user: mongoose.Document;

  beforeEach(async () => {
    const [, notAdmin] = await setupDb();
    user = notAdmin as unknown as mongoose.Document;
    await Promise.all([McpOAuthToken.deleteMany({}), McpServiceToken.collection.deleteMany({})]);
    clearMCPRegistry();
  });

  it("answers 401 'Authentication required' with no challenge when OAuth is off", async () => {
    const res = await postMcp(buildApp({mcpRequireAuth: true}));

    expect(res.status).toBe(401);
    expect(res.body.title).toBe("Authentication required");
    expect(res.headers["www-authenticate"]).toBeUndefined();
  });

  it("lets a valid service token through and lists the tool", async () => {
    const app = buildApp({mcpRequireAuth: true});
    const {token} = await McpServiceToken.issueFor(user as never, {name: "Agent"});

    const res = await postMcp(app, `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.text).toContain("require_auth_ping");
  });

  it("rejects a bogus mcp_ bearer with 401", async () => {
    const res = await postMcp(buildApp({mcpRequireAuth: true}), "Bearer mcp_bogus");

    expect(res.status).toBe(401);
  });

  it("requires a credential by default in production", async () => {
    const original = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      expect((await postMcp(buildApp({}))).status).toBe(401);
    } finally {
      if (original === undefined) {
        Reflect.deleteProperty(process.env, "NODE_ENV");
      } else {
        process.env.NODE_ENV = original;
      }
    }
  });

  it("keeps anonymous catalog access by default outside production", async () => {
    const res = await postMcp(buildApp({}));

    expect(res.status).toBe(200);
  });

  it("keeps anonymous access when mcpRequireAuth is false", async () => {
    const res = await postMcp(buildApp({mcpRequireAuth: false}));

    expect(res.status).toBe(200);
  });

  it("sends the OAuth challenge when OAuth is on and there is no credential", async () => {
    const res = await postMcp(buildApp({mcpOAuth: oauthOptions, mcpRequireAuth: true}));

    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toStartWith("Bearer resource_metadata=");
    expect(res.headers["www-authenticate"]).toBe(
      `Bearer resource_metadata="${RESOURCE_METADATA_URL}"`
    );
  });
});
