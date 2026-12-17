import {EventEmitter} from "node:events";
import {createServer, type Server as HttpServer} from "node:http";
import * as Sentry from "@sentry/bun";
import cors from "cors";
import express from "express";
import mongoose from "mongoose";
import qs from "qs";
import {AccountSecurityApp} from "./accountSecurity/accountSecurityApp";
import type {AdminChangeEvent, TerrenoAppAdminEvent} from "./adminTypes";
import type {ModelRouterRegistration} from "./api";
import {
  addAuthRoutes,
  addMeRoutes,
  type PassportUserModel,
  setupAuth,
  type TerrenoUserModel,
} from "./auth";
import {findBetterAuthProvider, getProvidedBetterAuth} from "./betterAuthApp";
import {
  applyJwtPasswordResetToBetterAuth,
  createBetterAuthSessionMiddleware,
  verifyBetterAuthCredentialPassword,
} from "./betterAuthSetup";
import {addTerrenoDevBrowserLogsRoute} from "./browserLogsRoute";
import {
  ConfigurationApp,
  type ConfigurationAppOptions,
  type ConfigurationModelLike,
} from "./configurationApp";
import {describeDoctorErrors, hasBootBlockers, logDoctorReport, runDoctor} from "./doctor";
import {
  APIError,
  apiErrorMiddleware,
  apiFallthroughErrorMiddleware,
  apiUnauthorizedMiddleware,
  setExposeErrorHints,
} from "./errors";
import {type AddRoutes, type AuthOptions, logRequests} from "./expressServer";
import {addGitHubAuthRoutes, type GitHubAuthOptions, setupGitHubAuth} from "./githubAuth";
import {mcpFetchRoutes, meFetchRoutes, openApiFetchRoutes} from "./http/appRoutes";
import type {RouteTable} from "./http/defineRoutes";
import type {FetchPipelineOptions} from "./http/pipeline";
import {type FetchStackOptions, forwardedIp} from "./http/stack";
import {type FetchHandler, type FetchServerHandle, toFetch} from "./http/toFetch";
import {type LoggingOptions, logger, setupLogging} from "./logger";
import {type McpRequestLogAppOption, resolveMcpRequestLogOption} from "./mcp/adminTracking";
import {addMcpOAuthRoutes, addOAuthCors} from "./mcp/oauth";
import {addMcpOAuthConsentPage} from "./mcp/oauthConsentPage";
import {type McpOAuthAppOption, resolveMcpOAuthOption} from "./mcp/oauthMetadata";
import {type McpServerAppOption, mountMCPServer, resolveMcpServerOption} from "./mcp/server";
import {
  addMcpServiceTokenRoutes,
  type McpServiceTokensAppOption,
  resolveMcpServiceTokensOption,
} from "./mcp/serviceTokens";
import {jsonResponseRequestIdMiddleware} from "./middleware";
import {runStartupMigrations, type StartupMigrationsOption} from "./migrations/runner";
import {checkMongoDeployment, describeStandaloneMongo} from "./mongoDiagnosis";
import {openApiCompatMiddleware, patchAppRouterStack, patchAppUse} from "./openApiCompat";
import {openApiEtagMiddleware} from "./openApiEtag";
import {OrgsApp, type OrgsAppOptions} from "./orgs/orgsApp";
import {applyRateLimitTrustProxy} from "./rateLimit/applyTrustProxy";
import {createRateLimitStore} from "./rateLimit/createStore";
import {createRateLimitMiddleware} from "./rateLimit/middleware";
import "./nodeModules";
import {withNodeRateLimitStore} from "./rateLimit/nodeStores";
import type {RateLimitOptions} from "./rateLimit/types";
import {RealtimeApp} from "./realtime/realtimeApp";
import type {RealtimeAppOptions} from "./realtime/types";
import {
  getCurrentRequestContext,
  requestContextMiddleware,
  updateRequestContextFromRequest,
} from "./requestContext";
import {ensureSyncIndexes} from "./sync/registry";
import {SyncApp} from "./sync/syncApp";
import type {TerrenoPlugin} from "./terrenoPlugin";
import openapi from "./vendor/wesleytodd-openapi/index";
import {jsonBodyParserOptions, urlencodedBodyParserOptions} from "./webhooks/rawBody";

/** The slice of the vendored OpenAPI middleware that builds the document. */
interface OpenApiInstance {
  document: unknown;
  generateDocument: (document: unknown, router: unknown, basePath?: string) => unknown;
}

type CorsOrigin =
  | string
  | boolean
  | RegExp
  | Array<boolean | string | RegExp>
  | ((
      requestOrigin: string | undefined,
      callback: (
        err: Error | null,
        origin?: boolean | string | RegExp | Array<boolean | string | RegExp>
      ) => void
    ) => void);

// The legacy Passport setup is the only caller that needs the Passport statics, so the one
// narrowing from the app's model happens here, with the same failure `setupAuth` raises.
const isPassportUserModel = (userModel: TerrenoUserModel): userModel is PassportUserModel =>
  typeof (userModel as {createStrategy?: unknown}).createStrategy === "function";

const passportUserModel = (userModel: TerrenoUserModel): PassportUserModel => {
  if (!isPassportUserModel(userModel)) {
    throw new APIError({status: 500, title: "setupAuth userModel must have .createStrategy()"});
  }
  return userModel;
};

/**
 * Configuration options for TerrenoApp.
 */
export interface TerrenoAppOptions {
  /** Mongoose model of the app user document; any model with `admin` and optional `email` works */
  userModel: TerrenoUserModel;
  /** CORS origin configuration (default: "*") */
  corsOrigin?: CorsOrigin;
  /** Logging configuration options */
  loggingOptions?: LoggingOptions;
  /** Authentication configuration options */
  authOptions?: AuthOptions;
  /** GitHub OAuth configuration (enables GitHub authentication if provided) */
  githubAuth?: GitHubAuthOptions;
  /**
   * Legacy Passport/JWT auth. `false` mounts no Passport strategies and none of `/auth/login`,
   * `/auth/signup`, `/auth/refresh_token`, `/auth/forgotPassword`, `/auth/resetPassword`,
   * `/auth/sendVerification`, `/auth/verifyEmail`, `/resetPassword`; use Better Auth.
   * Omitted behaves as `true` and logs a warning; the default becomes `false` in Terreno 60.
   */
  legacyAuth?: boolean;
  /** Skip calling app.listen() in start() method (useful for testing) */
  skipListen?: boolean;
  /**
   * Settings for the boot report (`runDoctor`). `ignoredModels` turns on the strict-schema check
   * at boot and names the models it skips (`[]` checks every model). `syncSdkPath` is the
   * frontend's generated `syncDbSdk.ts`; when set, sync collections missing from it are reported
   * as `sync-sdk-stale`.
   */
  doctor?: {ignoredModels?: string[]; syncSdkPath?: string};
  /**
   * Already-listening HTTP server. `start()` attaches the Express app to it
   * instead of creating and binding a new server, so Cloud Run can see PORT
   * before MongoDB connect and plugin registration finish.
   */
  httpServer?: HttpServer;
  /** Sentry configuration options */
  sentryOptions?: Sentry.BunOptions;
  /** Maximum number of array items in query parameters (default: 200) */
  arrayLimit?: number;
  /** Whether to log all incoming requests (default: true) */
  logRequests?: boolean;
  /**
   * Real-time sync configuration. When provided, Socket.io and MongoDB change streams
   * are set up automatically — no need to register RealtimeApp as a separate plugin.
   *
   * Set to `true` for defaults, or pass a RealtimeAppOptions object for full control.
   */
  realtime?: boolean | RealtimeAppOptions;
  /**
   * RBAC access controller injected into model routers and `/auth/me` enrichment.
   */
  accessControl?: import("./rbac/types").AnyTerrenoAccess;
  /**
   * Multi-tenant organizations. Default off so existing single-tenant apps stay unchanged.
   * New apps from `terreno_bootstrap_app` pass `true`. Requires `accessControl` from
   * `createAccess({ organizations: true })`. Pass `{ settingsSchema }` to type and
   * validate `Organization.settings`.
   */
  organizations?: boolean | Omit<OrgsAppOptions, "access" | "userModel">;
  /**
   * Runs after CORS and before the `addMiddleware` chain and JSON body parsing.
   * Use to attach early middleware via `app.use(...)` before JSON parsing.
   */
  beforeJsonSetup?: (app: express.Application) => void;
  /**
   * Invoked after registered plugins/model routers and before `/auth/me`.
   * Receives the Express app and OpenAPI bundle for `modelRouter` / `createOpenApiBuilder` wiring.
   */
  configureApp?: AddRoutes;
  /**
   * HTTP rate limiting. On by default: omitted or `undefined` mounts the limiter with the
   * memory store and default limits (auth 20 / 15 min, api 600 / 15 min). Pass
   * `{store, limits, trustProxy, skip}` to configure it (`{}` is the same as omitting it).
   * Pass `false` to turn it off. On Cloud Run pass `trustProxy: 1` so unauthenticated
   * traffic keys by client IP. See [Rate limiting](../how-to/rate-limiting.md).
   */
  rateLimit?: RateLimitOptions | false;
  /**
   * Include `meta.hint` in error response bodies in production. Outside production hints are
   * always sent. `code`, `links.about`, and `requestId` are always sent.
   */
  exposeErrorHints?: boolean;
  /**
   * Opt-in personal MCP service tokens. `true` is `{enabled: true}`. When enabled,
   * mounts `/mcp/service-tokens` and accepts `Authorization: Bearer mcp_…` on `/mcp`.
   */
  mcpServiceTokens?: McpServiceTokensAppOption;
  /**
   * Opt-in OAuth 2.1 authorization server for `/mcp`, so remote MCP clients (Claude.ai
   * connectors, ChatGPT apps) can connect to a JWT-auth app. Off unless `enabled: true`. Mounts
   * RFC 9728 / RFC 8414 discovery, authorize + consent, token, and revocation endpoints, and makes
   * `/mcp` answer credential-less requests with a 401 challenge. Dynamic client registration is on
   * by default so clients such as Cursor can register themselves; set `dynamicClientRegistration:
   * false` to serve only clients you create. See
   * [Enable MCP OAuth](../how-to/enable-mcp-oauth.md).
   */
  mcpOAuth?: McpOAuthAppOption;
  /**
   * How `/mcp` names itself to clients. `name` (and optional `title`) are sent as `serverInfo`
   * in the `initialize` result, and with `mcpOAuth` on, `title ?? name` is served as the RFC 9728
   * `resource_name` so clients such as Claude.ai show it instead of guessing from the domain.
   * Unset keeps `serverInfo.name` `"terreno-api-mcp"` and omits `resource_name`.
   */
  mcpServer?: McpServerAppOption;
  /**
   * Opt-in log of MCP tool calls for the admin panel. `true` keeps rows 30 days. Rows hold
   * metadata only (tool, user, credential ids, duration, outcome, error class), never tool
   * arguments, results, or error text. See [Manage MCP from the admin panel](../how-to/manage-mcp-in-admin.md).
   */
  mcpRequestLog?: McpRequestLogAppOption;
  /**
   * Opt-in MCP tool registry. When true, every tool is recorded in `McpToolSetting` at startup,
   * and tools an admin switches off are hidden from `tools/list` and rejected by `tools/call`.
   */
  mcpToolSettings?: boolean;
  /**
   * When true, `/mcp` answers 401 to any request without a valid credential, including
   * `initialize` and `tools/list`. With `mcpOAuth` active the 401 carries the OAuth challenge;
   * otherwise it is a plain JSON 401. Defaults to false (anonymous catalog access).
   */
  mcpRequireAuth?: boolean;
  /**
   * Versioned MongoDB migrations. `runOnStart` defaults to false. When true, wet `up`
   * runs after listen and `ensureSyncIndexes`. Production still requires
   * `ALLOW_MIGRATIONS=true`.
   */
  migrations?: StartupMigrationsOption;
}

/**
 * Fluent API for building Express applications with Terreno framework.
 *
 * TerrenoApp is the supported way to assemble the Terreno Express stack.
 * Build applications by registering model routers and plugins (and/or
 * `configureApp`), then calling `start()` to listen.
 *
 * The middleware stack is configured in this order:
 * 1. CORS
 * 2. Optional `beforeJsonSetup` (configure the app before JSON parsing)
 * 3. Custom middleware (via addMiddleware)
 * 4. JSON and urlencoded body parsers (stash `req.rawBody`)
 * 5. Auth routes (/auth/login, /auth/signup, etc.)
 * 6. JWT authentication setup
 * 7. Request logging
 * 8. Sentry scopes
 * 9. OpenAPI middleware (including JSON `requestId` on object responses)
 * 10. GitHub OAuth routes (if enabled)
 * 11. Configuration app (if any)
 * 12. Registered model routers and plugins
 * 13. Optional `configureApp` callback
 * 14. /auth/me routes
 * 15. Error handling middleware
 *
 * @example
 * ```typescript
 * // Basic usage with model routers
 * const todoRouter = modelRouter("/todos", Todo, {
 *   permissions: { list: [Permissions.IsAuthenticated], ... },
 * });
 *
 * const app = new TerrenoApp({ userModel: User })
 *   .register(todoRouter)
 *   .register(new HealthApp())
 *   .start();
 * ```
 *
 * @example
 * ```typescript
 * // With custom middleware
 * const app = new TerrenoApp({
 *   userModel: User,
 *   corsOrigin: ["https://app.example.com"],
 *   loggingOptions: { logRequests: true },
 *   githubAuth: {
 *     clientId: process.env.GITHUB_CLIENT_ID!,
 *     clientSecret: process.env.GITHUB_CLIENT_SECRET!,
 *     callbackURL: process.env.GITHUB_CALLBACK_URL!,
 *   },
 * })
 *   .addMiddleware((req, res, next) => {
 *     res.setHeader("X-Custom-Header", "value");
 *     next();
 *   })
 *   .register(todoRouter)
 *   .register(userRouter)
 *   .start();
 * ```
 *
 * @see TerrenoPlugin for creating reusable plugins
 * @see modelRouter for creating CRUD route registrations
 */
const EXPRESS_ONLY_PATH = /^\/(oauth(\/|$)|\.well-known\/oauth-|mcp\/service-tokens)/;

/** The OpenAPI document without the Express-only MCP OAuth and service-token paths. */
export const withoutExpressOnlyPaths = (document: unknown): unknown => {
  const spec = document as {paths?: Record<string, unknown>} | undefined;
  if (!spec?.paths) {
    return document;
  }
  const paths = Object.fromEntries(
    Object.entries(spec.paths).filter(([path]) => !EXPRESS_ONLY_PATH.test(path))
  );
  return {...spec, paths};
};

export class TerrenoApp {
  private options: TerrenoAppOptions;
  private registrations: (ModelRouterRegistration | TerrenoPlugin)[] = [];
  private middlewareFns: (express.RequestHandler | ((app: express.Application) => void))[] = [];
  private configurationApp: ConfigurationApp | null = null;
  private readonly adminEvents = new EventEmitter();
  private builtApp?: {app: express.Application; oapi: OpenApiInstance};
  /** Routes `build()` mounts itself (browser logs, auth recovery), kept for `fetchSetup`. */
  private builtInFetchRoutes: RouteTable["routes"] = [];
  private bootPromise: Promise<void> = Promise.resolve();

  /**
   * Create a new TerrenoApp builder.
   *
   * @param options - Application configuration options including user model and auth settings
   */
  constructor(options: TerrenoAppOptions) {
    this.options = options;
    this.adminEvents.setMaxListeners(50);
  }

  /**
   * Register a model router or plugin with the application.
   *
   * Model routers are created with `modelRouter("/path", Model, options)` and
   * provide CRUD endpoints. Plugins implement `TerrenoPlugin` interface and
   * can register custom routes and middleware.
   *
   * Registrations are mounted in the order they are added.
   *
   * @param registration - A ModelRouterRegistration from modelRouter() or a TerrenoPlugin instance
   * @returns This TerrenoApp instance for method chaining
   *
   * @example
   * ```typescript
   * const todoRouter = modelRouter("/todos", Todo, options);
   * const healthPlugin = new HealthApp({ path: "/health" });
   *
   * app.register(todoRouter).register(healthPlugin);
   * ```
   */
  register(registration: ModelRouterRegistration | TerrenoPlugin): this {
    this.registrations.push(registration);
    return this;
  }

  /** The options this app was created with, for `runDoctor`. */
  getOptions(): Readonly<TerrenoAppOptions> {
    return this.options;
  }

  /** How many `addMiddleware` entries are set, for `runDoctor`. */
  getMiddlewareCount(): number {
    return this.middlewareFns.length;
  }

  /**
   * Returns registered model routers and plugins in mount order.
   */
  getRegistrations(): readonly (ModelRouterRegistration | TerrenoPlugin)[] {
    return this.registrations;
  }

  /**
   * The RBAC access control passed as `accessControl`, if any.
   */
  getAccessControl(): TerrenoAppOptions["accessControl"] {
    return this.options.accessControl;
  }

  /**
   * Whether legacy Passport/JWT auth is on. False only when `legacyAuth: false` was set;
   * sockets and MCP use it to refuse `TOKEN_SECRET` JWTs.
   */
  isLegacyAuthEnabled(): boolean {
    return this.options.legacyAuth !== false;
  }

  /**
   * The application user model this app authenticates against.
   */
  getUserModel(): TerrenoAppOptions["userModel"] {
    return this.options.userModel;
  }

  /**
   * Returns only TerrenoPlugin registrations (excludes model routers).
   */
  getPlugins(): TerrenoPlugin[] {
    return this.registrations.filter(
      (registration): registration is TerrenoPlugin => !this.isModelRouterRegistration(registration)
    );
  }

  on(event: TerrenoAppAdminEvent, listener: (payload: AdminChangeEvent) => void): this {
    this.adminEvents.on(event, listener);
    return this;
  }

  off(event: TerrenoAppAdminEvent, listener: (payload: AdminChangeEvent) => void): this {
    this.adminEvents.off(event, listener);
    return this;
  }

  /** @internal Emits scrubbed admin model change events from modelRouter hooks. */
  emitAdminModelChanged(payload: AdminChangeEvent): void {
    this.adminEvents.emit("admin:model.changed", payload);
  }

  /**
   * Add custom Express middleware to the application.
   *
   * Middleware is added BEFORE JSON body parsing and authentication setup,
   * allowing you to modify incoming requests early in the middleware stack.
   *
   * @param fn - Express middleware function or a function that configures the app
   * @returns This TerrenoApp instance for method chaining
   *
   * @example
   * ```typescript
   * app.addMiddleware((req, res, next) => {
   *   res.setHeader("X-Request-ID", req.id);
   *   next();
   * });
   * ```
   */
  addMiddleware(fn: express.RequestHandler | ((app: express.Application) => void)): this {
    this.middlewareFns.push(fn);
    return this;
  }

  /**
   * Register a configuration model with the application.
   *
   * Adds configuration management endpoints that expose the model's schema
   * as metadata, and provide GET/PATCH endpoints for reading and updating
   * the singleton configuration document. Nested subschemas become separate
   * sections in the admin UI.
   *
   * All configuration endpoints require admin authentication.
   *
   * @param model - Mongoose model with configurationPlugin applied
   * @param options - Optional configuration (basePath, fieldOverrides)
   * @returns This TerrenoApp instance for method chaining
   *
   * @example
   * ```typescript
   * const app = new TerrenoApp({ userModel: User })
   *   .configure(AppConfig)
   *   .register(todoRouter)
   *   .start();
   * ```
   */
  configure(model: ConfigurationModelLike, options?: Omit<ConfigurationAppOptions, "model">): this {
    this.configurationApp = new ConfigurationApp({model, ...options});
    return this;
  }

  /**
   * Build the Express application without starting the server.
   *
   * Configures the complete middleware stack including:
   * - CORS, JSON parsing, JWT decode, HTTP rate limiting (unless `rateLimit: false`), auth routes
   * - Better Auth session (when BetterAuthApp is registered) before the limiter
   * - Logging, Sentry, OpenAPI, model routers and plugins
   * - Error handling middleware
   *
   * Use this method when you need the Express app instance for testing
   * or custom server setup. For normal use, call `start()` instead.
   *
   * @returns Configured Express application instance
   *
   * @example
   * ```typescript
   * const app = new TerrenoApp({ userModel: User })
   *   .register(todoRouter)
   *   .build();
   *
   * // Use app for testing with supertest
   * await request(app).get("/todos").expect(200);
   * ```
   */
  build(): express.Application {
    setupLogging(this.options.loggingOptions);

    const app = express();
    const options = this.options;
    const legacyAuth = options.legacyAuth !== false;
    if (options.legacyAuth === undefined) {
      logger.warn(
        "TerrenoApp `legacyAuth` is not set: legacy Passport/JWT auth stays on. Set `legacyAuth: true` to keep it or `false` to use Better Auth only; the default becomes false in Terreno 60."
      );
    }
    if (!legacyAuth && options.githubAuth) {
      throw new APIError({status: 500, title: "githubAuth requires legacyAuth"});
    }
    if (!legacyAuth && !findBetterAuthProvider(this.registrations)) {
      logger.warn(
        "TerrenoApp `legacyAuth` is false and no BetterAuthApp is registered: no auth provider will populate req.user."
      );
    }
    // A BetterAuthApp registered without its own userModel uses the app's, before its Better Auth
    // instance exists, so the app User guard and sync are installed with it.
    const betterAuthProvider = findBetterAuthProvider(this.registrations);
    betterAuthProvider?.adoptUserModel?.(options.userModel);
    // Resolve first so a misconfigured issuer or consent URL fails at boot.
    const mcpServer = resolveMcpServerOption(options.mcpServer);
    const mcpOAuth = resolveMcpOAuthOption(options.mcpOAuth, {
      betterAuthTwoFactor: Boolean(betterAuthProvider?.getBetterAuthConfig?.()?.twoFactor),
      resourceName: mcpServer?.title ?? mcpServer?.name,
    });

    // Record mount paths on layers for Express 5 → OpenAPI compat
    patchAppUse(app);

    app.set("query parser", (str: string) =>
      qs.parse(str, {arrayLimit: options.arrayLimit ?? 200})
    );

    app.use(requestContextMiddleware);

    // The OAuth endpoints are open to any origin and must answer preflight before the app-wide
    // cors() below, which ends OPTIONS requests with the app's own origin list.
    if (mcpOAuth) {
      addOAuthCors(app);
    }
    app.use(cors({credentials: true, origin: options.corsOrigin ?? "*"}));

    if (options.beforeJsonSetup) {
      options.beforeJsonSetup(app);
    }

    // Apply custom middleware before JSON parsing
    for (const fn of this.middlewareFns) {
      if (fn.length <= 3) {
        // express.RequestHandler (req, res, next)
        app.use(fn as express.RequestHandler);
      } else {
        // Function that receives the app
        (fn as (app: express.Application) => void)(app);
      }
    }

    app.use(express.json(jsonBodyParserOptions));
    app.use(express.urlencoded(urlencodedBodyParserOptions) as unknown as express.RequestHandler);

    // JWT decode before rate limiting so authenticated keys use userId.
    // Auth routes mount after the limiter so login is in the auth bucket.
    if (legacyAuth) {
      setupAuth(app, passportUserModel(options.userModel));
    }
    app.use((req, res, next) => {
      updateRequestContextFromRequest(req, res);
      next();
    });

    const betterAuthForLimiter = findBetterAuthProvider(this.registrations);
    if (betterAuthForLimiter?.ensureAuth) {
      const auth = betterAuthForLimiter.ensureAuth();
      app.use(createBetterAuthSessionMiddleware(auth, options.userModel));
      betterAuthForLimiter.markSessionMiddlewareMounted?.();
    }

    // Rate limiting is on unless the app passes `rateLimit: false`.
    const rateLimitOptions = options.rateLimit === false ? undefined : (options.rateLimit ?? {});
    if (rateLimitOptions) {
      const betterAuthBasePath =
        rateLimitOptions.betterAuthBasePath ?? betterAuthForLimiter?.getBetterAuthBasePath?.();
      const rateLimit = withNodeRateLimitStore({
        ...rateLimitOptions,
        ...(betterAuthBasePath ? {betterAuthBasePath} : {}),
      });
      applyRateLimitTrustProxy(app, rateLimit);
      const store = createRateLimitStore(rateLimit);
      app.use(createRateLimitMiddleware(store, rateLimit));
    }

    const builtInFetchRoutes = [...(addTerrenoDevBrowserLogsRoute(app)?.routes ?? [])];

    if (!options.authOptions) {
      options.authOptions = {};
    }
    const authOptions = options.authOptions;
    // The OpenAPI generator walks the router stack on each /openapi.json request, so the
    // instance can exist before it is mounted below. Auth routes need it to document themselves.
    const oapi = openapi({
      info: {
        description: "Generated docs from an Express api",
        title: "Express Application",
        version: "1.0.0",
      },
      openapi: "3.0.0",
    });
    this.builtApp = {app, oapi};
    if (legacyAuth) {
      builtInFetchRoutes.push(
        ...addAuthRoutes(app, passportUserModel(options.userModel), authOptions, oapi).routes
      );
    }
    this.builtInFetchRoutes = builtInFetchRoutes;

    if (options.logRequests !== false && options.loggingOptions?.logRequests !== false) {
      app.use(logRequests);
    }

    // Store logging options on the response locals
    app.use((_req, res, next) => {
      res.locals.loggingOptions = options.loggingOptions;
      next();
    });

    // Sentry scopes
    app.use((req: express.Request, _res: express.Response, next: express.NextFunction) => {
      const context = getCurrentRequestContext();
      const transactionId = req.header("X-Transaction-ID");
      const sessionId = context?.sessionId ?? req.header("X-Session-ID");
      if (context?.requestId) {
        Sentry.getCurrentScope().setTag("request_id", context.requestId);
      }
      if (transactionId) {
        Sentry.getCurrentScope().setTag("transaction_id", transactionId);
      }
      if (sessionId) {
        Sentry.getCurrentScope().setTag("session_id", sessionId);
      }
      if (req.user?._id) {
        Sentry.getCurrentScope().setTag("user", String(req.user._id));
      }
      next();
    });

    // OpenAPI
    app.use(openApiCompatMiddleware);
    app.use(openApiEtagMiddleware);
    app.use(jsonResponseRequestIdMiddleware);
    app.use(oapi);

    if (process.env.ENABLE_SWAGGER === "true") {
      app.use("/swagger", oapi.swaggerui());
    }

    // GitHub OAuth
    if (options.githubAuth) {
      setupGitHubAuth(app, passportUserModel(options.userModel), options.githubAuth);
      addGitHubAuthRoutes(
        app,
        passportUserModel(options.userModel),
        options.githubAuth,
        options.authOptions
      );
    }

    // Mount configuration app if configured
    if (this.configurationApp) {
      this.configurationApp.register(app);
    }

    // Mount registered model routers and plugins
    for (const registration of this.registrations) {
      if (this.isModelRouterRegistration(registration)) {
        const router = registration._buildWithContext({
          accessControl: options.accessControl,
          app,
          openApi: oapi,
          routePath: registration.path,
          terrenoApp: this,
        });
        app.use(registration.path, router);
      } else {
        registration.register(app, oapi, this);
      }
    }

    // Mount MCP at POST /mcp when any model opted in or a custom tool was registered.
    const betterAuth = getProvidedBetterAuth(findBetterAuthProvider(this.registrations));
    if (betterAuth) {
      authOptions.syncPasswordResetToBetterAuth = async (user, password): Promise<void> => {
        await applyJwtPasswordResetToBetterAuth(betterAuth, user, password);
      };
      authOptions.verifyBetterAuthPassword = async (user, password) => {
        return verifyBetterAuthCredentialPassword(
          betterAuth,
          user as {betterAuthId?: string},
          password
        );
      };
    }
    const mcpServiceTokens = resolveMcpServiceTokensOption(options.mcpServiceTokens);
    if (mcpServiceTokens.enabled) {
      addMcpServiceTokenRoutes(app, {
        openApi: oapi,
        publicMcpUrl: mcpServiceTokens.publicMcpUrl,
      });
    }
    if (mcpOAuth) {
      addMcpOAuthRoutes(app, {
        betterAuth,
        oauth: mcpOAuth,
        openApi: oapi,
        userModel: options.userModel,
      });
      if (mcpOAuth.consent.mode === "builtin" || mcpOAuth.clientIdMetadataDocuments?.isEnabled) {
        // /oauth/authorize redirects here, so builtin mode without the page must not boot.
        if (!betterAuth) {
          throw new APIError({
            code: "mcp-oauth-misconfigured",
            detail:
              'mcpOAuth.consent.mode "builtin" needs a registered BetterAuthApp that provides a Better Auth instance',
            status: 500,
            title: "MCP OAuth is misconfigured",
          });
        }
        addMcpOAuthConsentPage(app, {betterAuth, oauth: mcpOAuth, userModel: options.userModel});
      }
    }
    mountMCPServer(app, {
      betterAuth,
      legacyAuth,
      mcpOAuth,
      mcpServiceTokens: mcpServiceTokens.enabled,
      requestLog: resolveMcpRequestLogOption(options.mcpRequestLog),
      requireAuth: options.mcpRequireAuth === true,
      serverInfo: mcpServer,
      toolSettings: options.mcpToolSettings === true,
      userModel: options.userModel,
    });

    if (options.configureApp) {
      options.configureApp(app, {openApi: oapi});
    }

    // /auth/me must be registered after plugins so that session middleware
    // (e.g. Better Auth) has a chance to populate req.user first.
    addMeRoutes(app, options.userModel, options.authOptions, options.accessControl, oapi);

    Sentry.setupExpressErrorHandler(app);

    // Error middleware
    app.use(apiUnauthorizedMiddleware);
    setExposeErrorHints(this.options.exposeErrorHints === true);
    app.use(apiErrorMiddleware);

    app.use(apiFallthroughErrorMiddleware);

    return app;
  }

  /**
   * The OpenAPI document of the built app. It is generated from the route table the Express
   * build walks, so a fetch-only server builds the app once, on the first request.
   */
  openApiDocument(): unknown {
    if (!this.builtApp) {
      this.build();
    }
    const {app, oapi} = this.builtApp as NonNullable<typeof this.builtApp>;
    patchAppRouterStack(app);
    const router = (app as unknown as {_router?: unknown; router?: unknown})._router ?? app.router;
    oapi.document = oapi.generateDocument(oapi.document, router, undefined);
    return oapi.document;
  }

  /**
   * The whole app as a standard `(Request) => Response` handler, for `Bun.serve({fetch: app.fetch})`
   * or Node. It builds Express internally, so Workers export `toFetch(routeTable)` instead. It is an arrow property
   * because runtimes pass it unbound. The app is set up on the first request.
   */
  fetch = (request: Request, server?: FetchServerHandle): Promise<Response> => {
    this.fetchHandler ??= toFetch(this);
    return this.fetchHandler(request, server);
  };

  private fetchHandler?: FetchHandler;

  /**
   * What `toFetch(app)` serves: the route table (Better Auth, `/auth/me`, `/openapi.json`, sync,
   * MCP, and every registered model router and plugin that has fetch routes), plus the pipeline
   * and middleware-stack options this app was configured with. Express-only plugins are left
   * out and logged.
   */
  fetchSetup(): {
    boot: () => Promise<void>;
    pipeline: FetchPipelineOptions;
    stack: FetchStackOptions;
    table: RouteTable;
  } {
    const options = this.options;
    const legacyAuth = options.legacyAuth !== false;
    const betterAuthProvider = findBetterAuthProvider(this.registrations);
    betterAuthProvider?.adoptUserModel?.(options.userModel);
    const betterAuth = getProvidedBetterAuth(betterAuthProvider);
    // Plugins build their route tables in `register`, so an unbuilt app is built first. A build
    // failure waits for the boot check, so it is reported with every other problem at once.
    if (!this.builtApp) {
      try {
        this.build();
      } catch (error) {
        return {
          boot: () => this.fetchBoot(error),
          pipeline: {},
          stack: {},
          table: {routes: []},
        };
      }
    }
    const routes: RouteTable["routes"] = [
      ...this.builtInFetchRoutes,
      ...(this.configurationApp?.fetchRoutes.routes ?? []),
    ];
    for (const registration of this.registrations) {
      if (this.isModelRouterRegistration(registration)) {
        routes.push(...registration.fetchRoutes.routes);
        continue;
      }
      if (!registration.fetchRoutes) {
        logger.warn(
          `[fetch] ${registration.constructor.name} is Express-only and is not served by toFetch`
        );
        continue;
      }
      const pluginRoutes = registration.fetchRoutes;
      routes.push(
        ...(typeof pluginRoutes === "function" ? pluginRoutes.call(registration) : pluginRoutes)
          .routes
      );
    }
    routes.push(
      ...meFetchRoutes({
        accessControl: options.accessControl,
        authOptions: options.authOptions,
        userModel: options.userModel,
      }).routes,
      ...openApiFetchRoutes(() => withoutExpressOnlyPaths(this.openApiDocument())).routes,
      // MCP OAuth and service tokens are Express-only (doctor reports them), so the fetch MCP
      // route neither accepts their tokens nor sends an OAuth challenge pointing at routes that
      // are not served.
      ...mcpFetchRoutes({
        betterAuth,
        legacyAuth,
        mcpOAuth: undefined,
        mcpServiceTokens: false,
        requestLog: resolveMcpRequestLogOption(options.mcpRequestLog),
        requireAuth: options.mcpRequireAuth === true,
        toolSettings: options.mcpToolSettings === true,
        userModel: options.userModel,
      }).routes
    );
    const rateLimit =
      options.rateLimit === false
        ? false
        : withNodeRateLimitStore({
            ...(options.rateLimit ?? {}),
            ...(betterAuthProvider?.getBetterAuthBasePath
              ? {betterAuthBasePath: betterAuthProvider.getBetterAuthBasePath()}
              : {}),
          });
    return {
      boot: () => this.fetchBoot(),
      pipeline: {
        app: this.builtApp?.app,
        arrayLimit: options.arrayLimit,
        betterAuth,
        ip: (request, peer) =>
          forwardedIp({peer, request, trustProxy: (options.rateLimit || undefined)?.trustProxy}),
        legacyAuth,
        userModel: options.userModel,
      },
      stack: {corsOrigin: options.corsOrigin as FetchStackOptions["corsOrigin"], rateLimit},
      table: {routes},
    };
  }

  /**
   * Build the Express application and start listening on the configured port.
   *
   * Calls `build()` to configure the application, then starts an HTTP server
   * listening on the port specified by the `PORT` environment variable (default: 9000).
   * If `skipListen` option is true, the app is built but the server is not started.
   *
   * @returns Configured Express application instance
   *
   * @throws Process exits with code 1 if the server fails to start
   *
   * @example
   * ```typescript
   * // Start server on port 3000
   * process.env.PORT = "3000";
   * const app = new TerrenoApp({ userModel: User })
   *   .register(todoRouter)
   *   .start();
   * ```
   */
  start(): express.Application {
    if (this.options.organizations) {
      if (!this.options.accessControl) {
        throw new APIError({
          status: 500,
          title:
            "TerrenoApp organizations requires accessControl from createAccess({ organizations: true })",
        });
      }
      const hasOrgsPlugin = this.registrations.some(
        (registration) =>
          !this.isModelRouterRegistration(registration) && registration instanceof OrgsApp
      );
      if (!hasOrgsPlugin) {
        const orgConfig =
          typeof this.options.organizations === "object" ? this.options.organizations : {};
        // Org-admins get member recovery routes only when the app registered AccountSecurityApp.
        const accountSecurity =
          orgConfig.accountSecurity ??
          this.registrations.find(
            (registration): registration is AccountSecurityApp =>
              !this.isModelRouterRegistration(registration) &&
              registration instanceof AccountSecurityApp
          );
        this.register(
          new OrgsApp({
            ...orgConfig,
            access: this.options.accessControl,
            accountSecurity,
            userModel: this.options.userModel,
          })
        );
      }
    }

    // If realtime option is set, auto-register the RealtimeApp plugin
    if (this.options.realtime) {
      const hasRealtimePlugin = this.registrations.some(
        (r) => !this.isModelRouterRegistration(r) && r instanceof RealtimeApp
      );
      if (!hasRealtimePlugin) {
        const realtimeConfig =
          typeof this.options.realtime === "object" ? this.options.realtime : {};
        this.register(
          new RealtimeApp({
            ...realtimeConfig,
            // Task 9.21 (D2): default the socket full-user load to this app's own user
            // model. Without it socket authorization falls back to the synthetic
            // JWT-claim user, which trusts the token's `admin` over the database and
            // carries no membership fields for tenant-scoped sync.
            userModel: realtimeConfig.userModel ?? (this.options.userModel as never),
          })
        );
      }
    }

    const app = this.build();
    this.bootPromise = this.completeStart(app);
    if (!this.options.skipListen) {
      void this.bootPromise.catch((error: unknown) => {
        const stack = error instanceof Error ? error.stack : String(error);
        logger.error(`Error trying to start HTTP server: ${error}\n${stack}`);
        process.exit(1);
      });
    }
    return app;
  }

  /**
   * Resolves after startup migrations (and listen, unless `skipListen`).
   * Tests with `skipListen` should await this instead of assuming `start()` is idle.
   */
  whenReady(): Promise<void> {
    return this.bootPromise;
  }

  private completeStart = async (app: express.Application): Promise<void> => {
    if (!this.options.skipListen) {
      const port = process.env.PORT || "9000";
      const existingServer = this.options.httpServer;
      const server = existingServer ?? createServer(app);
      if (existingServer) {
        existingServer.removeAllListeners("request");
        existingServer.on("request", app);
      }
      for (const reg of this.registrations) {
        if (!this.isModelRouterRegistration(reg) && typeof reg.onServerCreated === "function") {
          reg.onServerCreated(server);
        }
      }
      // Bind PORT before index/migration work so Cloud Run's startup probe can
      // succeed while `ensureSyncIndexes` still runs. whenReady() still waits.
      if (!existingServer) {
        server.listen(port, () => {
          logger.info(`Listening on port ${port}`);
        });
      } else {
        logger.info(`Listening on port ${port}`);
      }
      await this.warnIfStandaloneMongo();
      await ensureSyncIndexes();
    }
    logDoctorReport(await runDoctor(this, {strictModels: this.checksStrictModelsAtBoot()}));
    await this.runMigrationsOnce();
  };

  private startupMigrations?: Promise<unknown>;

  /** Startup migrations run once per app, whether `start()` or the first fetch gets there first. */
  private runMigrationsOnce = (): Promise<unknown> => {
    this.startupMigrations ??= runStartupMigrations({
      migrations: this.options.migrations,
      mongoose,
    });
    return this.startupMigrations;
  };

  // An app fails boot on a non-strict model today only when it calls `checkModelsStrict` itself,
  // so the boot report includes that check only for an app that named its `ignoredModels`.
  private checksStrictModelsAtBoot = (): boolean =>
    this.options.doctor?.ignoredModels !== undefined;

  /**
   * The `toFetch` boot check: logs the report and throws the whole list when an error blocks the
   * boot. `buildError` is what `build()` threw, rethrown when the doctor found nothing to add.
   */
  private fetchBoot = async (buildError?: unknown): Promise<void> => {
    const problems = await runDoctor(this, {
      strictModels: this.checksStrictModelsAtBoot(),
      transport: "fetch",
    });
    logDoctorReport(problems);
    if (hasBootBlockers(problems)) {
      const count = problems.filter((problem) => problem.severity === "error").length;
      throw new APIError({
        detail: describeDoctorErrors(problems),
        status: 500,
        title: `Boot failed with ${count} problem${count === 1 ? "" : "s"}`,
      });
    }
    if (buildError !== undefined) {
      throw buildError;
    }
    // The first request waits for startup migrations, as `start()` does before it serves.
    await this.runMigrationsOnce();
  };

  /** Logs one error when sync or realtime is registered on a Mongo that is not a replica set. */
  private warnIfStandaloneMongo = async (): Promise<void> => {
    const needsReplicaSet = this.registrations.some(
      (reg) =>
        !this.isModelRouterRegistration(reg) &&
        (reg instanceof SyncApp || reg instanceof RealtimeApp)
    );
    if (!needsReplicaSet || mongoose.connection.readyState !== 1) {
      return;
    }
    try {
      const {isReplicaSet} = await checkMongoDeployment();
      if (!isReplicaSet) {
        const {host, port} = mongoose.connection;
        logger.error(describeStandaloneMongo(`${host}:${port}`));
      }
    } catch (error) {
      logger.debug(`Mongo deployment check failed: ${error}`);
    }
  };

  private isModelRouterRegistration(
    registration: ModelRouterRegistration | TerrenoPlugin
  ): registration is ModelRouterRegistration {
    return (registration as ModelRouterRegistration).__type === "modelRouter";
  }
}
