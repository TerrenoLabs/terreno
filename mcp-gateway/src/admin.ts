import {
  APIError,
  logger,
  McpOAuthClient,
  McpServiceToken,
  modelRouter,
  Permissions,
  type TerrenoUserModel,
  z,
} from "@terreno/api";
import mongoose from "mongoose";
import {
  CONNECTIONS_ENV,
  CREDENTIAL_KEY_ENV,
  decryptCredential,
  encryptCredential,
  type GatewayConnectionDocument,
  type GatewayConnectionsMode,
  gatewayConnectionModel,
  parseCredentialKey,
  resolveConnectionsMode,
} from "./connections";
import {upstreamEndpoint} from "./http";
import {
  type CompiledGatewayCatalog,
  compileGatewayGrants,
  createLiveMcpGateway,
  type GatewayGrant,
  type GatewayOptions,
  grantsFromTools,
  listUpstreamTools,
} from "./index";

export type {GatewayConnectionsMode} from "./connections";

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
const toolNameList = z.array(z.string().min(1).max(128)).max(500);
const connectionSchema = z
  .object({
    credential: z.string().max(8192).optional(),
    excludeTools: toolNameList.default([]),
    id: z
      .string()
      .regex(/^[a-f0-9]{24}$/)
      .optional(),
    name: z.string().trim().min(1).max(100),
    prefix: z
      .string()
      .regex(/^[a-zA-Z0-9._-]{0,32}$/)
      .default(""),
    readOnlyTools: toolNameList.default([]),
    url: z.string().min(1).max(2048),
  })
  .strict();
const connectionIdSchema = z.object({id: z.string().regex(/^[a-f0-9]{24}$/)}).strict();

const grantEntry = {
  _id: false,
  clientId: {description: "OAuth client ID or service token ID", required: true, type: String},
  scopes: {description: "Upstream connection scopes the client may use", type: [String]},
};
const schema = new mongoose.Schema(
  {
    _id: {description: "Issuer origin that owns this policy", type: String},
    apps: {description: "OAuth client scope limits", type: [grantEntry]},
    connectionsRevision: {
      default: 0,
      description: "Bumped on every admin connection change so other instances reload",
      type: Number,
    },
    enabledScopes: {description: "Enabled upstream connections", type: [String]},
    machines: {description: "Service token scope limits", type: [grantEntry]},
    ownerIds: {description: "User IDs permitted to approve connections", type: [String]},
    revision: {description: "Optimistic lock for the gateway policy", required: true, type: Number},
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}, versionKey: false}
);

/** How often each instance checks for connection changes made on another instance. */
const REFRESH_INTERVAL_MS = 15000;
/** Policy decisions re-check the connection revision at most this often. */
const REFRESH_THROTTLE_MS = 2000;

export interface ManagedGatewayOptions extends Omit<GatewayOptions, "auth" | "grants"> {
  userModel: TerrenoUserModel;
  /** Connections from deployment code. Optional in admin mode, required in config mode. */
  grants?: GatewayGrant[];
  /**
   * `"admin"` (default) lets admins add, edit and remove upstream MCP servers from the console.
   * `"config"` serves only `grants` and refuses console changes. `MCP_GATEWAY_CONNECTIONS=config`
   * forces `"config"` regardless of this option.
   */
  connections?: GatewayConnectionsMode;
  /**
   * 32-byte key (64 hex characters or base64) that encrypts admin-entered upstream credentials.
   * Default: `MCP_GATEWAY_CREDENTIAL_KEY`. Without one, admins cannot save connections.
   */
  credentialKey?: string;
  /**
   * Accept `http://localhost` style endpoints from the console. Default: true outside
   * `NODE_ENV=production`. Deployment-config connections are not affected.
   */
  allowLoopbackConnections?: boolean;
}

interface CatalogEntry {
  access: "read" | "write";
  connectionId?: string;
  description?: string;
  endpoint: string;
  key: string;
  label: string;
  scope: string;
  targets: string[];
  tools: string[];
}

interface ConnectionStatus {
  id: string;
  name: string;
  url: string;
  prefix: string;
  readOnlyTools: string[];
  excludeTools: string[];
  hasCredential: boolean;
  toolCount: number;
  discoveredAt?: Date;
  error?: string;
}

interface CatalogState {
  compiled: CompiledGatewayCatalog;
  catalog: CatalogEntry[];
  connections: ConnectionStatus[];
}

// Each checkbox must control exactly one tool, even for a curated bundle.
// Preserve existing wire scopes for discovery and other single-tool grants.
const splitGrants = (grants: readonly GatewayGrant[]): GatewayGrant[] =>
  grants.flatMap((grant) =>
    grant.tools.length <= 1
      ? [grant]
      : grant.tools.map((tool) => ({
          ...grant,
          label: `${grant.label} · ${tool.name}`,
          scope: `${grant.scope}.${tool.name}`,
          tools: [tool],
        }))
  );

const describeCatalog = (
  grants: readonly GatewayGrant[],
  compiled: CompiledGatewayCatalog,
  connectionIds: readonly (string | undefined)[]
): CatalogEntry[] =>
  compiled.oauthGrants.map((grant, i) => ({
    ...grant,
    ...(connectionIds[i] ? {connectionId: connectionIds[i]} : {}),
    endpoint: new URL(grants[i].tools[0].upstream.url).href,
    key: grants[i].scope,
    targets: grants[i].tools.map((tool) => new URL(tool.upstream.url).origin),
    tools: grants[i].tools.map((t) => t.name),
  }));

export const createManagedGateway = ({
  userModel,
  grants: configGrants = [],
  connections: connectionsOption,
  credentialKey,
  allowLoopbackConnections = process.env.NODE_ENV !== "production",
  ...options
}: ManagedGatewayOptions) => {
  const mode = resolveConnectionsMode(connectionsOption);
  const key = parseCredentialKey(credentialKey ?? process.env[CREDENTIAL_KEY_ENV]);
  if (mode === "config" && !configGrants.length) {
    throw new Error(
      `Connections are locked to deployment config (${CONNECTIONS_ENV}=config), but no grants are configured. Pass grants, or unset ${CONNECTIONS_ENV} to add servers from the console.`
    );
  }
  const Policy =
    (mongoose.models.McpGatewayPolicy as mongoose.Model<mongoose.InferSchemaType<typeof schema>>) ??
    mongoose.model("McpGatewayPolicy", schema);
  const Connection = gatewayConnectionModel();
  const id = new URL(options.issuer).origin;
  const toolGrants = splitGrants(configGrants);
  // Deployment-config grants must be valid; a broken deploy fails at startup as before.
  const configCatalog = compileGatewayGrants(toolGrants);

  const build = (rows: readonly GatewayConnectionDocument[]): CatalogState => {
    let grants = toolGrants;
    let owners: (string | undefined)[] = toolGrants.map(() => undefined);
    let compiled = configCatalog;
    const connections: ConnectionStatus[] = [];
    for (const row of rows) {
      const rowId = String(row._id);
      const status: ConnectionStatus = {
        discoveredAt: row.discoveredAt,
        excludeTools: row.excludeTools ?? [],
        hasCredential: Boolean(row.credential?.data),
        id: rowId,
        name: row.name,
        prefix: row.prefix ?? "",
        readOnlyTools: row.readOnlyTools ?? [],
        toolCount: 0,
        url: row.url,
      };
      connections.push(status);
      if (!key || !row.credential?.data) {
        status.error = key
          ? "Missing credential"
          : `Set ${CREDENTIAL_KEY_ENV} to load this connection`;
        continue;
      }
      try {
        const bearer = decryptCredential(key, row.credential, rowId);
        const added = grantsFromTools({
          bearer: () => bearer,
          credentialRevision: `${rowId}:${row.credentialRevision ?? 0}`,
          excludeTools: row.excludeTools,
          prefix: row.prefix,
          readOnlyTools: row.readOnlyTools,
          scopeKey: (_name, remote) => `connection.${rowId}.${remote}`,
          tools: row.tools ?? [],
          url: row.url,
        });
        const next = [...grants, ...added];
        compiled = compileGatewayGrants(next);
        grants = next;
        owners = [...owners, ...added.map(() => rowId)];
        status.toolCount = added.length;
      } catch (error) {
        status.error =
          error instanceof Error && /decrypt|auth/i.test(error.message)
            ? "Credential cannot be decrypted with the current key"
            : "Tool names collide or are invalid. Set a prefix or exclude tools.";
        logger.warn("MCP gateway connection skipped", {connectionId: rowId});
      }
    }
    return {catalog: describeCatalog(grants, compiled, owners), compiled, connections};
  };

  let state = build([]);
  let loadedRevision = -1;
  let lastCheck = 0;
  let pending: Promise<void> | undefined;

  const reload = async (): Promise<void> => {
    if (mode === "config") {
      return;
    }
    const row = await Policy.findById(id).select("connectionsRevision").lean();
    const revision = row?.connectionsRevision ?? 0;
    if (revision === loadedRevision) {
      return;
    }
    const rows = await Connection.find({issuer: id})
      .select("+credential")
      .sort({created: 1})
      .lean();
    state = build(rows as GatewayConnectionDocument[]);
    loadedRevision = revision;
  };
  const refresh = async (force = false): Promise<void> => {
    if (mode === "config") {
      return;
    }
    // A load already in flight (including the one started at boot) answers an unforced check.
    if (pending !== undefined) {
      await pending;
      if (!force) {
        return;
      }
    }
    // Throttle only once a load has succeeded, so policy never runs against the empty boot catalog.
    if (!force && loadedRevision !== -1 && Date.now() - lastCheck < REFRESH_THROTTLE_MS) {
      return;
    }
    lastCheck = Date.now();
    pending = reload()
      .catch((error: unknown) => {
        logger.warn("MCP gateway connection refresh failed", {error: String(error)});
      })
      .finally(() => {
        pending = undefined;
      });
    await pending;
  };
  if (mode === "admin") {
    void refresh(true);
    // OAuth scope checks read the catalog synchronously, so keep every instance current.
    setInterval(() => void refresh(true), REFRESH_INTERVAL_MS).unref();
  }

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
    entryMode: "apps" | "machines"
  ): Promise<string[]> => {
    const policy = await load();
    if (!policy.ownerIds.includes(userId)) {
      return [];
    }
    const selected = policy[entryMode].find((entry) => entry.clientId === clientId)?.scopes ?? [];
    return state.catalog
      .filter((item) => policy.enabledScopes.includes(item.scope) && selected.includes(item.scope))
      .map((item) => item.key);
  };
  const settings = createLiveMcpGateway({
    ...options,
    auth: {
      scopesForApp: ({userId, clientId}) => allowed(userId, clientId, "apps"),
      scopesForServiceToken: ({userId, serviceTokenId}) =>
        allowed(userId, serviceTokenId, "machines"),
    },
    current: () => state.compiled,
    refresh: () => refresh(),
  });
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
  const valid = (scope: string): boolean => state.catalog.some((item) => item.scope === scope);
  const read = async () => {
    await refresh(true);
    const [policy, registered, tokens] = await Promise.all([load(), clients(), machines()]);
    // A removed client or superseded scope must not prevent editing other permissions.
    const active = (entries: typeof policy.apps, ids: Set<string>) =>
      entries
        .filter((entry) => entry.clientId && ids.has(entry.clientId))
        .map((entry) => ({clientId: entry.clientId, scopes: entry.scopes.filter(valid)}));
    return {
      ...policy,
      apps: active(policy.apps, new Set(registered.map((client) => client.clientId))),
      catalog: state.catalog,
      clients: registered.map(({clientId, clientName, redirectUris}) => ({
        clientId,
        clientName,
        redirectUris,
      })),
      connections: mode === "admin" ? state.connections : [],
      connectionsMode: mode,
      credentialStorage: Boolean(key),
      enabledScopes: policy.enabledScopes.filter(valid),
      machines: active(policy.machines, new Set(tokens.map((token) => String(token._id)))),
      tokens: tokens.map((token) => ({
        name: token.name,
        tokenId: String(token._id),
        userId: String(token.userId),
      })),
    };
  };

  const requireUnlocked = (): void => {
    if (mode === "config") {
      throw new APIError({
        detail: `Connections come from deployment config (${CONNECTIONS_ENV}=config or connections: "config").`,
        status: 403,
        title: "Connections are locked to deployment config",
      });
    }
  };
  const requireAdminConnections = (): Buffer => {
    requireUnlocked();
    if (!key) {
      throw new APIError({
        detail: `Set ${CREDENTIAL_KEY_ENV} to a 32-byte key so upstream credentials are encrypted at rest.`,
        status: 503,
        title: "Connection credential storage is not configured",
      });
    }
    return key;
  };
  const endpointFor = (url: string): string => {
    let endpoint: URL;
    try {
      endpoint = upstreamEndpoint(url);
    } catch {
      throw new APIError({
        detail: "Use https, or http only on localhost, with no credentials, query or fragment.",
        status: 400,
        title: "Invalid MCP server URL",
      });
    }
    if (endpoint.protocol === "http:" && !allowLoopbackConnections) {
      throw new APIError({status: 400, title: "Loopback MCP servers are not allowed here"});
    }
    return endpoint.href;
  };
  const discover = async (url: string, bearer: string) => {
    try {
      return await listUpstreamTools({bearer: () => bearer, url});
    } catch {
      throw new APIError({
        detail: "The gateway could not list tools with this URL and credential.",
        // A mistyped URL is routine admin input, not an incident.
        disableExternalErrorTracking: true,
        status: 400,
        title: "Could not reach the MCP server",
      });
    }
  };
  const bumpConnections = async (): Promise<void> => {
    try {
      await Policy.updateOne(
        {_id: id},
        {$inc: {connectionsRevision: 1}, $setOnInsert: {revision: 0}},
        {upsert: true}
      );
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === 11000)) {
        throw error;
      }
      // A concurrent first save created the row; bump it now that it exists.
      await Policy.updateOne({_id: id}, {$inc: {connectionsRevision: 1}});
    }
    await refresh(true);
  };
  /**
   * Reject a tool snapshot that would not compile or would reuse a name another server serves.
   * Both save and refresh run it, so a bad upstream change cannot take a working server offline.
   */
  const checkSnapshot = async ({
    connectionId,
    tools,
    prefix,
    readOnlyTools,
    excludeTools,
    url,
  }: {
    connectionId: string;
    tools: Awaited<ReturnType<typeof listUpstreamTools>>;
    prefix: string;
    readOnlyTools: string[];
    excludeTools: string[];
    url: string;
  }): Promise<void> => {
    await refresh(true);
    try {
      compileGatewayGrants(
        grantsFromTools({
          bearer: () => "",
          excludeTools,
          prefix,
          readOnlyTools,
          scopeKey: (_name, remote) => `connection.${connectionId}.${remote}`,
          tools,
          url,
        })
      );
    } catch {
      throw new APIError({
        detail: "Set a prefix or exclude tools whose names are invalid.",
        status: 400,
        title: "Invalid tool names",
      });
    }
    const taken = new Set(
      state.catalog
        .filter((entry) => entry.connectionId !== connectionId)
        .flatMap((entry) => entry.tools)
    );
    if (tools.some((tool) => !excludeTools.includes(tool.name) && taken.has(prefix + tool.name))) {
      throw new APIError({
        detail: "Another connection already serves a tool with the same name. Set a prefix.",
        status: 400,
        title: "Tool names collide",
      });
    }
  };
  const findConnection = async (connectionId: string) => {
    const row = await Connection.findById(connectionId).select("+credential").lean();
    if (!row || row.issuer !== id) {
      throw new APIError({status: 404, title: "Connection not found"});
    }
    return row as GatewayConnectionDocument;
  };

  const router = modelRouter("/mcp-gateway", Policy, {
    collectionActions: {
      deleteConnection: {
        body: connectionIdSchema,
        handler: async ({body}) => {
          // Deleting never decrypts, so an unloadable server can be removed without a key.
          requireUnlocked();
          const {id: connectionId} = connectionIdSchema.parse(body);
          const {deletedCount} = await Connection.deleteOne({_id: connectionId, issuer: id});
          if (!deletedCount) {
            throw new APIError({status: 404, title: "Connection not found"});
          }
          await bumpConnections();
          return read();
        },
        method: "POST",
        permissions: [Permissions.IsAdmin],
      },
      policy: {handler: read, method: "GET", permissions: [Permissions.IsAdmin]},
      refreshConnection: {
        body: connectionIdSchema,
        handler: async ({body}) => {
          const secretKey = requireAdminConnections();
          const row = await findConnection(connectionIdSchema.parse(body).id);
          if (!row.credential?.data) {
            throw new APIError({status: 400, title: "Missing credential"});
          }
          const tools = await discover(
            row.url,
            decryptCredential(secretKey, row.credential, String(row._id))
          );
          await checkSnapshot({
            connectionId: String(row._id),
            excludeTools: row.excludeTools ?? [],
            prefix: row.prefix ?? "",
            readOnlyTools: row.readOnlyTools ?? [],
            tools,
            url: row.url,
          });
          await Connection.updateOne({_id: row._id}, {$set: {discoveredAt: new Date(), tools}});
          await bumpConnections();
          return read();
        },
        method: "POST",
        permissions: [Permissions.IsAdmin],
      },
      saveConnection: {
        body: connectionSchema,
        handler: async ({body}) => {
          const secretKey = requireAdminConnections();
          const input = connectionSchema.parse(body);
          const url = endpointFor(input.url);
          const existing = input.id ? await findConnection(input.id) : undefined;
          const connectionId = existing?._id ?? new mongoose.Types.ObjectId();
          const credential = input.credential?.trim();
          if (!credential && !existing?.credential?.data) {
            throw new APIError({status: 400, title: "A credential is required"});
          }
          const bearer = credential
            ? credential
            : decryptCredential(
                secretKey,
                existing?.credential as NonNullable<GatewayConnectionDocument["credential"]>,
                String(connectionId)
              );
          const tools = await discover(url, bearer);
          // A new target or credential is a different upstream identity and needs new consent.
          const changedIdentity = !existing || credential !== undefined || existing.url !== url;
          const fields = {
            discoveredAt: new Date(),
            excludeTools: input.excludeTools,
            name: input.name,
            prefix: input.prefix,
            readOnlyTools: input.readOnlyTools,
            tools,
            url,
            ...(credential
              ? {credential: encryptCredential(secretKey, credential, String(connectionId))}
              : {}),
          };
          await checkSnapshot({
            connectionId: String(connectionId),
            excludeTools: input.excludeTools,
            prefix: input.prefix,
            readOnlyTools: input.readOnlyTools,
            tools,
            url,
          });
          if (existing) {
            await Connection.updateOne(
              {_id: connectionId, issuer: id},
              {$set: fields, ...(changedIdentity ? {$inc: {credentialRevision: 1}} : {})}
            );
          } else {
            await Connection.create({...fields, _id: connectionId, issuer: id});
          }
          await bumpConnections();
          return read();
        },
        method: "POST",
        permissions: [Permissions.IsAdmin],
      },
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
          await refresh(true);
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
              (app) => !known.has(app.clientId) || app.scopes.some((scope) => !valid(scope))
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
    /** Where connections come from on this host, after applying `MCP_GATEWAY_CONNECTIONS`. */
    connectionsMode: mode,
    customScreens: [
      {displayName: "Connections", group: "MCP Gateway", name: "gateway-connections"},
      {displayName: "Service tokens", group: "MCP Gateway", name: "gateway-machines"},
      {displayName: "Owners", group: "MCP Gateway", name: "gateway-owners"},
      {displayName: "OAuth apps", group: "MCP Gateway", name: "gateway-apps"},
    ],
    /** Reload admin-managed connections now instead of waiting for the next refresh. */
    refresh: () => refresh(true),
    router,
    settings,
  };
};
