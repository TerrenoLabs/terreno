### @terreno/api

REST API framework providing:

- **modelRouter**: Auto-generates CRUD endpoints for Mongoose models
- **Permissions**: `IsAuthenticated`, `IsOwner`, `IsAdmin`, `IsAuthenticatedOrReadOnly`
- **Query Filters**: `OwnerQueryFilter` for filtering list queries by owner
- **TerrenoApp**: Express server setup with auth, OpenAPI, and middleware
- **APIError**: Standardized error handling
- **logger**: Winston-based logging

Key imports:

```typescript
import {
  modelRouter,
  TerrenoApp,
  Permissions,
  OwnerQueryFilter,
  APIError,
  logger,
  asyncHandler,
  authenticateMiddleware,
} from "@terreno/api";
```

#### modelRouter Usage

```typescript
import {modelRouter, Permissions} from "@terreno/api";

const yourModelRouter = modelRouter("/your-models", YourModel, {
  permissions: {
    list: [Permissions.IsAuthenticated],
    create: [Permissions.IsAuthenticated],
    read: [Permissions.IsOwner],
    update: [Permissions.IsOwner],
    delete: [], // Disabled
  },
  sort: "-created",
  queryFields: ["_id", "type", "name"],
});

// Register on the app: new TerrenoApp({userModel: User}).register(yourModelRouter)
```

#### Custom endpoints (modelRouter actions)

Do **not** use `app.get` / `app.post` / `router.get` / `router.post` for application
APIs. Use `collectionActions` and `instanceActions` on `modelRouter`:

```typescript
import {modelRouter, Permissions, z} from "@terreno/api";

export const todoRouter = modelRouter("/todos", Todo, {
  collectionActions: {
    bulkComplete: {
      method: "POST",
      permissions: [Permissions.IsAuthenticated],
      body: z.object({ids: z.array(z.string()).min(1)}).strict(),
      handler: async ({body, user}) => {
        return {matched: 0, modified: 0};
      },
    },
  },
  instanceActions: {
    markComplete: {
      method: "POST",
      permissions: [Permissions.IsOwner],
      handler: async ({doc}) => doc,
    },
  },
  permissions: {
    list: [Permissions.IsAuthenticated],
    create: [Permissions.IsAuthenticated],
    read: [Permissions.IsOwner],
    update: [Permissions.IsOwner],
    delete: [Permissions.IsOwner],
  },
});
```

See `docs/explanation/model-router-actions.md`. Exceptions: `WebhooksApp`, static SPA,
auth/health/version plugins, SSE.

#### API Conventions

- Throw `APIError` with appropriate status codes: `throw new APIError({status: 400, title: "Message"})`
- Do not use `Model.findOne` — use `Model.findExactlyOne` or `Model.findOneOrNone`
- Define statics/methods by direct assignment: `schema.methods = {bar() {}}`
- All model types live in `src/types/models/<name>Types.ts`
- In routes: `req.user` is `UserDocument | undefined`
- **No barrel imports** — import from concrete files (e.g. `../models/user`), not `../models` index barrels. See `docs/explanation/no-barrel-imports.md`.
