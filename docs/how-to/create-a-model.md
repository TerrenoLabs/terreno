# How to create a synced model

Add a `Todo` model to an app made with `create-terreno-app`, sync it to the frontend with
`@terreno/syncdb`, and show it on a screen. Every path below is relative to the app root, which
holds `backend/` and `frontend/`.

## Prerequisites

- An app generated with `bunx create-terreno-app <appName> --minimal`. Apps made without
  `--minimal` already include this `Todo` model, route, and screen.
- The backend running against a MongoDB replica set (`cd backend && bun run dev`), which sync
  needs for change streams

## 1. Define the types

Synced documents use a String `_id`, because offline clients mint their own ids.

```typescript title="backend/src/types/models/todoTypes.ts"
import type {FindExactlyOnePlugin, FindOneOrNonePlugin} from "@terreno/api";
import type mongoose from "mongoose";

// biome-ignore lint/complexity/noBannedTypes: No methods.
type TodoMethods = {};

interface TodoStatics
  extends FindExactlyOnePlugin<TodoDocument>,
    FindOneOrNonePlugin<TodoDocument> {}

export interface TodoModel extends mongoose.Model<TodoDocument, object, TodoMethods>, TodoStatics {}

export interface TodoDocument extends mongoose.Document<string>, TodoMethods {
  _id: string;
  title: string;
  completed: boolean;
  ownerId: mongoose.Types.ObjectId;
  created: Date;
  updated: Date;
  deleted: boolean;
}
```

## 2. Create the model with `syncPlugin`

Every field needs a `description`: it flows into the OpenAPI spec, the admin panel, and MCP tool
schemas. `addDefaultPlugins` adds `created` / `updated`, soft delete (`isDeletedPlugin`, which sync
requires), `findExactlyOne`, and `findOneOrNone`. `syncPlugin` stamps the sequence number sync
uses on every write.

```typescript title="backend/src/models/todo.ts"
import {syncPlugin} from "@terreno/api";
import mongoose from "mongoose";
import type {TodoDocument, TodoModel} from "../types/models/todoTypes";
import {addDefaultPlugins} from "./modelPlugins";

const todoSchema = new mongoose.Schema<TodoDocument, TodoModel>(
  {
    _id: {
      default: (): string => new mongoose.Types.ObjectId().toHexString(),
      description: "The document id (String so offline sync clients can mint ids)",
      type: String,
    },
    completed: {
      default: false,
      description: "Whether the todo item has been completed",
      type: Boolean,
    },
    ownerId: {
      description: "The user who owns this todo",
      ref: "User",
      required: true,
      type: mongoose.Schema.Types.ObjectId,
    },
    title: {
      description: "The title of the todo item",
      required: true,
      trim: true,
      type: String,
    },
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
);

addDefaultPlugins(todoSchema);
todoSchema.plugin(syncPlugin);

export const Todo = mongoose.model<TodoDocument, TodoModel>("Todo", todoSchema);
```

## 3. Create the route with a sync scope

Use the path-first `modelRouter` form; sync only works with it. The `owner` scope syncs each
user's own todos, keyed on `ownerId`. `queryFilter` limits REST lists to the caller's todos,
and the `@terreno/api/expressUser` import types `req.user` as your app's user.

```typescript title="backend/src/api/todos.ts"
import {modelRouter, Permissions} from "@terreno/api";
import type {} from "@terreno/api/expressUser";
import {Todo} from "../models/todo";
import type {TodoDocument} from "../types/models/todoTypes";

export const todoRouter = modelRouter("/todos", Todo, {
  permissions: {
    create: [Permissions.IsAuthenticated],
    delete: [Permissions.IsOwner],
    list: [Permissions.IsAuthenticated],
    read: [Permissions.IsOwner],
    update: [Permissions.IsOwner],
  },
  preCreate: (body, req) => ({...body, ownerId: req.user?._id}) as TodoDocument,
  queryFields: ["completed", "ownerId"],
  queryFilter: (user) => (user ? {ownerId: user._id} : null),
  sort: "-created",
  sync: {scope: {type: "owner"}},
});
```

### Limit populated fields

A `populatePaths` entry returns the whole referenced document unless it has a `fields` allowlist, and a populated document skips the referenced model's permissions. `TerrenoApp.build()` flags an entry with no `fields`, or with only `-` blocklist fields: it warns under `secureDefaults: "warn"` and throws under `"enforce"`.

```typescript
populatePaths: [{fields: ["name"], path: "ownerId"}],
```

## 4. Register the route in `server.ts`

Import `todoRouter` and register it after `userRouter`. The generated server already registers
`SyncApp` and `RealtimeApp`, which serve sync.

<details>
<summary>The full <code>backend/src/server.ts</code> after the change</summary>

```typescript title="backend/src/server.ts"
import {AdminApp, type AdminModelConfig} from "@terreno/admin-backend";
import {
  AccountSecurityApp,
  AuditApp,
  BetterAuthApp,
  checkModelsStrict,
  logger,
  Membership,
  RealtimeApp,
  SyncApp,
  TerrenoApp,
} from "@terreno/api";
import {HealthApp} from "@terreno/api-health";
import type express from "express";
import mongoose from "mongoose";
import {access} from "./access";
import {todoRouter} from "./api/todos";
import {userRouter} from "./api/users";
import {AppConfiguration} from "./models/appConfiguration";
import {organizationSettingsSchema} from "./models/organizationSettings";
import {User} from "./models/user";
import "./types/models/organizationSettingsTypes";
import {buildBetterAuthConfig, getWebOrigins} from "./utils/betterAuthConfig";
import {connectToMongoDB} from "./utils/database";

const isDeployed = process.env.NODE_ENV === "production";

export const start = async (skipListen = false): Promise<express.Application> => {
  await connectToMongoDB();

  logger.info(`Starting server on port ${process.env.PORT || 4000}`);

  if (!isDeployed) {
    checkModelsStrict();
  }

  await access.roles.seedDefaults();

  const betterAuthConfig = buildBetterAuthConfig();

  const terraApp = new TerrenoApp({
    accessControl: access,
    // Self-service PATCH /auth/me may only change these fields.
    authOptions: {profileWritableFields: ["name", "email"]},
    corsOrigin: getWebOrigins(),
    legacyAuth: false,
    loggingOptions: {
      disableConsoleColors: isDeployed,
      level: "debug",
      logRequests: !isDeployed,
    },
    mcpRequireAuth: true,
    openApiAccess:
      process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test"
        ? "public"
        : "admin",
    organizations: {
      settingsSchema: organizationSettingsSchema,
    },
    rateLimit: isDeployed ? {trustProxy: 1} : false,
    secureDefaults: "enforce",
    signupEnabled: betterAuthConfig?.signUp?.mode === "open",
    skipListen,
    userModel: User,
  }).configure(AppConfiguration);

  if (betterAuthConfig) {
    terraApp.register(
      new BetterAuthApp({
        config: betterAuthConfig,
        userModel: User,
      })
    );
  }

  // Account recovery for operators at /users/:id/security/*. Needs AuditApp: every recovery
  // action writes a security AuditEvent.
  terraApp.register(new AuditApp()).register(new AccountSecurityApp({accessControl: access}));

  const adminModels: AdminModelConfig[] = [
    {
      displayName: "Users",
      listFields: ["email", "name", "admin", "created"],
      model: User,
      routePath: "/users",
    },
  ];

  return terraApp
    .register(userRouter)
    .register(todoRouter)
    .register(
      new HealthApp({
        check: async () => {
          const mongoConnected = mongoose.connection.readyState === 1;
          return {
            details: {
              database: mongoConnected ? "connected" : "disconnected",
              uptime: process.uptime(),
            },
            healthy: mongoConnected,
          };
        },
      })
    )
    .register(
      new AdminApp({
        models: adminModels,
      })
    )
    .register(
      new SyncApp({
        accessControl: access,
        getUserScopes: async (user) => {
          const memberships = await Membership.findActiveForUser(user.id);
          return memberships.map((membership) => String(membership.organizationId));
        },
      })
    )
    .register(
      new RealtimeApp({
        userModel: User,
      })
    )
    .start();
};

start().catch((error) => {
  logger.error(`Fatal error starting server: ${error}`);
});
```

</details>

## 5. Add the collection to the frontend

Add a `sync-sdk` script to the `scripts` in `frontend/package.json`. The scaffold ships `sdk`
and `api-sdk`, which generate only `store/apiSdk.ts`:

```json title="frontend/package.json"
"sync-sdk": "terreno-syncdb-codegen --schema ${OPENAPI_URL:-http://localhost:4000/openapi.json} --out ./store/syncDbSdk.ts"
```

Then change one line in `frontend/store/syncdb.ts` to add `"todos"` to the synced collections:

```typescript title="frontend/store/syncdb.ts"
export const SYNC_COLLECTIONS: string[] = ["todos"];
```

## 6. Regenerate both SDKs

With the backend running, from `frontend/`:

```bash
bun run sdk       # store/apiSdk.ts: every non-synced route
bun run sync-sdk  # store/syncDbSdk.ts: useTodos, useCreateTodo, and the other collection hooks
```

Commit both files and never edit them by hand. See
[Generate the client SDK](./generate-the-client-sdk.md).

## 7. Build the screen

`store/syncDbSdk.ts` must exist (step 6) before this screen compiles. Reads come from the local
store; creates apply at once and sync in the background. Writes wait until `syncDb.start()` has
resolved for the signed-in user.

```tsx title="frontend/app/(tabs)/index.tsx"
import {generateMutationId} from "@terreno/syncdb";
import {Box, Button, Card, Heading, Page, Text, TextField} from "@terreno/ui";
import type React from "react";
import {useCallback, useState, useSyncExternalStore} from "react";
import {getSyncDbReadySnapshot, subscribeSyncDbReady} from "@/store/syncdb";
import {useCreateTodo, useTodos} from "@/store/syncDbSdk";

const TodosScreen: React.FC = () => {
  const {data: todos} = useTodos({sort: "-created"});
  const [createTodo] = useCreateTodo();
  const isSyncDbReady = useSyncExternalStore(subscribeSyncDbReady, getSyncDbReadySnapshot);
  const [title, setTitle] = useState("");

  const handleCreate = useCallback((): void => {
    if (!isSyncDbReady || !title.trim()) {
      return;
    }
    const id = generateMutationId();
    createTodo({data: {_id: id, completed: false, title: title.trim()}, id});
    setTitle("");
  }, [createTodo, isSyncDbReady, title]);

  return (
    <Page navigation={undefined} title="Todos">
      <Box gap={3} padding={4} testID="todos-screen">
        <Heading>Todos</Heading>
        <TextField
          onChange={setTitle}
          testID="todos-title-input"
          title="New todo"
          value={title}
        />
        <Button
          disabled={!isSyncDbReady}
          onClick={handleCreate}
          testID="todos-create-button"
          text="Add"
        />
        {todos.length === 0 ? <Text>No todos yet.</Text> : null}
        {todos.map((todo) => (
          <Card key={todo._id} padding={3} testID={`todos-item-${todo._id}`}>
            <Text>{todo.completed ? `✓ ${todo.title}` : todo.title}</Text>
          </Card>
        ))}
      </Box>
    </Page>
  );
};

export default TodosScreen;
```

## See also

- [`@terreno/syncdb` reference](../reference/syncdb.md): sync scopes, hooks, and codegen
- [`@terreno/api` reference](../reference/api.md): every `modelRouter` option
- [example-backend todo model](https://github.com/TerrenoLabs/terreno/blob/master/example-backend/src/models/todo.ts)
  and [sync todo screen](https://github.com/TerrenoLabs/terreno/blob/master/example-frontend/components/SyncTodosScreen.tsx)
