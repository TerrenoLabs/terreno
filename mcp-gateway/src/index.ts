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

/** Snapshot a trusted MCP catalog at startup. New tools receive independent grants. */
export const discoverGatewayGrants = async ({
  prefix = "",
  readOnlyTools = [],
  excludeTools = [],
  retry,
  ...connection
}: DiscoveryOptions): Promise<GatewayGrant[]> => {
  const {tools} = await discoverTools(connection, retry);
  return tools
    .filter((tool) => !excludeTools.includes(tool.name))
    .map((tool): GatewayGrant => {
      const name = prefix + tool.name;
      const access = readOnlyTools.includes(tool.name) ? "read" : "write";
      return {
        access,
        label: name,
        scope: `tool.${name}`,
        tools: [
          {
            description: tool.description ?? name,
            input: z.fromJSONSchema(tool.inputSchema as z.core.JSONSchema.JSONSchema),
            name,
            upstream: {...connection, tool: tool.name},
          },
        ],
      };
    });
};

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

export const createMcpGateway = ({
  issuer,
  consentUrl,
  grants,
  auth,
}: GatewayOptions): GatewaySettings => {
  const resource = new URL("/mcp", issuer).href;
  const catalog: MCPToolDefinition[] = [];
  const names = new Set<string>();
  const scopes = new Map<string, string>();
  const oauthGrants: McpOAuthGrant[] = [];
  if (
    !grants.length ||
    ("ownerIds" in auth && (!auth.ownerIds.length || auth.ownerIds.some((id) => !id.trim())))
  ) {
    throw new Error("Configure gateway grants and a valid identity policy");
  }
  for (const {scope: key, access = "read", label, description, tools} of grants) {
    if (
      (access !== "read" && access !== "write") ||
      !/^[a-zA-Z0-9:._-]+$/.test(key) ||
      scopes.has(key) ||
      !label.trim() ||
      !tools.length
    ) {
      throw new Error("Invalid or duplicate gateway grant");
    }
    // A broader tool set or different target must require a new approval, even after a redeploy.
    const contract = tools.map(({name, input, upstream}) => [
      name,
      upstream.url,
      upstream.tool,
      z.toJSONSchema(inputObject(input), {io: "input"}),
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
    for (const tool of tools) {
      if (!/^[a-zA-Z0-9._-]{1,128}$/.test(tool.name) || names.has(tool.name)) {
        throw new Error("Invalid or duplicate gateway tool");
      }
      names.add(tool.name);
      const schema = inputObject(tool.input);
      catalog.push({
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

  const resolveKeys = (keys: readonly string[]): string[] =>
    keys.flatMap((key) => scopes.get(key) ?? []);
  const eligibleScopes = async ({
    userId,
    clientId,
  }: {
    userId: string;
    clientId: string;
  }): Promise<string[]> => {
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
        const current = new Set(await eligibleScopes({clientId: identity.oauthClientId, userId}));
        allowed = (identity.scopes ?? []).filter((scope) => current.has(scope));
      } else if (credential === "mcp-service-token" && serviceTokenId && machine) {
        allowed = resolveKeys(await machine({serviceTokenId, userId}));
      }
      return catalog.filter((tool) => tool.scope && allowed.includes(tool.scope));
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
      grants: oauthGrants,
      issuer,
      resource,
    },
    mcpRequestLog: true,
    mcpRequireAuth: true,
    mcpServiceTokens: Boolean(machine),
    mcpToolProvider,
  };
};
