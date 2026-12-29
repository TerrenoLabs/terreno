import assert from "node:assert/strict";
import type {AddressInfo} from "node:net";
import {Client, StreamableHTTPClientTransport} from "@modelcontextprotocol/client";
import {createMcpHandler, McpServer} from "@modelcontextprotocol/server";
import {McpOAuthToken, mountMCPServer, resolveMcpOAuthOption} from "@terreno/api";
import {smokeMongoUri, stopSmokeMongo} from "@terreno/test";
import express from "express";
import mongoose from "mongoose";
import {z} from "zod";
import {createMcpGateway, discoverGatewayGrants} from "../dist/index.js";

// Two upstreams expose the same private tool name with different credentials, so a regression
// that shares one destination or credential between projects shows up as a wrong or missing record.
const calls: Record<string, string[]> = {issues: [], logs: []};
const startUpstream = (name: string): ReturnType<typeof Bun.serve> => {
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({name, version: "1"});
      server.registerTool(
        "search",
        {inputSchema: z.strictObject({query: z.string()})},
        async ({query}) => {
          calls[name].push(query);
          return {content: [{text: `found in ${name}`, type: "text"}]};
        }
      );
      server.registerTool(
        "rename",
        {inputSchema: z.strictObject({title: z.string()})},
        async ({title}) => {
          calls[name].push(title);
          return {content: [{text: "updated", type: "text"}]};
        }
      );
      return server;
    },
    {legacy: "stateless"}
  );
  return Bun.serve({
    fetch: async (request) => {
      if (request.headers.get("authorization") !== `Bearer ${name}-token`) {
        return new Response(null, {status: 401});
      }
      return handler.fetch(request);
    },
    hostname: "127.0.0.1",
    port: 0,
  });
};
const upstreams = {issues: startUpstream("issues"), logs: startUpstream("logs")};
const app = express();
app.use(express.json());
const listener = app.listen(0, "127.0.0.1");
const clients: Client[] = [];
try {
  await mongoose.connect(await smokeMongoUri({databaseName: "gatewaySmoke"}));
  const users = mongoose.model("GatewayUser", new mongoose.Schema({admin: Boolean}));
  const owner = await users.create({admin: false});
  const issuer = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  const all = await discoverGatewayGrants({
    bearer: () => "issues-token",
    prefix: "project_",
    readOnlyTools: ["search"],
    url: upstreams.issues.url.href,
  });
  const settings = createMcpGateway({
    auth: {
      apps: [
        {clientId: "same-client", scopes: ["logs.read", "issues.read", ...all.map((g) => g.scope)]},
      ],
      ownerIds: [owner.id],
    },
    consentUrl: `${issuer}/consent`,
    grants: [
      ...all,
      ...["logs", "issues"].map((name) => ({
        label: name,
        scope: `${name}.read`,
        tools: [
          {
            description: "Search",
            input: {query: z.string()},
            name,
            upstream: {
              bearer: () => `${name}-token`,
              tool: "search",
              url: upstreams[name as "issues" | "logs"].url.href,
            },
          },
        ],
      })),
    ],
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
  const call = async (client: Client, name: string, args: Record<string, string>) =>
    client.callTool({arguments: args, name});
  const denied = async (client: Client, name: string, args: Record<string, string>) => {
    const result = await call(client, name, args).catch(() => ({isError: true}));
    assert.equal(result.isError, true);
  };
  await denied(issues.client, "logs", {query: "denied"});
  await denied(logs.client, "issues", {query: "denied"});
  await denied(logs.client, "unknown", {query: "denied"});
  await denied(logs.client, "logs", {project: "other", query: "invalid"});
  assert.deepEqual(calls, {issues: [], logs: []});
  assert.deepEqual((await call(logs.client, "logs", {query: "a"})).content, [
    {text: "found in logs", type: "text"},
  ]);
  assert.deepEqual((await call(issues.client, "issues", {query: "b"})).content, [
    {text: "found in issues", type: "text"},
  ]);
  assert.deepEqual(calls, {issues: ["b"], logs: ["a"]});
  await McpOAuthToken.revokeFamily(logs.family);
  await denied(logs.client, "logs", {query: "revoked"});
  assert.deepEqual(calls, {issues: ["b"], logs: ["a"]});
  assert.deepEqual(await list(issues.client), ["issues"]);
  const writer = await connect("tool.project_rename");
  assert.deepEqual(await list(writer.client), ["project_rename"]);
  await denied(issues.client, "project_rename", {title: "forbidden"});
  await denied(writer.client, "project_rename", {query: "bad"});
  assert.deepEqual(calls.issues, ["b"]);
  assert.deepEqual((await call(writer.client, "project_rename", {title: "changed"})).content, [
    {text: "updated", type: "text"},
  ]);
  await McpOAuthToken.revokeFamily(writer.family);
  await denied(writer.client, "project_rename", {title: "revoked"});
  assert.deepEqual(calls.issues, ["b", "changed"]);
  console.info(
    "Gateway isolated two OAuth grants, proxied each search to its own upstream and enforced revocation."
  );
} finally {
  await Promise.allSettled(clients.map((client) => client.close()));
  listener.close();
  upstreams.issues.stop(true);
  upstreams.logs.stop(true);
  await mongoose.disconnect();
  await stopSmokeMongo();
}
