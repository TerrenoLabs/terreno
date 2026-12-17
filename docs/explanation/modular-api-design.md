# Modular API Design

**Status**: Shipped. `TerrenoApp` replaced `setupServer()`, which was removed in 0.21.0. This page records why the design changed.

## The Problem

As Terreno grew, the `setupServer()` function became increasingly difficult to extend and customize. When setting up new backends, several pain points emerge:

1. **Configuration scattered across environment variables and options** — Some settings come from env vars (tokens, secrets), others from the options object, making it unclear what needs to be configured

2. **All-or-nothing middleware** — Built-in middleware (CORS, body parsing, auth) can't be disabled or customized without editing the framework code

3. **Limited extensibility** — Adding features like an admin panel requires touching multiple places in the middleware stack, making installation instructions tedious and error-prone

4. **No lifecycle hooks** — Can't inject custom logic at precise points in server initialization or request handling

5. **Rigid architecture** — Hard to build modular "apps" (like Django apps) that can be installed with a single call

## The Solution: TerrenoApp

The new `TerrenoApp` class addresses these issues with a **fluent builder API** inspired by Django and modern Node.js frameworks:

``````typescript
const app = TerrenoApp.create({
  auth: {
    userModel: User,
    token: {secret: process.env.TOKEN_SECRET!, issuer: "myapp"},
  },
  middleware: {
    cors: {enabled: true, origin: ["https://myapp.com"]},
    helmet: {enabled: true},
    rateLimit: {enabled: true, max: 100},
  },
  health: {
    enabled: true,
    check: async () => ({healthy: true, uptime: process.uptime()}),
  },
})
  .addModelRouter("/todos", Todo, {list: [IsAuthenticated]})
  .addRoute("/webhooks", webhookRouter)
  .enableWebSocket({path: "/ws"})
  .start();
``````

### Key Improvements

#### 1. Configuration over Environment Variables

All settings are explicit options, not env vars. This makes configuration:
- **Discoverable**: TypeScript autocomplete shows all available options
- **Testable**: Easy to swap configurations between environments
- **Documented**: JSDoc on each option explains its purpose

Environment variables can still be used, but they're passed in explicitly:

``````typescript
auth: {
  token: {
    secret: process.env.TOKEN_SECRET!,  // Explicit, not implicit
    issuer: process.env.TOKEN_ISSUER!,
  },
}
``````

#### 2. Toggleable Middleware

Every piece of built-in middleware can be enabled, disabled, or customized:

``````typescript
middleware: {
  cors: false,                    // Disable entirely
  json: {limit: "10mb"},          // Customize
  helmet: {enabled: true},        // Enable with defaults
  rateLimit: {                    // Enable with custom config
    windowMs: 15 * 60 * 1000,
    max: 100,
  },
}
``````

#### 3. Comprehensive Hooks

Hooks allow custom logic at every stage:

``````typescript
hooks: {
  onAppCreated: (app) => {
    // Just after Express app created
  },
  onAuthReady: (app) => {
    // After auth middleware configured, before routes
  },
  onRoutesReady: (app) => {
    // After all routes added, before error handlers
  },
  onReady: (app) => {
    // App fully configured, before listening
  },
  onListening: (server, port) => {
    // Server started
  },
  onRequest: (req, res) => {
    // On every incoming request
  },
  onError: (error, req, res) => {
    // On every error
  },
  onShutdown: async () => {
    // On graceful shutdown
  },
}
``````

These hooks enable advanced use cases like:
- Custom admin-only auth checks inserted after built-in auth
- Request-level metrics and tracing
- Cleanup tasks on shutdown (close DB connections, flush logs)

#### 4. Fluent API

Instead of a single large options object, configuration happens through chained method calls:

``````typescript
TerrenoApp.create({auth, middleware})
  .addModelRouter("/users", User, permissions)
  .addModelRouter("/posts", Post, permissions)
  .addRoute("/webhooks", webhookRouter)
  .addMiddleware(customMiddleware, {path: "/admin"})
  .enableWebSocket({path: "/ws"})
  .start();
``````

This is:
- **More readable**: Each line is a clear intent
- **More flexible**: Add routes and middleware in any order
- **Easier to extend**: New methods can be added without breaking existing code

#### 5. Foundation for Modular Apps

The new architecture enables installable "apps" (like Django's app system):

``````typescript
import {AdminApp} from "@terreno/admin-backend";
import {BetterAuthApp, TerrenoApp} from "@terreno/api";

new TerrenoApp({legacyAuth: false, userModel: User})
  .register(new BetterAuthApp({config: betterAuthConfig, userModel: User}))
  .register(todoRouter) // a modelRouter with an `admin` option appears in the admin panel
  .register(new AdminApp({}))
  .start();
``````

This would be nearly impossible with `setupServer()` because installing an app requires:
- Adding routes at a specific point in the stack
- Registering middleware
- Adding hooks for initialization
- Merging OpenAPI specs

With TerrenoApp, an "app" is a plugin object passed to `.register()`, which receives the Express app and adds its routes and middleware.

#### 6. One collection catalog for surfaces

`modelRouter` registers each collection once in an in-memory **collection catalog** keyed by route path (for example `/todos`). The record holds the Mongoose model, `ModelRouterOptions`, and which surfaces are active (`mcp`, `sync`). TerrenoApp option enrichment calls `replaceCollectionOptions` once per path after RBAC injects `accessControl`.

MCP and sync read **views** of that catalog — they do not keep separate option arrays. `registerMCPModel`, `registerSync`, and the `update*RegistryOptions` helpers remain as wrappers for tests and legacy callers. `clearMCPRegistry` and `clearSyncRegistry` clear the **whole** catalog so tests cannot leave a stale MCP entry after a sync-only clear. The legacy realtime surface (`modelRouter` `realtime`, `registerRealtime`, `clearRealtimeRegistry`) was removed in Terreno 58.

Custom MCP tools stay on a separate list; they are not collections. Sync schema validation and index enqueue still run when a collection first opts into `sync`.

## Design Principles

### 1. Explicit over Implicit

Settings are passed in, not read from global state (env vars). This makes dependencies clear and testing easier.

### 2. Composable over Monolithic

Features are added via method calls, not configured via a mega-options object. This allows fine-grained control.

### 3. Progressive Disclosure

Simple cases are simple:

``````typescript
TerrenoApp.create({auth: {userModel: User, token: {...}}})
  .addModelRouter("/todos", Todo, {list: [IsAuthenticated]})
  .start();
``````

Complex cases are possible:

``````typescript
TerrenoApp.create({auth, middleware, health, logging, hooks})
  .addModelRouter("/todos", Todo, {...})
  .addRoute("/webhooks", webhookRouter, {openapi: {...}})
  .addMiddleware(customMiddleware, {position: "afterAuth"})
  .addErrorHandlingMiddleware(sentryErrorHandler)
  .enableWebSocket({path: "/ws", authenticate, onConnection, onMessage})
  .start();
``````

### 4. Backward Compatibility (Initially)

The implementation plan originally aimed for backward compatibility with `setupServer()`, but the final design made this a **breaking change** on purpose:

- Allows cleaner architecture without maintaining two code paths
- Forces migration to better patterns
- Provides opportunity to fix long-standing API warts

`setupServer()` was removed in 0.21.0 (#795). The `terreno_migrate_to_terreno_app` MCP prompt walks an older server through the move.

## modelRouter on the fetch core

`modelRouter("/path", Model, options)` compiles its create, list, read, patch, put, delete, array,
and bulk routes into `registration.fetchRoutes` (`api/src/modelRouterRoutes.ts`, `bulk.ts`). Both
adapters run those entries: `toFetch(registration)` serves them directly, and the Express router
`TerrenoApp` mounts adds authentication and OpenAPI middleware, then calls the same handler through
`routeToExpressHandler`. `endpoints(router)` still receives the Express router, so it works only
under `toExpress`. Array operations compute the new array and hand it to `executeUpdate`, so hooks,
RBAC guards, the save, and `postUpdate` are the executor's. A router whose `access` waits for the
app's `accessControl` serves only its actions through `toFetch` until `TerrenoApp` builds it.

## Learn More

- 📖 [Implementation plan](../implementationPlans/ModularAPI.md) — Full technical specification
- 💬 [GitHub PR #149](https://github.com/TerrenoLabs/terreno/pull/149) — Discussion and feedback

## Related

- [Configuration system](configuration-system.md) — Runtime configuration with database persistence
- [Authentication architecture](authentication.md) — How JWT and OAuth work in Terreno
