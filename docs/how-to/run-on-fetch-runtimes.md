# How to run on fetch runtimes

`TerrenoApp` exposes the whole app as a standard `(Request) => Promise<Response>` handler, and
`toFetch(routeTable)` serves a route table with no Express at all. Pick by runtime:

| Runtime | Export | Express in the bundle |
| --- | --- | --- |
| Bun.serve, Node | `app.fetch` (the whole app) | Yes. `TerrenoApp` builds its Express app once, on the first request, so plugins and OpenAPI work as under Express. |
| Workers, other fetch-only runtimes | `toFetch(routeTable)` | No. |

## 1. Export the handler

```typescript
import {defineRoutes, TerrenoApp, toFetch} from "@terreno/api";

// Bun.serve or Node: the whole app.
const app = new TerrenoApp({userModel: User}).register(todoRouter);
Bun.serve({fetch: app.fetch, port: 4000});

// Workers: a route table, with no Express in the bundle (the workerd test does this).
const routes = defineRoutes("", {"GET /hello": {handler: () => ({hello: "world"})}});
export default {fetch: toFetch(routes)};
```

`toFetch(app)` returns the same handler as `app.fetch`. Do not export `app.fetch` on Workers:
it builds the Express app, which does not run there.

The AI plugins (`AiApp`, `HarnessApp`, `ObservabilityApp`) expose `fetchRoutes`, so `app.fetch`
serves their chat, history, project, harness, and observability routes. Pass `plugin.fetchRoutes`
to `toFetch` to serve one on its own.

## 2. Check it

```bash
cd api && bun run compile && bun e2e/fetchSmoke.ts   # Bun.serve smoke
cd api && bun test --timeout=60000 src/http/workers.test.ts   # real workerd via miniflare
```

## What does not run on the fetch adapter

These are Express-only. They are listed, not silently dropped:

- Realtime (Socket.IO) and `RealtimeApp`.
- Legacy Passport login and GitHub legacy OAuth (`legacyAuth: true`).
- modelRouter `endpoints` (use `collectionActions` / `instanceActions`, which do run).
- MCP OAuth (`mcpOAuth`: authorization server, well-known metadata, consent page) and MCP service
  tokens (`mcpServiceTokens`). `terreno doctor --transport fetch` reports each as an
  `express-only-plugin` error, the fetch OpenAPI document leaves their paths out, and `/mcp` sends
  no OAuth challenge.
- Plugins that register through `register(app: express.Application)` only.
- `configureApp`.
- `addMiddleware`.

The boot report names each one. On the first request `toFetch(app)` runs `runDoctor` and, when
any of these is in use, answers every request with 500 `Boot failed with N problems`, with each
problem and its fix in `detail`. Legacy auth depends on how it was set: `legacyAuth: true` is a
`legacy-auth-node-only` error and stops the boot, while an app that leaves `legacyAuth` unset gets
the same code as a warning and boots without the legacy login, signup, and refresh routes (the
fetch pipeline still verifies legacy bearer JWTs). Set `legacyAuth: false` to clear it. Run `terreno doctor --app <file> --transport fetch` to see the list before you
deploy. See [CLI reference](../reference/cli.md#boot-problems-terreno-doctor).

## Database

`modelRouter` routes need MongoDB, which does not run on Workers. For Workers, use
`defineRoutes` handlers that do not touch Mongo. See
[Deployment baseline](../explanation/deployment-baseline.md#what-runs-on-workers-today).
