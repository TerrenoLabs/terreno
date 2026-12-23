import {createHash} from "node:crypto";
import type {
  MCPAuthResult,
  MCPToolDefinition,
  McpOAuthAppOption,
  McpOAuthGrant,
} from "@terreno/api";
import {logger} from "@terreno/api";
import {z} from "zod";
import {
  createForwarder,
  type Upstream,
  type UpstreamConnection,
  upstreamEndpoint,
  withUpstream,
} from "./http";

export interface GatewayTool {
  name: string;
  description: string;
  input: z.ZodRawShape | z.ZodType;
  upstream: Upstream;
}

export interface GatewayGrant {
  /** Curated grants default to read. Discovery treats unclassified tools as writes. */
  access?: "read" | "write";
  scope: string;
  label: string;
  description?: string;
  tools: GatewayTool[];
}

interface DiscoveryOptions extends UpstreamConnection {
  prefix?: string;
  readOnlyTools?: readonly string[];
  excludeTools?: readonly string[];
  retry?: {attempts: number; initialDelayMs: number};
}

const discoverTools = async (connection: UpstreamConnection, retry: DiscoveryOptions["retry"]) => {
  const {attempts, initialDelayMs} = retry ?? {attempts: 1, initialDelayMs: 1000};
  if (
    !Number.isInteger(attempts) ||
    attempts < 1 ||
    attempts > 8 ||
    !Number.isInteger(initialDelayMs) ||
    initialDelayMs < 1 ||
    initialDelayMs > 30000
  ) {
    throw new Error("Invalid discovery retry settings");
  }
  // A malformed or untrusted URL cannot become valid during backoff.
  upstreamEndpoint(connection.url);
  for (let attempt = 1; ; attempt++) {
    try {
      // Without a cursor the SDK aggregates all pages under its pagination limit.
      return await withUpstream(connection, (client, signal) =>
        client.listTools(undefined, {signal})
      );
    } catch (error) {
      if (attempt >= attempts) {
        throw error;
      }
      const delay = Math.min(30000, initialDelayMs * 2 ** (attempt - 1));
      logger.warn("MCP gateway discovery failed, retrying", {attempt, attempts, delayMs: delay});
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
};

/** A tool as the upstream's `tools/list` describes it. */
export interface UpstreamToolSnapshot {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/** List an upstream's tools with its server credential, retrying as configured. */
export const listUpstreamTools = async ({
  retry,
  ...connection
}: UpstreamConnection & {retry?: DiscoveryOptions["retry"]}): Promise<UpstreamToolSnapshot[]> => {
  const {tools} = await discoverTools(connection, retry);
  return tools.map((tool) => ({
    description: tool.description,
    inputSchema: tool.inputSchema as Record<string, unknown>,
    name: tool.name,
  }));
};

/** Turn listed tools into one grant per tool. Unlisted reads are classified as writes. */
export const grantsFromTools = ({
  tools,
  prefix = "",
  readOnlyTools = [],
  excludeTools = [],
  scopeKey = (name) => `tool.${name}`,
  credentialRevision,
  ...connection
}: UpstreamConnection & {
  tools: readonly UpstreamToolSnapshot[];
  prefix?: string;
  readOnlyTools?: readonly string[];
  excludeTools?: readonly string[];
  scopeKey?: (name: string, remoteName: string) => string;
  credentialRevision?: string;
}): GatewayGrant[] =>
  tools
    .filter((tool) => !excludeTools.includes(tool.name))
    .map((tool): GatewayGrant => {
      const name = prefix + tool.name;
      const access = readOnlyTools.includes(tool.name) ? "read" : "write";
      return {
        access,
        label: name,
        scope: scopeKey(name, tool.name),
        tools: [
          {
            description: tool.description ?? name,
            input: z.fromJSONSchema(tool.inputSchema as z.core.JSONSchema.JSONSchema),
            name,
            upstream: {
              ...connection,
              ...(credentialRevision ? {credentialRevision} : {}),
              tool: tool.name,
            },
          },
        ],
      };
    });

/** Snapshot a trusted MCP catalog at startup. New tools receive independent grants. */
export const discoverGatewayGrants = async ({
  prefix,
  readOnlyTools,
  excludeTools,
  retry,
  ...connection
}: DiscoveryOptions): Promise<GatewayGrant[]> =>
  grantsFromTools({
    ...connection,
    excludeTools,
    prefix,
    readOnlyTools,
    tools: await listUpstreamTools({...connection, retry}),
  });

const inputObject = (input: GatewayTool["input"]): z.ZodType =>
  input instanceof z.ZodType ? input : z.strictObject(input);

type ScopeList = readonly string[] | Promise<readonly string[]>;

export interface GatewayOptions {
  issuer: string;
  consentUrl: string;
  grants: GatewayGrant[];
  auth:
    | {ownerIds: readonly string[]; apps: readonly {clientId: string; scopes: readonly string[]}[]}
    | {
        scopesForApp: (identity: {userId: string; clientId: string}) => ScopeList;
        scopesForServiceToken?: (identity: {userId: string; serviceTokenId: string}) => ScopeList;
      };
}

export interface GatewaySettings {
  mcpOAuth: McpOAuthAppOption;
  mcpRequireAuth: true;
  mcpRequestLog: true;
  mcpServiceTokens: boolean;
  mcpToolProvider: (auth: MCPAuthResult) => Promise<MCPToolDefinition[]>;
}

/** A compiled catalog: the tools served, their wire scopes, and the OAuth grants to advertise. */
export interface CompiledGatewayCatalog {
  tools: MCPToolDefinition[];
  /** Catalog key to versioned wire scope. */
  scopes: Map<string, string>;
  oauthGrants: McpOAuthGrant[];
}

/** Validate grants and derive their versioned wire scopes. Throws on any invalid or duplicate entry. */
export const compileGatewayGrants = (grants: readonly GatewayGrant[]): CompiledGatewayCatalog => {
  const tools: MCPToolDefinition[] = [];
  const names = new Set<string>();
  const scopes = new Map<string, string>();
  const oauthGrants: McpOAuthGrant[] = [];
  for (const {scope: key, access = "read", label, description, tools: grantTools} of grants) {
    if (
      (access !== "read" && access !== "write") ||
      !/^[a-zA-Z0-9:._-]+$/.test(key) ||
      scopes.has(key) ||
      !label.trim() ||
      !grantTools.length
    ) {
      throw new Error("Invalid or duplicate gateway grant");
    }
    // A broader tool set, different target or replaced credential must require a new approval,
    // even after a redeploy.
    const contract = grantTools.map(({name, input, upstream}) => [
      name,
      upstream.url,
      upstream.tool,
      z.toJSONSchema(inputObject(input), {io: "input"}),
      ...(upstream.credentialRevision ? [upstream.credentialRevision] : []),
    ]);
    const scope = `${key}.${createHash("sha256")
      .update(JSON.stringify(access === "write" ? {access, contract} : contract))
      .digest("hex")
      .slice(0, 24)}`;
    scopes.set(key, scope);
    oauthGrants.push({
      access,
      description,
      label: access === "write" ? `Write · ${label}` : label,
      scope,
    });
    for (const tool of grantTools) {
      if (!/^[a-zA-Z0-9._-]{1,128}$/.test(tool.name) || names.has(tool.name)) {
        throw new Error("Invalid or duplicate gateway tool");
      }
      names.add(tool.name);
      const schema = inputObject(tool.input);
      tools.push({
        access,
        description: tool.description,
        handler: createForwarder(tool.upstream),
        inputSchema: {...z.toJSONSchema(schema, {io: "input"}), type: "object"},
        name: tool.name,
        scope,
        zodSchema: schema,
      });
    }
  }
  return {oauthGrants, scopes, tools};
};

/**
 * Build gateway settings over a catalog that may change at runtime. `current` must return the
 * latest compiled catalog synchronously; `refresh` (optional) brings it up to date before a policy
 * decision.
 */
export const createLiveMcpGateway = ({
  issuer,
  consentUrl,
  auth,
  current,
  refresh,
}: Omit<GatewayOptions, "grants"> & {
  current: () => CompiledGatewayCatalog;
  refresh?: () => Promise<void>;
}): GatewaySettings => {
  const resource = new URL("/mcp", issuer).href;
  if ("ownerIds" in auth && (!auth.ownerIds.length || auth.ownerIds.some((id) => !id.trim()))) {
    throw new Error("Configure gateway grants and a valid identity policy");
  }
  const resolveKeys = (keys: readonly string[]): string[] =>
    keys.flatMap((key) => current().scopes.get(key) ?? []);
  const eligibleScopes = async ({
    userId,
    clientId,
  }: {
    userId: string;
    clientId: string;
  }): Promise<string[]> => {
    await refresh?.();
    if ("ownerIds" in auth) {
      const app = auth.apps.find((item) => item.clientId === clientId);
      return app && auth.ownerIds.includes(userId) ? resolveKeys(app.scopes) : [];
    }
    return resolveKeys(await auth.scopesForApp({clientId, userId}));
  };
  const machine = "ownerIds" in auth ? undefined : auth.scopesForServiceToken;
  const mcpToolProvider = async (identity: MCPAuthResult): Promise<MCPToolDefinition[]> => {
    const {
      credential,
      serviceTokenId,
      user: {id: userId},
    } = identity;
    try {
      let allowed: readonly string[] = [];
      if (
        credential === "oauth" &&
        identity.oauthHasRefreshToken &&
        identity.oauthFamilyId &&
        identity.oauthClientId &&
        identity.oauthResource?.replace(/\/$/, "") === resource.replace(/\/$/, "")
      ) {
        const eligible = new Set(await eligibleScopes({clientId: identity.oauthClientId, userId}));
        allowed = (identity.scopes ?? []).filter((scope) => eligible.has(scope));
      } else if (credential === "mcp-service-token" && serviceTokenId && machine) {
        await refresh?.();
        allowed = resolveKeys(await machine({serviceTokenId, userId}));
      }
      return current().tools.filter((tool) => tool.scope && allowed.includes(tool.scope));
    } catch {
      logger.warn("MCP gateway policy lookup failed", {credential});
      return [];
    }
  };
  return {
    mcpOAuth: {
      consent: {mode: "url", scopesFor: eligibleScopes},
      consentUrl,
      enabled: true,
      grants: () => current().oauthGrants,
      issuer,
      resource,
    },
    mcpRequestLog: true,
    mcpRequireAuth: true,
    mcpServiceTokens: Boolean(machine),
    mcpToolProvider,
  };
};

export const createMcpGateway = ({grants, ...options}: GatewayOptions): GatewaySettings => {
  if (!grants.length) {
    throw new Error("Configure gateway grants and a valid identity policy");
  }
  const compiled = compileGatewayGrants(grants);
  const settings = createLiveMcpGateway({...options, current: () => compiled});
  // A fixed catalog advertises a fixed list, so hosts can read the scopes directly.
  return {...settings, mcpOAuth: {...settings.mcpOAuth, grants: compiled.oauthGrants}};
};
