import {beforeEach, describe, expect, it} from "bun:test";
import {McpOAuthClient, McpServiceToken, TerrenoApp, type TerrenoUserModel} from "@terreno/api";
import {authAsUser, setupDb, UserModel} from "@terreno/api/testing";
import mongoose from "mongoose";
import supertest from "supertest";
import type TestAgent from "supertest/lib/agent";
import {z} from "zod";
import {createManagedGateway} from "./admin";

const issuer = "https://gateway.example";
const grants = ["logs", "issues"].map((scope) => ({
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
}));
const gateway = createManagedGateway({
  consentUrl: `${issuer}/consent`,
  grants: [{label: "Search", scope: "search", tools: grants.flatMap((grant) => grant.tools)}],
  issuer,
  userModel: UserModel as unknown as TerrenoUserModel,
});
const grantList = (value: unknown): {scope: string}[] =>
  typeof value === "function" ? value() : Array.isArray(value) ? value : [];
const catalog = grantList(gateway.settings.mcpOAuth.grants);
const [logsScope, issuesScope] = catalog.map((grant) => grant.scope);
const PolicyModel = mongoose.model("McpGatewayPolicy");

describe("managed gateway policy", () => {
  let admin: TestAgent;
  let notAdmin: TestAgent;
  let adminId: string;
  let otherId: string;
  let tokenId: string;
  let serviceToken: string;

  const save = (body: object) => admin.post("/mcp-gateway/savePolicy").send(body);
  const policy = (revision: number, extra: object = {}) => ({
    apps: [{clientId: "app", scopes: [logsScope]}],
    enabledScopes: [logsScope, issuesScope],
    machines: [],
    ownerIds: [adminId],
    revision,
    ...extra,
  });
  const identity = (userId: string) => ({
    credential: "oauth" as const,
    oauthClientId: "app",
    oauthFamilyId: "family",
    oauthHasRefreshToken: true,
    oauthResource: `${issuer}/mcp`,
    scopes: [logsScope, issuesScope],
    user: {_id: userId, admin: false, id: userId},
  });
  const toolNames = async (userId: string): Promise<string[]> =>
    (await gateway.settings.mcpToolProvider(identity(userId))).map((tool) => tool.name);

  beforeEach(async () => {
    const users = await setupDb();
    adminId = String(users[0]._id);
    otherId = String(users[1]._id);
    await PolicyModel.deleteMany({});
    await McpOAuthClient.deleteMany({});
    await McpServiceToken.collection.deleteMany({});
    await McpOAuthClient.create({
      clientId: "app",
      clientName: "App",
      grantTypes: ["authorization_code"],
      redirectUris: ["https://app.example/cb"],
    });
    const issued = await McpServiceToken.issueFor({_id: users[1]._id}, {name: "Machine"});
    tokenId = String(issued.mcpServiceToken._id);
    serviceToken = issued.token;
    const app = new TerrenoApp({
      skipListen: true,
      userModel: UserModel as unknown as TerrenoUserModel,
    })
      .register(gateway.router)
      .build();
    admin = await authAsUser(app, "admin");
    notAdmin = await authAsUser(app, "notAdmin");
  });

  it("starts empty at revision 0 and refuses non-admins", async () => {
    const res = await admin.get("/mcp-gateway/policy");
    expect(res.status).toBe(200);
    expect(res.body.data.revision).toBe(0);
    expect(res.body.data.tokens).toEqual([{name: "Machine", tokenId, userId: otherId}]);
    expect(res.body.data.ownerIds).toEqual([]);
    expect(res.body.data.catalog).toMatchObject([
      {endpoint: "https://private.example/mcp", key: "search.logs", tools: ["logs"]},
      {endpoint: "https://private.example/mcp", key: "search.issues", tools: ["issues"]},
    ]);
    expect([401, 403, 405]).toContain((await notAdmin.get("/mcp-gateway/policy")).status);
    expect([401, 403, 405]).toContain(
      (await notAdmin.post("/mcp-gateway/savePolicy").send(policy(0))).status
    );
  });

  it("saves revision 0 to 1 and gates tools by owner and enabled scope", async () => {
    const res = await save(policy(0, {ownerIds: [adminId, otherId]}));
    expect(res.status).toBe(200);
    expect(res.body.data.revision).toBe(1);
    expect(res.body.data.ownerIds).toEqual([adminId, otherId]);
    expect(await toolNames(adminId)).toEqual(["logs"]);
    expect(await toolNames(otherId)).toEqual(["logs"]);
    expect(await toolNames("ffffffffffffffffffffffff")).toEqual([]);
  });

  it("returns a conflict for a stale save and keeps the stored policy", async () => {
    expect((await save(policy(0))).status).toBe(200);
    const stale = await save(policy(0, {ownerIds: [adminId, otherId]}));
    expect(stale.status).toBe(409);
    expect((await admin.get("/mcp-gateway/policy")).body.data.ownerIds).toEqual([adminId]);
    expect((await save(policy(5))).status).toBe(409);
    expect((await save(policy(1))).body.data.revision).toBe(2);
  });

  it("removing an owner or disabling a scope removes tools immediately", async () => {
    await save(policy(0, {ownerIds: [adminId, otherId]}));
    await save(policy(1, {ownerIds: [adminId]}));
    expect(await toolNames(otherId)).toEqual([]);
    await save(policy(2, {enabledScopes: []}));
    expect(await toolNames(adminId)).toEqual([]);
  });

  it("rejects unknown owners, apps, scopes and service tokens", async () => {
    const cases = [
      policy(0, {ownerIds: ["ffffffffffffffffffffffff"]}),
      policy(0, {ownerIds: [adminId, adminId]}),
      policy(0, {apps: [{clientId: "nope", scopes: [logsScope]}]}),
      policy(0, {apps: [{clientId: "app", scopes: ["unknown"]}]}),
      policy(0, {
        apps: [
          {clientId: "app", scopes: []},
          {clientId: "app", scopes: []},
        ],
      }),
      policy(0, {enabledScopes: ["unknown"]}),
      policy(0, {machines: [{clientId: "nope", scopes: [logsScope]}]}),
      policy(0, {machines: [{clientId: tokenId, scopes: ["unknown"]}]}),
      policy(0, {
        machines: [
          {clientId: tokenId, scopes: []},
          {clientId: tokenId, scopes: []},
        ],
      }),
      policy(0, {extra: true}),
    ];
    for (const body of cases) {
      expect((await save(body)).status).toBe(400);
    }
    expect((await admin.get("/mcp-gateway/policy")).body.data.revision).toBe(0);
  });

  it("limits a real service token by its owner's eligibility and the current policy", async () => {
    const mcp = await new TerrenoApp({
      ...gateway.settings,
      mcpServiceTokens: {enabled: true, publicMcpUrl: `${issuer}/mcp`},
      skipListen: true,
      userModel: UserModel as unknown as TerrenoUserModel,
    })
      .register(gateway.router)
      .build();
    const listed = async (): Promise<string[]> => {
      const res = await supertest(mcp)
        .post("/mcp")
        .set("authorization", `Bearer ${serviceToken}`)
        .set("accept", "application/json, text/event-stream")
        .send({id: 1, jsonrpc: "2.0", method: "tools/list", params: {}});
      expect(res.status).toBe(200);
      const text = res.text.includes("data:") ? res.text.split("data:")[1] : res.text;
      return (JSON.parse(text).result.tools as {name: string}[]).map((tool) => tool.name).sort();
    };
    const grant = {machines: [{clientId: tokenId, scopes: [issuesScope]}]};
    // The token's owner is not a permitted owner, so an explicit grant exposes nothing.
    expect((await save(policy(0, grant))).status).toBe(200);
    expect(await listed()).toEqual([]);
    expect((await save(policy(1, {...grant, ownerIds: [adminId, otherId]}))).status).toBe(200);
    expect(await listed()).toEqual(["issues"]);
    expect((await save(policy(2, {machines: [], ownerIds: [adminId, otherId]}))).status).toBe(200);
    expect(await listed()).toEqual([]);
  });

  it("lists and accepts only public OAuth clients", async () => {
    await McpOAuthClient.create({
      clientId: "confidential",
      clientName: "Confidential",
      grantTypes: ["authorization_code"],
      redirectUris: ["https://app.example/cb"],
      tokenEndpointAuthMethod: "client_secret_basic",
    });
    await McpOAuthClient.create({
      clientId: "explicit-public",
      clientName: "Explicit public",
      grantTypes: ["authorization_code"],
      redirectUris: ["https://app.example/cb"],
      tokenEndpointAuthMethod: "none",
    });
    const ids = (await admin.get("/mcp-gateway/policy")).body.data.clients.map(
      (client: {clientId: string}) => client.clientId
    );
    expect(ids.sort()).toEqual(["app", "explicit-public"]);
    const rejected = await save(
      policy(0, {apps: [{clientId: "confidential", scopes: [logsScope]}]})
    );
    expect(rejected.status).toBe(400);
  });

  it.each(["disabled", "deleted"])(
    "excludes %s owners from access and subsequent admin saves",
    async (field) => {
      await save(policy(0, {ownerIds: [adminId, otherId]}));
      expect(await toolNames(otherId)).toEqual(["logs"]);
      // The test user schema lacks the optional soft-delete plugin.
      await UserModel.collection.updateOne(
        {_id: new mongoose.Types.ObjectId(otherId)},
        {$set: {[field]: true}}
      );
      expect(await toolNames(otherId)).toEqual([]);
      expect((await save(policy(1, {ownerIds: [adminId, otherId]}))).status).toBe(400);
      const {body} = await admin.get("/mcp-gateway/policy");
      expect(body.data.ownerIds).toEqual([adminId]);
      expect((await save(policy(body.data.revision, {ownerIds: body.data.ownerIds}))).status).toBe(
        200
      );
    }
  );

  it("registers a policy model that satisfies the strict-model rules", () => {
    const {schema} = PolicyModel;
    expect(schema.get("strict")).toBe("throw");
    expect(schema.get("toJSON")?.virtuals).toBe(true);
    expect(schema.get("toObject")?.virtuals).toBe(true);
  });

  it("drops grants for removed clients when reading", async () => {
    await save(policy(0));
    await McpOAuthClient.deleteMany({});
    const res = await admin.get("/mcp-gateway/policy");
    expect(res.body.data.apps).toEqual([]);
  });

  it("isolates policies by issuer origin", async () => {
    await save(policy(0));
    const other = createManagedGateway({
      consentUrl: "https://other.example/consent",
      grants,
      issuer: "https://other.example",
      userModel: UserModel as unknown as TerrenoUserModel,
    });
    const otherScope = grantList(other.settings.mcpOAuth.grants)[0]?.scope ?? "";
    expect(
      await other.settings.mcpOAuth.consent?.scopesFor?.({clientId: "app", userId: adminId})
    ).toEqual([]);
    expect(otherScope).toBeTruthy();
  });
});
