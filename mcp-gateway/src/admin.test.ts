import {beforeEach, describe, expect, it} from "bun:test";
import {McpOAuthClient, McpServiceToken, TerrenoApp, type TerrenoUserModel} from "@terreno/api";
import {authAsUser, setupDb, UserModel} from "@terreno/api/testing";
import mongoose from "mongoose";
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
  grants,
  issuer,
  userModel: UserModel as unknown as TerrenoUserModel,
});
const catalog = Array.isArray(gateway.settings.mcpOAuth.grants)
  ? gateway.settings.mcpOAuth.grants
  : [];
const [logsScope, issuesScope] = catalog.map((grant) => grant.scope);
const PolicyModel = mongoose.model("McpGatewayPolicy");

describe("managed gateway policy", () => {
  let admin: TestAgent;
  let notAdmin: TestAgent;
  let adminId: string;
  let otherId: string;
  let tokenId: string;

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
    await McpServiceToken.deleteMany({});
    await McpOAuthClient.create({
      clientId: "app",
      clientName: "App",
      grantTypes: ["authorization_code"],
      redirectUris: ["https://app.example/cb"],
    });
    const issued = await McpServiceToken.issueFor({_id: users[1]._id}, {name: "Machine"});
    tokenId = String(issued.mcpServiceToken._id);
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
    expect(res.body.data.ownerIds).toEqual([]);
    expect(res.body.data.catalog).toHaveLength(2);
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

  it("grants a service token its limited scopes", async () => {
    const res = await save(policy(0, {machines: [{clientId: tokenId, scopes: [issuesScope]}]}));
    expect(res.status).toBe(200);
    const tools = await gateway.settings.mcpToolProvider({
      credential: "mcp-service-token",
      serviceTokenId: tokenId,
      user: {_id: adminId, admin: false, id: adminId},
    });
    expect(tools.map((tool) => tool.name)).toEqual(["issues"]);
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
    const otherScope = Array.isArray(other.settings.mcpOAuth.grants)
      ? other.settings.mcpOAuth.grants[0].scope
      : "";
    expect(
      await other.settings.mcpOAuth.consent?.scopesFor?.({clientId: "app", userId: adminId})
    ).toEqual([]);
    expect(otherScope).toBeTruthy();
  });
});
