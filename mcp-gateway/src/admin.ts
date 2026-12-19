import {
  APIError,
  McpOAuthClient,
  McpServiceToken,
  modelRouter,
  Permissions,
  type TerrenoUserModel,
  z,
} from "@terreno/api";
import mongoose from "mongoose";
import {createMcpGateway, type GatewayOptions} from "./index";

const appSchema = z.object({clientId: z.string().min(1), scopes: z.array(z.string())}).strict();
const policySchema = z
  .object({
    apps: z.array(appSchema).max(500),
    enabledScopes: z.array(z.string()),
    machines: z.array(appSchema).max(500),
    ownerIds: z.array(z.string().regex(/^[a-f0-9]{24}$/)).max(100),
    revision: z.number().int().nonnegative(),
  })
  .strict();
const grantEntry = {
  _id: false,
  clientId: {description: "OAuth client ID or service token ID", required: true, type: String},
  scopes: {description: "Upstream connection scopes the client may use", type: [String]},
};
const schema = new mongoose.Schema(
  {
    _id: {description: "Issuer origin that owns this policy", type: String},
    apps: {description: "OAuth client scope limits", type: [grantEntry]},
    enabledScopes: {description: "Enabled upstream connections", type: [String]},
    machines: {description: "Service token scope limits", type: [grantEntry]},
    ownerIds: {description: "User IDs permitted to approve connections", type: [String]},
    revision: {description: "Optimistic lock for the gateway policy", required: true, type: Number},
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}, versionKey: false}
);

export const createManagedGateway = ({
  userModel,
  ...options
}: Omit<GatewayOptions, "auth"> & {userModel: TerrenoUserModel}) => {
  const Policy = mongoose.model("McpGatewayPolicy", schema);
  const id = new URL(options.issuer).origin;
  // distinct does not run the find middleware installed by isDeletedPlugin.
  const activeOwners = (ids: string[]) => ({
    _id: {$in: ids},
    deleted: {$ne: true},
    disabled: {$ne: true},
  });
  const load = async () => {
    // The policy is a single row keyed by issuer, so findById cannot match more than one document.
    const row = await Policy.findById(id).lean();
    const owners = row?.ownerIds ?? [];
    const activeIds = owners.length ? await userModel.distinct("_id", activeOwners(owners)) : [];
    const active = new Set(activeIds.map(String));
    return {
      apps: row?.apps ?? [],
      enabledScopes: row?.enabledScopes ?? [],
      machines: row?.machines ?? [],
      ownerIds: owners.filter((owner) => active.has(owner)),
      revision: row?.revision ?? 0,
    };
  };
  const allowed = async (
    userId: string,
    clientId: string,
    mode: "apps" | "machines"
  ): Promise<string[]> => {
    const policy = await load();
    if (!policy.ownerIds.includes(userId)) {
      return [];
    }
    const selected = policy[mode].find((entry) => entry.clientId === clientId)?.scopes ?? [];
    return catalog
      .filter((item) => policy.enabledScopes.includes(item.scope) && selected.includes(item.scope))
      .map((item) => item.key);
  };
  // Each checkbox must control exactly one tool, even for a curated bundle.
  // Preserve existing wire scopes for discovery and other single-tool grants.
  const toolGrants = options.grants.flatMap((grant) =>
    grant.tools.length <= 1
      ? [grant]
      : grant.tools.map((tool) => ({
          ...grant,
          label: `${grant.label} · ${tool.name}`,
          scope: `${grant.scope}.${tool.name}`,
          tools: [tool],
        }))
  );
  const settings = createMcpGateway({
    ...options,
    auth: {
      scopesForApp: ({userId, clientId}) => allowed(userId, clientId, "apps"),
      scopesForServiceToken: ({userId, serviceTokenId}) =>
        allowed(userId, serviceTokenId, "machines"),
    },
    grants: toolGrants,
  });
  const grants = settings.mcpOAuth.grants;
  if (!Array.isArray(grants)) {
    throw new Error("Gateway grants are missing");
  }
  const catalog = grants.map((grant, i) => ({
    ...grant,
    endpoint: new URL(toolGrants[i].tools[0].upstream.url).href,
    key: toolGrants[i].scope,
    targets: toolGrants[i].tools.map((tool) => new URL(tool.upstream.url).origin),
    tools: toolGrants[i].tools.map((t) => t.name),
  }));
  const clients = async () =>
    McpOAuthClient.find({
      grantTypes: "authorization_code",
      revokedAt: {$exists: false},
      // The console policy covers public clients only; legacy rows with no method are public.
      tokenEndpointAuthMethod: {$in: [null, "none"]},
    })
      .select("clientId clientName redirectUris")
      .lean();
  const machines = async () =>
    McpServiceToken.find({revokedAt: {$exists: false}})
      .select("_id name userId")
      .lean();
  const valid = (scope: string): boolean => catalog.some((item) => item.scope === scope);
  const read = async () => {
    const [policy, registered, tokens] = await Promise.all([load(), clients(), machines()]);
    // A removed client or superseded scope must not prevent editing other permissions.
    const active = (entries: typeof policy.apps, ids: Set<string>) =>
      entries
        .filter((entry) => entry.clientId && ids.has(entry.clientId))
        .map((entry) => ({clientId: entry.clientId, scopes: entry.scopes.filter(valid)}));
    return {
      ...policy,
      apps: active(policy.apps, new Set(registered.map((client) => client.clientId))),
      catalog,
      clients: registered.map(({clientId, clientName, redirectUris}) => ({
        clientId,
        clientName,
        redirectUris,
      })),
      enabledScopes: policy.enabledScopes.filter(valid),
      machines: active(policy.machines, new Set(tokens.map((token) => String(token._id)))),
      tokens: tokens.map((token) => ({
        name: token.name,
        tokenId: String(token._id),
        userId: String(token.userId),
      })),
    };
  };
  const router = modelRouter("/mcp-gateway", Policy, {
    collectionActions: {
      policy: {handler: read, method: "GET", permissions: [Permissions.IsAdmin]},
      savePolicy: {
        body: policySchema,
        handler: async ({body}) => {
          const {
            ownerIds,
            apps,
            revision,
            enabledScopes,
            machines: machineGrants,
          } = policySchema.parse(body);
          const knownTokens = new Set((await machines()).map((token) => String(token._id)));
          if (
            enabledScopes.some((scope) => !valid(scope)) ||
            new Set(machineGrants.map((entry) => entry.clientId)).size !== machineGrants.length ||
            machineGrants.some(
              (entry) =>
                !knownTokens.has(entry.clientId) || entry.scopes.some((scope) => !valid(scope))
            )
          ) {
            throw new APIError({status: 400, title: "Unknown connection or service token"});
          }
          const known = new Set((await clients()).map((client) => client.clientId));
          if (
            new Set(apps.map((app) => app.clientId)).size !== apps.length ||
            apps.some(
              (app) =>
                !known.has(app.clientId) ||
                app.scopes.some((scope) => !catalog.some((grant) => grant.scope === scope))
            )
          ) {
            throw new APIError({status: 400, title: "Unknown application or permission"});
          }
          if ((await userModel.countDocuments(activeOwners(ownerIds))) !== ownerIds.length) {
            throw new APIError({status: 400, title: "Choose distinct active users"});
          }
          try {
            const saved = await Policy.updateOne(
              {_id: id, revision},
              {$inc: {revision: 1}, $set: {apps, enabledScopes, machines: machineGrants, ownerIds}},
              {upsert: revision === 0}
            );
            if (saved.matchedCount || saved.upsertedCount) {
              return read();
            }
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === 11000)) {
              throw error;
            }
          }
          throw new APIError({status: 409, title: "Policy changed. Reload before saving."});
        },
        method: "POST",
        permissions: [Permissions.IsAdmin],
      },
    },
    permissions: {create: [], delete: [], list: [], read: [], update: []},
  });
  return {
    customScreens: [
      {displayName: "Connections", group: "MCP Gateway", name: "gateway-connections"},
      {displayName: "Service tokens", group: "MCP Gateway", name: "gateway-machines"},
      {displayName: "Owners", group: "MCP Gateway", name: "gateway-owners"},
      {displayName: "OAuth apps", group: "MCP Gateway", name: "gateway-apps"},
    ],
    router,
    settings,
  };
};
