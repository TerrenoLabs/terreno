import assert from "node:assert/strict";
import type {AddressInfo} from "node:net";
import {Client, StreamableHTTPClientTransport} from "@modelcontextprotocol/client";
import {createMcpHandler, McpServer} from "@modelcontextprotocol/server";
import {McpOAuthToken, mountMCPServer, resolveMcpOAuthOption} from "@terreno/api";
import {smokeMongoUri, stopSmokeMongo} from "@terreno/test";
import express from "express";
import mongoose from "mongoose";
import {z} from "zod";
import {createMcpGateway} from "../dist/index.js";

const calls: string[] = [];
const handler = createMcpHandler(
  () => {
    const server = new McpServer({name: "private", version: "1"});
    server.registerTool(
      "query_logs",
      {inputSchema: z.strictObject({query: z.string()})},
      async ({query}) => {
        calls.push(query);
        return {content: [{text: "found", type: "text"}]};
      }
    );
    return server;
  },
  {legacy: "stateless"}
);
const upstream = Bun.serve({
  fetch: async (request) => {
    if (request.headers.get("authorization") !== "Bearer private-token") {
      return new Response(null, {status: 401});
    }
    return handler.fetch(request);
  },
  hostname: "127.0.0.1",
  port: 0,
});
const app = express();
app.use(express.json());
const listener = app.listen(0, "127.0.0.1");
const clients: Client[] = [];
try {
  await mongoose.connect(await smokeMongoUri({databaseName: "gatewaySmoke"}));
  const users = mongoose.model("GatewayUser", new mongoose.Schema({admin: Boolean}));
  const owner = await users.create({admin: false});
  const issuer = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  const settings = createMcpGateway({
    auth: {
      apps: [{clientId: "same-client", scopes: ["logs.read", "issues.read"]}],
      ownerIds: [owner.id],
    },
    consentUrl: `${issuer}/consent`,
    grants: ["logs", "issues"].map((name) => ({
      label: name,
      scope: `${name}.read`,
      tools: [
        {
          description: "Search",
          input: {query: z.string()},
          name,
          upstream: {bearer: () => "private-token", tool: `query_${name}`, url: upstream.url.href},
        },
      ],
    })),
    issuer,
  });
  mountMCPServer(app, {
    mcpOAuth: resolveMcpOAuthOption(settings.mcpOAuth),
    toolProvider: settings.mcpToolProvider,
    userModel: users,
  });
  const connect = async (scope: string) => {
    const {accessToken, mcpOAuthToken} = await McpOAuthToken.issue({
      accessTokenTtlSeconds: 60,
      clientId: "same-client",
      refreshTokenTtlSeconds: 300,
      resource: `${issuer}/mcp`,
      scope: (
        await settings.mcpOAuth.consent?.scopesFor?.({clientId: "same-client", userId: owner.id})
      )?.find((s) => s.startsWith(`${scope}.`)),
      userId: owner._id,
    });
    const client = new Client({name: "smoke", version: "1"});
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", issuer), {
        requestInit: {headers: {authorization: `Bearer ${accessToken}`}},
      })
    );
    return {client, family: mcpOAuthToken.familyId};
  };
  const logs = await connect("logs.read");
  const issues = await connect("issues.read");
  const list = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name);
  assert.deepEqual(await list(logs.client), ["logs"]);
  assert.deepEqual(await list(issues.client), ["issues"]);
  const call = async (client: Client, args: Record<string, string>) =>
    client.callTool({arguments: args, name: "logs"});
  const denied = async (client: Client, args: Record<string, string>) => {
    const result = await call(client, args).catch(() => ({isError: true}));
    assert.equal(result.isError, true);
  };
  await denied(issues.client, {query: "denied"});
  await denied(logs.client, {project: "other", query: "invalid"});
  assert.deepEqual(calls, []);
  assert.deepEqual((await call(logs.client, {query: "allowed"})).content, [
    {text: "found", type: "text"},
  ]);
  assert.deepEqual(calls, ["allowed"]);
  await McpOAuthToken.revokeFamily(logs.family);
  await denied(logs.client, {query: "revoked"});
  assert.deepEqual(calls, ["allowed"]);
  assert.deepEqual(await list(issues.client), ["issues"]);
  console.info("Gateway isolated two OAuth grants, proxied one search and enforced revocation.");
} finally {
  await Promise.allSettled(clients.map((client) => client.close()));
  listener.close();
  upstream.stop(true);
  await mongoose.disconnect();
  await stopSmokeMongo();
}
