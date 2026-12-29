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
  type GatewayConnectionDraft,
  type GatewayConnectionsMode,
  type GatewayOAuthRequestDocument,
  gatewayConnectionModel,
  gatewayOAuthRequestModel,
  gatewayUpstreamClientModel,
  parseCredentialKey,
  resolveConnectionsMode,
  type ToolClash,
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
import {
  beginUpstreamAuthorization,
  createUpstreamTokenSource,
  finishUpstreamAuthorization,
  hashState,
  newState,
  sealTokens,
  tokenAad,
  UpstreamOAuthError,
  verifierAad,
} from "./upstreamOAuth";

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
const signInSchema = connectionSchema.omit({credential: true});
const signInStatusSchema = z.object({request: z.string().regex(/^[a-f0-9]{24}$/)}).strict();
const callbackQuerySchema = z
  .object({
    code: z.string().max(4096).optional(),
    error: z.string().max(256).optional(),
    error_description: z.string().max(1024).optional(),
    iss: z.string().max(2048).optional(),
    state: z.string().max(512).optional(),
  })
  .passthrough();

/** How long an admin has to finish signing in to an upstream. */
const SIGN_IN_TTL_MS = 10 * 60 * 1000;

const escapeHtml = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (char) => ({"'": "&#39;", '"': "&quot;", "&": "&amp;", "<": "&lt;", ">": "&gt;"})[char] ?? char
  );

/** The page the admin's browser lands on after the upstream sign-in. */
const callbackPage = (title: string, detail: string): string =>
  `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title></head><body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5"><h1 style="font-size: 1.25rem">${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></body></html>`;

/** Admin-facing text for a failed sign-in, without upstream internals. */
const signInFailure = (error: unknown): string => {
  if (error instanceof APIError) {
    return error.detail ? `${error.title}. ${error.detail}` : error.title;
  }
  if (error instanceof UpstreamOAuthError) {
    return error.message;
  }
  return "The server did not complete the sign-in. Try again, or use an access token.";
};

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
  /**
   * Where upstream servers send the admin back after an OAuth sign-in. Default:
   * `${issuer}/mcp-gateway/oauthCallback`, the route this router mounts.
   */
  oauthRedirectUri?: string;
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
  /** The prefix an admin chose; blank when the gateway chooses. */
  prefix: string;
  /** The prefix the gateway serves this server's tools under. */
  toolPrefix: string;
  /** Tools that shared a name with another server when the gateway chose `toolPrefix`. */
  prefixClashes: ToolClash[];
  readOnlyTools: string[];
  excludeTools: string[];
  hasCredential: boolean;
  /** `token` for a pasted bearer, `oauth` for a sign-in to the server. */
  authType: "token" | "oauth";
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

/** Longest prefix the console accepts, separator included. */
const MAX_PREFIX_LENGTH = 32;

/** Turn a server name into a tool prefix: `Linear (prod)` becomes `linear_prod_`. */
export const prefixFromName = (name: string): string => {
  let slug = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join("_")
    .slice(0, MAX_PREFIX_LENGTH - 1);
  while (slug.endsWith("_")) {
    slug = slug.slice(0, -1);
  }
  return `${slug || "server"}_`;
};

/** The prefix a stored connection serves its tools under. Rows saved before `toolPrefix` use `prefix`. */
const servedPrefix = (row: Pick<GatewayConnectionDocument, "prefix" | "toolPrefix">): string =>
  row.toolPrefix ?? row.prefix ?? "";

const MAX_LISTED_CLASHES = 5;

/** "search (GitHub), fetch (GitHub) and 3 more" */
const listClashes = (clashes: readonly ToolClash[]): string => {
  const shown = clashes.slice(0, MAX_LISTED_CLASHES).map(({tool, server}) => `${tool} (${server})`);
  const more = clashes.length - shown.length;
  return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
};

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
  oauthRedirectUri,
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
  const SignIn = gatewayOAuthRequestModel();
  const UpstreamClient = gatewayUpstreamClientModel();
  const id = new URL(options.issuer).origin;
  const redirectUri =
    oauthRedirectUri ??
    new URL(
      "mcp-gateway/oauthCallback",
      options.issuer.endsWith("/") ? options.issuer : `${options.issuer}/`
    ).href;
  // Set below, once bumpConnections exists; a refresh the upstream refuses reloads every instance.
  let signInEnded: () => Promise<void> = async () => undefined;
  const tokenSource = key
    ? createUpstreamTokenSource({
        allowLoopback: allowLoopbackConnections,
        Connection,
        key,
        onSignInEnded: () => signInEnded(),
      })
    : undefined;
  /** How the gateway authenticates to a stored connection. */
  const bearerFor = (
    secretKey: Buffer,
    row: GatewayConnectionDocument
  ): (() => string | Promise<string>) => {
    const rowId = String(row._id);
    if (row.authType === "oauth") {
      if (!row.oauth?.tokens?.data || !tokenSource) {
        throw new APIError({status: 400, title: "Missing credential"});
      }
      // Fail now, not on the first tool call, when the key can no longer read the tokens.
      decryptCredential(secretKey, row.oauth.tokens, tokenAad(rowId));
      return () => tokenSource.bearerFor(rowId);
    }
    if (!row.credential?.data) {
      throw new APIError({status: 400, title: "Missing credential"});
    }
    const bearer = decryptCredential(secretKey, row.credential, rowId);
    return () => bearer;
  };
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
        authType: row.authType === "oauth" ? "oauth" : "token",
        discoveredAt: row.discoveredAt,
        excludeTools: row.excludeTools ?? [],
        hasCredential: Boolean(
          row.authType === "oauth" ? row.oauth?.tokens?.data : row.credential?.data
        ),
        id: rowId,
        name: row.name,
        prefix: row.prefix ?? "",
        prefixClashes: row.prefixClashes ?? [],
        readOnlyTools: row.readOnlyTools ?? [],
        toolCount: 0,
        toolPrefix: servedPrefix(row),
        url: row.url,
      };
      connections.push(status);
      if (!key || !status.hasCredential) {
        status.error = key
          ? "Missing credential"
          : `Set ${CREDENTIAL_KEY_ENV} to load this connection`;
        continue;
      }
      try {
        const bearer = bearerFor(key, row);
        // Tools stay listed so permissions survive; calls fail until an admin signs in again.
        if (row.oauth?.error) {
          status.error = row.oauth.error;
        }
        const added = grantsFromTools({
          bearer,
          credentialRevision: `${rowId}:${row.credentialRevision ?? 0}`,
          excludeTools: row.excludeTools,
          prefix: servedPrefix(row),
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
            : "Tool names collide with another server or are invalid. Set a prefix or exclude tools.";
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
      .select("+credential +oauth")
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
  const discover = async (url: string, bearer: () => string | Promise<string>) => {
    try {
      return await listUpstreamTools({bearer, url});
    } catch (error) {
      if (error instanceof UpstreamOAuthError) {
        throw new APIError({
          detail: error.message,
          disableExternalErrorTracking: true,
          status: 400,
          title: "Could not sign in to the MCP server",
        });
      }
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
  signInEnded = bumpConnections;
  /**
   * Choose the prefix a tool snapshot is served under, and reject one that would not compile or
   * would reuse a name another server serves. Save, sign-in and refresh all run it, so a bad
   * upstream change cannot take a working server offline.
   *
   * An admin's prefix always wins. Without one, a server keeps the prefix the gateway chose for it
   * before; otherwise, when `choose` is set and a tool name is already served elsewhere, every tool
   * gets a prefix made from the server's name. Refresh does not choose, because renaming a running
   * server's tools changes what apps were granted.
   */
  const resolveSnapshot = async ({
    connectionId,
    name,
    tools,
    prefix,
    previous,
    choose,
    readOnlyTools,
    excludeTools,
    url,
  }: {
    connectionId: string;
    name: string;
    tools: Awaited<ReturnType<typeof listUpstreamTools>>;
    prefix: string;
    previous?: Pick<GatewayConnectionDocument, "prefix" | "toolPrefix" | "prefixClashes">;
    choose: boolean;
    readOnlyTools: string[];
    excludeTools: string[];
    url: string;
  }): Promise<{toolPrefix: string; prefixClashes: ToolClash[]}> => {
    await refresh(true);
    const serverNames = new Map(state.connections.map((status) => [status.id, status.name]));
    const taken = new Map<string, string>();
    for (const entry of state.catalog) {
      if (entry.connectionId === connectionId) {
        continue;
      }
      const server = entry.connectionId
        ? (serverNames.get(entry.connectionId) ?? "another server")
        : "deployment config";
      for (const tool of entry.tools) {
        taken.set(tool, server);
      }
    }
    const offered = tools.filter((tool) => !excludeTools.includes(tool.name));
    const clashesUnder = (candidate: string): ToolClash[] =>
      offered.flatMap((tool) => {
        const served = candidate + tool.name;
        const server = taken.get(served);
        return server ? [{server, tool: served}] : [];
      });

    let toolPrefix = prefix;
    let prefixClashes: ToolClash[] = [];
    if (!prefix && previous && !previous.prefix && previous.toolPrefix) {
      toolPrefix = previous.toolPrefix;
      prefixClashes = previous.prefixClashes ?? [];
    } else if (!prefix && choose) {
      const bare = clashesUnder("");
      if (bare.length) {
        toolPrefix = prefixFromName(name);
        prefixClashes = bare;
      }
    }

    try {
      compileGatewayGrants(
        grantsFromTools({
          bearer: () => "",
          excludeTools,
          prefix: toolPrefix,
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
    const left = clashesUnder(toolPrefix);
    if (left.length) {
      throw new APIError({
        detail: prefix
          ? `These tools already exist on another server: ${listClashes(left)}. Choose a different prefix or exclude them.`
          : toolPrefix
            ? `The gateway would add the prefix ${toolPrefix} to this server's tools, but another server already has ${listClashes(left)}. Type a prefix or exclude them.`
            : `These tools already exist on another server: ${listClashes(left)}. Set a prefix or exclude them.`,
        status: 400,
        title: "Tool names collide",
      });
    }
    return {prefixClashes, toolPrefix};
  };
  const findConnection = async (connectionId: string) => {
    const row = await Connection.findById(connectionId).select("+credential +oauth").lean();
    if (!row || row.issuer !== id) {
      throw new APIError({status: 404, title: "Connection not found"});
    }
    return row as GatewayConnectionDocument;
  };

  /** Save the connection a finished sign-in describes, with its new tokens. */
  const completeSignIn = async (
    secretKey: Buffer,
    request: GatewayOAuthRequestDocument,
    tokens: Awaited<ReturnType<typeof finishUpstreamAuthorization>>
  ): Promise<void> => {
    const {draft} = request;
    const tools = await discover(draft.url, () => tokens.access_token);
    const previous = draft.createsConnection
      ? undefined
      : await Connection.findById(draft.connectionId)
          .select("prefix toolPrefix prefixClashes")
          .lean();
    const naming = await resolveSnapshot({
      choose: true,
      connectionId: draft.connectionId,
      excludeTools: draft.excludeTools,
      name: draft.name,
      prefix: draft.prefix,
      previous: previous ?? undefined,
      readOnlyTools: draft.readOnlyTools,
      tools,
      url: draft.url,
    });
    const fields = {
      authType: "oauth" as const,
      discoveredAt: new Date(),
      excludeTools: draft.excludeTools,
      name: draft.name,
      oauth: {
        clientId: request.clientId,
        metadata: request.metadata,
        resource: request.resource,
        // Never reuse a version an in-flight refresh of the previous sign-in may hold.
        tokenVersion: Date.now(),
        ...sealTokens(secretKey, draft.connectionId, tokens),
      },
      prefix: draft.prefix,
      ...naming,
      readOnlyTools: draft.readOnlyTools,
      tools,
      url: draft.url,
    };
    if (draft.createsConnection) {
      await Connection.create({...fields, _id: draft.connectionId, issuer: id});
    } else {
      // Signing in again may be a different upstream user, so its tools need new consent.
      const updated = await Connection.updateOne(
        {_id: draft.connectionId, issuer: id},
        {$inc: {credentialRevision: 1}, $set: fields, $unset: {credential: ""}}
      );
      if (!updated.matchedCount) {
        throw new APIError({status: 404, title: "Connection not found"});
      }
    }
    await bumpConnections();
  };

  const router = modelRouter("/mcp-gateway", Policy, {
    collectionActions: {
      connectionSignInStatus: {
        body: signInStatusSchema,
        handler: async ({body, user}) => {
          const {request} = signInStatusSchema.parse(body);
          const [row] = await SignIn.find({_id: request, issuer: id, userId: String(user?.id)})
            .limit(1)
            .lean();
          if (!row) {
            return {message: "This sign-in expired. Start again.", status: "failed"};
          }
          return {
            ...(row.message ? {message: row.message} : {}),
            status: row.status === "exchanging" ? "pending" : row.status,
          };
        },
        method: "POST",
        permissions: [Permissions.IsAdmin],
      },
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
      oauthCallback: {
        allowAnonymous: true,
        description:
          "Where an upstream MCP server sends the admin's browser back after an OAuth sign-in. The state parameter, created by startConnectionSignIn, is the only authority.",
        handler: async ({query, res}) => {
          const params = callbackQuerySchema.parse(query);
          const send = (status: number, title: string, detail: string): void => {
            res
              .status(status)
              .set("Cache-Control", "no-store")
              .type("html")
              .send(callbackPage(title, detail));
          };
          // Single use: only one callback moves a pending sign-in on.
          const request = params.state
            ? await SignIn.findOneAndUpdate(
                {
                  expiresAt: {$gt: new Date()},
                  issuer: id,
                  stateHash: hashState(params.state),
                  status: "pending",
                },
                {$set: {status: "exchanging"}},
                {returnDocument: "after"}
              ).lean()
            : null;
          if (!request) {
            send(
              400,
              "This sign-in link expired",
              "Start the sign-in again from the MCP Gateway connections page."
            );
            return;
          }
          try {
            if (params.error || !params.code) {
              throw new UpstreamOAuthError(
                params.error === "access_denied"
                  ? "The sign-in was cancelled or refused."
                  : "The server did not complete the sign-in."
              );
            }
            const secretKey = requireAdminConnections();
            const tokens = await finishUpstreamAuthorization({
              allowLoopback: allowLoopbackConnections,
              clientId: request.clientId,
              code: params.code,
              codeVerifier: decryptCredential(
                secretKey,
                request.codeVerifier,
                verifierAad(request.stateHash)
              ),
              forgetClient: async () => {
                await UpstreamClient.deleteMany({
                  clientId: request.clientId,
                  issuer: id,
                });
              },
              iss: params.iss,
              metadata: request.metadata,
              redirectUri: request.redirectUri,
              resource: request.resource,
            });
            await completeSignIn(secretKey, request, tokens);
            await SignIn.updateOne({_id: request._id}, {$set: {status: "connected"}});
            logger.info("MCP gateway connection signed in", {
              connectionId: request.draft.connectionId,
              userId: request.userId,
            });
            send(200, `Connected to ${request.draft.name}`, "You can close this tab.");
          } catch (error) {
            const message = signInFailure(error);
            logger.warn("MCP gateway connection sign-in failed", {
              connectionId: request.draft.connectionId,
              error: String(error),
            });
            await SignIn.updateOne({_id: request._id}, {$set: {message, status: "failed"}});
            send(400, "Sign-in did not finish", message);
          }
        },
        method: "GET",
        permissions: [Permissions.IsAny],
        query: callbackQuerySchema,
      },
      policy: {handler: read, method: "GET", permissions: [Permissions.IsAdmin]},
      refreshConnection: {
        body: connectionIdSchema,
        handler: async ({body}) => {
          const secretKey = requireAdminConnections();
          const row = await findConnection(connectionIdSchema.parse(body).id);
          const tools = await discover(row.url, bearerFor(secretKey, row));
          // A row saved before the gateway chose prefixes serves its tools under `prefix`.
          const naming = await resolveSnapshot({
            choose: false,
            connectionId: String(row._id),
            excludeTools: row.excludeTools ?? [],
            name: row.name,
            prefix: row.prefix ?? "",
            previous: {...row, toolPrefix: servedPrefix(row)},
            readOnlyTools: row.readOnlyTools ?? [],
            tools,
            url: row.url,
          });
          await Connection.updateOne(
            {_id: row._id},
            {$set: {discoveredAt: new Date(), tools, ...naming}}
          );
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
          const signedIn = existing?.authType === "oauth" && Boolean(existing.oauth?.tokens?.data);
          if (!credential && !existing?.credential?.data && !signedIn) {
            throw new APIError({status: 400, title: "A credential is required"});
          }
          // A signed-in server's tokens are bound to its URL; a new URL needs a new sign-in.
          if (!credential && signedIn && existing?.url !== url) {
            throw new APIError({status: 400, title: "Sign in again to change the server URL"});
          }
          const bearer = credential
            ? () => credential
            : bearerFor(secretKey, existing as GatewayConnectionDocument);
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
              ? {
                  authType: "token" as const,
                  credential: encryptCredential(secretKey, credential, String(connectionId)),
                }
              : {}),
          };
          const naming = await resolveSnapshot({
            choose: true,
            connectionId: String(connectionId),
            excludeTools: input.excludeTools,
            name: input.name,
            prefix: input.prefix,
            previous: existing,
            readOnlyTools: input.readOnlyTools,
            tools,
            url,
          });
          if (existing) {
            await Connection.updateOne(
              {_id: connectionId, issuer: id},
              {
                $set: {...fields, ...naming},
                ...(changedIdentity ? {$inc: {credentialRevision: 1}} : {}),
                // A pasted token replaces a sign-in; drop its tokens.
                ...(credential ? {$unset: {oauth: ""}} : {}),
              }
            );
          } else {
            await Connection.create({...fields, ...naming, _id: connectionId, issuer: id});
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
      startConnectionSignIn: {
        body: signInSchema,
        handler: async ({body, user}) => {
          const secretKey = requireAdminConnections();
          const input = signInSchema.parse(body);
          const url = endpointFor(input.url);
          const existing = input.id ? await findConnection(input.id) : undefined;
          const draft: GatewayConnectionDraft = {
            connectionId: String(existing?._id ?? new mongoose.Types.ObjectId()),
            createsConnection: !existing,
            excludeTools: input.excludeTools,
            name: input.name,
            prefix: input.prefix,
            readOnlyTools: input.readOnlyTools,
            url,
          };
          const state = newState();
          const stateHash = hashState(state);
          let started: Awaited<ReturnType<typeof beginUpstreamAuthorization>>;
          try {
            started = await beginUpstreamAuthorization({
              allowLoopback: allowLoopbackConnections,
              clientName: `${new URL(options.issuer).host} MCP gateway`,
              issuer: id,
              redirectUri,
              register: existing?.authType === "oauth",
              state,
              url,
            });
          } catch (error) {
            throw new APIError({
              detail:
                error instanceof UpstreamOAuthError
                  ? error.message
                  : "The gateway could not find this server's sign-in. Check the URL, or use an access token.",
              disableExternalErrorTracking: true,
              status: 400,
              title: "Could not start the sign-in",
            });
          }
          const created = await SignIn.create({
            clientId: started.clientId,
            codeVerifier: encryptCredential(
              secretKey,
              started.codeVerifier,
              verifierAad(stateHash)
            ),
            draft,
            expiresAt: new Date(Date.now() + SIGN_IN_TTL_MS),
            issuer: id,
            metadata: started.metadata,
            redirectUri,
            resource: started.resource,
            stateHash,
            status: "pending",
            userId: String(user?.id),
          });
          return {authorizationUrl: started.authorizationUrl, request: String(created._id)};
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
