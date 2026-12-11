import {AsyncLocalStorage} from "node:async_hooks";
import {toNodeHandler} from "@modelcontextprotocol/node";
import {createMcpHandler, McpServer} from "@modelcontextprotocol/server";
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
  mcpOAuthChallenge,
  type ResolvedMcpOAuthOptions,
  sendMcpOAuthChallenge,
} from "./oauthMetadata";
import {getAllMCPTools, type MCPToolDefinition} from "./toolGenerator";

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
   * When true, a request with no valid credential is answered 401 before any MCP method runs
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
type WebRequest = globalThis.Request;
const WebResponse = globalThis.Response;
type WebResponse = globalThis.Response;

const mcpAuthStorage = new AsyncLocalStorage<{auth?: MCPAuthResult}>();

/** The pieces of the MCP endpoint that do not depend on the HTTP framework serving it. */
interface McpRuntime {
  contextForRequest: () => Promise<MCPAuthContext>;
  handler: ReturnType<typeof createMcpHandler>;
  options: MCPServerOptions;
}

/** Why a request is turned away before any MCP method runs. */
type McpRefusal =
  | {kind: "oauth"; invalidToken: boolean; oauth: ResolvedMcpOAuthOptions}
  | {kind: "plain"};

type McpGateResult = {auth?: MCPAuthResult; refusal?: undefined} | {refusal: McpRefusal};

const createMcpRuntime = (options: MCPServerOptions): McpRuntime | undefined => {
  const tools = getAllMCPTools();
  if (tools.length === 0) {
    return undefined;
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

  const buildServer = async (auth: MCPAuthResult | undefined): Promise<McpServer> => {
    const enabled = options.toolSettings ? await filterEnabledMcpTools(tools) : tools;
    // Tools the caller's OAuth grants do not allow are left off this request's server, so
    // tools/list hides them and tools/call fails as for an unknown tool.
    const grants = options.mcpOAuth?.grants;
    const served = enabled.filter((tool) =>
      canUseMcpTool({credential: auth?.credential, grants, tokenScopes: auth?.scopes, tool})
    );
    const onToolCall = options.requestLog
      ? (record: Omit<McpToolCallRecord, "auth">): void => {
          recordMcpToolCall({...record, auth}, options.requestLog as ResolvedMcpRequestLogOptions);
        }
      : undefined;
    return createMcpServerInstance(served, options.serverInfo, auth?.user, onToolCall);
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
  return {contextForRequest, handler, options};
};

/** Resolves the caller, or says why the request is refused. Shared by Express and fetch. */
const gateMcpRequest = async (
  runtime: McpRuntime,
  headers: Record<string, string | string[] | undefined>
): Promise<McpGateResult> => {
  const {options} = runtime;
  const context = await runtime.contextForRequest();
  const oauthActive = context.mcpOAuth === true;
  const auth = await extractAuthFromHeaders(headers, context);
  // Already-issued OAuth credentials stop working when the runtime switches turn them off,
  // even where anonymous access is allowed.
  if (
    options.mcpOAuth &&
    (await isOAuthCredentialRefused(headers, auth, options.mcpOAuth, oauthActive))
  ) {
    return {
      refusal: oauthActive
        ? {invalidToken: true, kind: "oauth", oauth: options.mcpOAuth}
        : {kind: "plain"},
    };
  }
  if (!auth && options.mcpOAuth && oauthActive) {
    return {
      refusal: {
        invalidToken: Boolean(headers.authorization),
        kind: "oauth",
        oauth: options.mcpOAuth,
      },
    };
  }
  if (!auth && options.requireAuth) {
    return {refusal: {kind: "plain"}};
  }
  return {auth};
};

export const mountMCPServer = (app: Application, options: MCPServerOptions): void => {
  const runtime = createMcpRuntime(options);
  if (!runtime) {
    return;
  }
  const nodeHandler = toNodeHandler(runtime.handler);

  app.all("/mcp", async (req: Request, res: Response, next: NextFunction) => {
    let gate: McpGateResult;
    try {
      gate = await gateMcpRequest(runtime, req.headers);
    } catch (error) {
      next(error);
      return;
    }
    if (gate.refusal?.kind === "oauth") {
      sendMcpOAuthChallenge(res, gate.refusal.oauth, {invalidToken: gate.refusal.invalidToken});
      return;
    }
    if (gate.refusal) {
      res.status(401).json({status: 401, title: "Authentication required"});
      return;
    }
    recordMcpAuth(gate.auth);
    // express.json() consumed the request stream, so pass its parsed body explicitly.
    mcpAuthStorage.run({auth: gate.auth}, () => {
      void nodeHandler(req, res, req.body);
    });
  });
};

/**
 * The MCP endpoint as a web-standard `(Request) => Response` handler, over the SDK's streamable
 * HTTP transport. Tools register when their routers are created, so the runtime is built on the
 * first request. Answers 404 when no tool is registered, as the Express mount does.
 */
export const createMcpFetchHandler = (
  options: MCPServerOptions
): ((request: WebRequest) => Promise<WebResponse>) => {
  let runtime: McpRuntime | undefined;
  return async (request) => {
    runtime ??= createMcpRuntime(options);
    if (!runtime) {
      return new WebResponse(JSON.stringify({status: 404, title: "Not found"}), {
        headers: {"content-type": "application/json"},
        status: 404,
      });
    }
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    const gate = await gateMcpRequest(runtime, headers);
    if (gate.refusal?.kind === "oauth") {
      const challenge = mcpOAuthChallenge(gate.refusal.oauth, {
        invalidToken: gate.refusal.invalidToken,
      });
      return new WebResponse(JSON.stringify(challenge.body), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "www-authenticate": challenge.wwwAuthenticate,
        },
        status: 401,
      });
    }
    if (gate.refusal) {
      return new WebResponse(JSON.stringify({status: 401, title: "Authentication required"}), {
        headers: {"content-type": "application/json"},
        status: 401,
      });
    }
    recordMcpAuth(gate.auth);
    const {handler} = runtime;
    return mcpAuthStorage.run({auth: gate.auth}, () => handler.fetch(request));
  };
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
  tools: MCPToolDefinition[],
  serverInfo: McpServerAppOption | undefined,
  user?: User,
  onToolCall?: (record: Omit<McpToolCallRecord, "auth">) => void
): McpServer => {
  const server = new McpServer(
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
