import {beforeEach, describe, expect, it} from "bun:test";
import type express from "express";
import supertest from "supertest";
import {z} from "zod";

import type {UserModel as UserModelType} from "../auth";
import {TerrenoApp} from "../terrenoApp";
import {setupDb, UserModel} from "../tests";
import type {McpOAuthOptions} from "./oauthMetadata";
import {clearMCPRegistry, registerMCPTool} from "./registry";
import type {McpServerAppOption} from "./server";

const typedUserModel = UserModel as unknown as UserModelType;

const oauthOptions: McpOAuthOptions = {
  allowedRedirectHosts: ["claude.ai"],
  consentUrl: "https://app.example.com/oauth/consent",
  enabled: true,
  issuer: "https://api.example.com",
};

const buildApp = ({
  mcpOAuth,
  mcpServer,
}: {
  mcpOAuth?: McpOAuthOptions;
  mcpServer?: McpServerAppOption;
}): express.Application =>
  new TerrenoApp({
    mcpOAuth,
    mcpRequireAuth: false,
    mcpServer,
    skipListen: true,
    userModel: typedUserModel,
  }).build();

interface ServerInfo {
  name: string;
  title?: string;
  version: string;
}

/** Send `initialize` and read `serverInfo` from a JSON or SSE response. */
const initializeServerInfo = async (app: express.Application): Promise<ServerInfo> => {
  const res = await supertest(app)
    .post("/mcp")
    .set("accept", "application/json, text/event-stream")
    .send({
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: {name: "test-client", version: "1.0.0"},
        protocolVersion: "2025-06-18",
      },
    });
  expect(res.status).toBe(200);
  const dataLine = res.text.split("\n").find((line) => line.startsWith("data:"));
  const message = JSON.parse(dataLine ? dataLine.slice("data:".length) : res.text);
  return message.result.serverInfo as ServerInfo;
};

describe("mcpServer option", () => {
  beforeEach(async () => {
    await setupDb();
    clearMCPRegistry();
    registerMCPTool({
      description: "Ping",
      handler: async () => ({content: [{text: "pong", type: "text"}]}),
      name: "server_name_ping",
      zodSchema: z.object({}).strict(),
    });
  });

  it("keeps the default serverInfo name with no title when unset", async () => {
    const serverInfo = await initializeServerInfo(buildApp({}));

    expect(serverInfo.name).toBe("terreno-api-mcp");
    expect(serverInfo).not.toHaveProperty("title");
  });

  it("sends name and title as serverInfo", async () => {
    const app = buildApp({mcpServer: {name: "wrist-workout", title: "WristWorkout"}});

    expect(await initializeServerInfo(app)).toMatchObject({
      name: "wrist-workout",
      title: "WristWorkout",
    });
  });

  it("sends only name when title is unset", async () => {
    const serverInfo = await initializeServerInfo(buildApp({mcpServer: {name: "wrist-workout"}}));

    expect(serverInfo.name).toBe("wrist-workout");
    expect(serverInfo).not.toHaveProperty("title");
  });

  it("omits resource_name from the protected-resource metadata when unset", async () => {
    const res = await supertest(buildApp({mcpOAuth: oauthOptions})).get(
      "/.well-known/oauth-protected-resource/mcp"
    );

    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty("resource_name");
  });

  it("serves title as resource_name at both well-known paths", async () => {
    const app = buildApp({
      mcpOAuth: oauthOptions,
      mcpServer: {name: "wrist-workout", title: "WristWorkout"},
    });

    const root = await supertest(app).get("/.well-known/oauth-protected-resource");
    const suffixed = await supertest(app).get("/.well-known/oauth-protected-resource/mcp");
    expect(root.body.resource_name).toBe("WristWorkout");
    expect(suffixed.body.resource_name).toBe("WristWorkout");
  });

  it("falls back to name for resource_name when title is unset", async () => {
    const app = buildApp({mcpOAuth: oauthOptions, mcpServer: {name: "wrist-workout"}});

    const res = await supertest(app).get("/.well-known/oauth-protected-resource/mcp");
    expect(res.body.resource_name).toBe("wrist-workout");
  });

  it("throws at boot on an empty name", () => {
    expect(() => buildApp({mcpServer: {name: " "}})).toThrow(
      "mcpServer.name must be a non-empty string"
    );
  });

  it("throws at boot on an empty title", () => {
    expect(() => buildApp({mcpServer: {name: "notes", title: " "}})).toThrow(
      "mcpServer.title must be a non-empty string when set"
    );
  });
});
