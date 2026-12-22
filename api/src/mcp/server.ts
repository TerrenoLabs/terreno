import {AsyncLocalStorage} from "node:async_hooks";
import type {Application, NextFunction, Request, Response} from "express";

import type {TerrenoUserModel, User} from "../auth";
import type {BetterAuthInstance} from "../betterAuthSetup";
import {APIError} from "../errors";
import {logger} from "../logger";
import {MCP_OAUTH_ACCESS_TOKEN_PREFIX} from "../models/mcpOAuthToken";
import {setRequestContext} from "../requestContext";
import {
  filterEnabledMcpTools,
  type McpToolCallRecord,
  type ResolvedMcpRequestLogOptions,
  recordMcpToolCall,
  syncMcpToolSettings,
} from "./adminTracking";
import {
  bearerFromHeaders,
  extractAuthFromHeaders,
  type MCPAuthContext,
  type MCPAuthResult,
} from "./auth";
import {canUseMcpTool} from "./grantAccess";
import {
  isCimdClientRefused,
  isMcpOAuthActive,
  type ResolvedMcpOAuthOptions,
  sendMcpOAuthChallenge,
} from "./oauthMetadata";
import {getAllMCPTools, type MCPToolDefinition} from "./toolGenerator";

const loadServerSdk = () => import("@modelcontextprotocol/server");
type ServerConstructor = Awaited<ReturnType<typeof loadServerSdk>>["McpServer"];

/**
 * `mcpServer` TerrenoApp option: how the MCP server names itself to clients. `name` and `title`
 * are sent as `serverInfo` in the `initialize` result; with `mcpOAuth` on, `title` (or `name`)
 * is also the RFC 9728 `resource_name` in the protected-resource metadata.
 */
export interface McpServerAppOption {
  /** Programmatic server name sent as `serverInfo.name`, for example `"wrist-workout"`. */
  name: string;
  /** Human-readable name sent as `serverInfo.title`, for example `"WristWorkout"`. */
  title?: string;
}

/** `serverInfo.name` when the app does not set `mcpServer`. */
export const DEFAULT_MCP_SERVER_NAME = "terreno-api-mcp";

/**
 * Validate the `mcpServer` TerrenoApp option at boot. Returns undefined while unset, so the
 * server keeps the default name and the metadata has no `resource_name`.
 */
export const resolveMcpServerOption = (
  option: McpServerAppOption | undefined
): McpServerAppOption | undefined => {
  if (option === undefined) {
    return undefined;
  }
  const invalid = (detail: string): APIError =>
    new APIError({code: "mcp-server-misconfigured", detail, status: 500, title: detail});
  if (typeof option.name !== "string" || option.name.trim() === "") {
    throw invalid("mcpServer.name must be a non-empty string");
  }
  if (
    option.title !== undefined &&
    (typeof option.title !== "string" || option.title.trim() === "")
  ) {
    throw invalid("mcpServer.title must be a non-empty string when set");
  }
  return {name: option.name, ...(option.title !== undefined ? {title: option.title} : {})};
};

export interface MCPServerOptions {
  /** When false, MCP refuses `TOKEN_SECRET` JWTs. */
  legacyAuth?: boolean;
  userModel: TerrenoUserModel;
  betterAuth?: BetterAuthInstance;
  mcpServiceTokens?: boolean;
  /**
   * Resolved `mcpOAuth` options. When set, `/mcp` accepts OAuth access tokens and answers a
   * request without valid credentials with a 401 RFC 9728 challenge.
   */
  mcpOAuth?: ResolvedMcpOAuthOptions;
  /**
   * By default, a request with no valid credential is answered 401 before any MCP method runs
   * (including `initialize` and `tools/list`). With OAuth active it gets the OAuth challenge;
   * otherwise a plain JSON 401 with no `WWW-Authenticate` header.
   */
  requireAuth?: boolean;
  /** Name and title sent as `serverInfo`. Default name: `terreno-api-mcp`, no title. */
  serverInfo?: McpServerAppOption;
  /** When set, each tool call writes a metadata-only `McpRequestLog` row. */
  requestLog?: ResolvedMcpRequestLogOptions;
  /**
   * When true, tools are registered in `McpToolSetting` on mount and tools an admin turned off
   * are left out of `tools/list` and `tools/call`.
   */
  toolSettings?: boolean;
}

// Auth is resolved once in the Express handler (which may answer 401) and read back by the
// per-request MCP server factory, which only sees the request's headers.
const mcpAuthStorage = new AsyncLocalStorage<{auth?: MCPAuthResult}>();

export const mountMCPServer = (app: Application, options: MCPServerOptions): void => {
  const tools = getAllMCPTools();
  if (tools.length === 0) {
    return;
  }
  const authContext: MCPAuthContext = {
    betterAuth: options.betterAuth,
    legacyAuth: options.legacyAuth,
    mcpOAuth: false,
    mcpServiceTokens: options.mcpServiceTokens,
    userModel: options.userModel,
  };

  // The OAuth switch can flip between requests, so each request reads it fresh.
  const contextForRequest = async (): Promise<MCPAuthContext> => ({
    ...authContext,
    mcpOAuth: options.mcpOAuth ? await isMcpOAuthActive(options.mcpOAuth) : false,
  });

  logger.info(`Mounting MCP server with ${tools.length} tools at /mcp`);

  if (options.toolSettings) {
    void syncMcpToolSettings(tools).catch((error: unknown) => {
      logger.warn(`[mcp] Could not register tools in McpToolSetting: ${String(error)}`);
    });
  }

  // Load the transport only when a request passes the authentication checks.
  const loadHandler = async () => {
    const [{toNodeHandler}, {createMcpHandler, McpServer}] = await Promise.all([
      import("@modelcontextprotocol/node"),
      loadServerSdk(),
    ]);
    const buildServer = async (
      auth: MCPAuthResult | undefined
    ): Promise<InstanceType<ServerConstructor>> => {
      const enabled = options.toolSettings ? await filterEnabledMcpTools(tools) : tools;
      // Tools the caller's OAuth grants do not allow are left off this request's server, so
      // tools/list hides them and tools/call fails as for an unknown tool.
      const grants = options.mcpOAuth?.grants;
      const served = enabled.filter((tool) =>
        canUseMcpTool({credential: auth?.credential, grants, tokenScopes: auth?.scopes, tool})
      );
      const onToolCall = options.requestLog
        ? (record: Omit<McpToolCallRecord, "auth">): void => {
            recordMcpToolCall(
              {...record, auth},
              options.requestLog as ResolvedMcpRequestLogOptions
            );
          }
        : undefined;
      return createMcpServerInstance(McpServer, served, options.serverInfo, auth?.user, onToolCall);
    };

    // The 2026-07-28 handler is stateless: it creates one server per request and also serves
    // 2025-era clients through the SDK's stateless legacy fallback.
    const handler = createMcpHandler(
      async ({requestInfo}) => {
        const stored = mcpAuthStorage.getStore();
        if (stored) {
          return buildServer(stored.auth);
        }
        const headers: Record<string, string> = {};
        requestInfo?.headers.forEach((value, key) => {
          headers[key] = value;
        });
        const auth = await extractAuthFromHeaders(headers, await contextForRequest());
        recordMcpAuth(auth);
        return buildServer(auth);
      },
      {
        legacy: "stateless",
        onerror: (error) => logger.catch(error),
        responseMode: "auto",
      }
    );
    return toNodeHandler(handler);
  };
  let handlerPromise: ReturnType<typeof loadHandler> | undefined;

  app.all("/mcp", async (req: Request, res: Response, next: NextFunction) => {
    let auth: MCPAuthResult | undefined;
    let oauthActive = false;
    try {
      const context = await contextForRequest();
      oauthActive = context.mcpOAuth === true;
      auth = await extractAuthFromHeaders(req.headers, context);
    } catch (error) {
      next(error);
      return;
    }
    // Already-issued OAuth credentials stop working when the runtime switches turn them off,
    // even where anonymous access is allowed.
    if (
      options.mcpOAuth &&
      (await isOAuthCredentialRefused(req.headers, auth, options.mcpOAuth, oauthActive))
    ) {
      if (oauthActive) {
        sendMcpOAuthChallenge(res, options.mcpOAuth, {invalidToken: true});
        return;
      }
      res.status(401).json({status: 401, title: "Authentication required"});
      return;
    }
    if (!auth && options.mcpOAuth && oauthActive) {
      sendMcpOAuthChallenge(res, options.mcpOAuth, {
        invalidToken: Boolean(req.headers.authorization),
      });
      return;
    }
    if (!auth && options.requireAuth !== false) {
      res.status(401).json({status: 401, title: "Authentication required"});
      return;
    }
    recordMcpAuth(auth);
    // Share initialization across concurrent requests, never the per-request server or identity.
    handlerPromise ??= loadHandler().catch((error: unknown) => {
      handlerPromise = undefined;
      throw error;
    });
    const nodeHandler = await handlerPromise;
    // express.json() consumed the request stream, so pass its parsed body explicitly.
    mcpAuthStorage.run({auth}, () => {
      void nodeHandler(req, res, req.body);
    });
  });
};

const isOAuthCredentialRefused = async (
  headers: Record<string, string | string[] | undefined>,
  auth: MCPAuthResult | undefined,
  oauth: ResolvedMcpOAuthOptions,
  oauthActive: boolean
): Promise<boolean> => {
  if (!oauthActive) {
    return Boolean(bearerFromHeaders(headers).token?.startsWith(MCP_OAUTH_ACCESS_TOKEN_PREFIX));
  }
  if (auth?.credential !== "oauth" || !auth.oauthClientId) {
    return false;
  }
  return isCimdClientRefused(oauth, auth.oauthClientId);
};

/** Permission functions and hooks read the caller's credential type from the request context. */
const recordMcpAuth = (auth: MCPAuthResult | undefined): void => {
  if (!auth?.user.id) {
    setRequestContext({credential: undefined, oauthScopes: undefined});
    return;
  }
  setRequestContext({
    credential: auth.credential,
    oauthScopes: auth.credential === "oauth" ? auth.scopes : undefined,
    userId: auth.user.id,
  });
};

const errorName = (error: unknown): string => {
  if (error instanceof Error) {
    return error.name;
  }
  return typeof error;
};

const createMcpServerInstance = (
  Server: ServerConstructor,
  tools: MCPToolDefinition[],
  serverInfo: McpServerAppOption | undefined,
  user?: User,
  onToolCall?: (record: Omit<McpToolCallRecord, "auth">) => void
): InstanceType<ServerConstructor> => {
  const server = new Server(
    {
      name: serverInfo?.name ?? DEFAULT_MCP_SERVER_NAME,
      ...(serverInfo?.title ? {title: serverInfo.title} : {}),
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  // Register each tool with the MCP server
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.zodSchema,
      },
      async (args: unknown) => {
        if (!onToolCall) {
          return tool.handler(args as Record<string, unknown>, user);
        }
        const startedAt = performance.now();
        try {
          const result = await tool.handler(args as Record<string, unknown>, user);
          onToolCall({
            durationMs: performance.now() - startedAt,
            outcome: result.isError ? "tool_error" : "ok",
            toolName: tool.name,
          });
          return result;
        } catch (error) {
          onToolCall({
            durationMs: performance.now() - startedAt,
            errorName: errorName(error),
            outcome: "exception",
            toolName: tool.name,
          });
          throw error;
        }
      }
    );
  }

  return server;
};
