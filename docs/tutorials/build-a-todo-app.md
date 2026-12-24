---
sidebar_position: 2
---

# Build a todo app

In this tutorial you build a small todo app with Terreno. You add a `Todo` model to a fresh app,
sync it to the browser, type todos into a screen, and then look at them in the admin panel. By
the end you will have used each layer of the stack once: a Mongoose model, a `modelRouter` API,
the generated client SDKs, a local-first screen, and the built-in admin.

You need [Bun](https://bun.sh/) and a MongoDB replica set on your machine. Every path below is
relative to the app root, which holds `backend/` and `frontend/`.

## 1. Scaffold and start the app

Follow [Getting started](getting-started.md) from
[1. Scaffold a new app](getting-started.md#1-scaffold-a-new-app) through
[5. Start the frontend](getting-started.md#5-start-the-frontend). Use the app name `my-app` it
suggests, and add `--minimal` to the scaffold command
(`bunx create-terreno-app my-app --display-name "My App" --minimal`). Apps made without
`--minimal` already include `Todo`, so this tutorial builds it by hand on the minimal app. When you
finish:

- the backend is running at `http://localhost:4000` (leave its terminal open: it reloads when you
  save a backend file)
- the web app is running at `http://localhost:8082`
- you can sign in as `test@example.com` with password `testpassword123`

Run every command below from the `my-app` directory unless a step says otherwise.

## 2. Add the `Todo` model with sync

Sync needs two things from a model: a String `_id`, because offline clients mint their own ids,
and `syncPlugin`, which stamps a sequence number on every write.

First, the types. Create this file:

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
Then the model. Every field has a `description`: it flows into the OpenAPI spec, the admin panel,
and MCP tool schemas. `addDefaultPlugins` comes with the scaffold and adds `created` / `updated`,
soft delete (`isDeletedPlugin`, which sync requires), `findExactlyOne`, and `findOneOrNone`.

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
## 3. Expose it with `modelRouter`

`modelRouter` turns the model into a REST API at `/todos`. The `sync` option also streams each
user's own todos to their devices, keyed on `ownerId`. Create the route:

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
Now register the route. In `backend/src/server.ts`, import `todoRouter` and add
`.register(todoRouter)` after `.register(userRouter)`. The generated server already registers
`SyncApp` and `RealtimeApp`, which serve sync, so nothing else changes.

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

Save the file. The backend terminal shows the server start again on port 4000 with no error.

## 4. Generate the SDKs

The frontend talks to the backend through two generated files: `store/apiSdk.ts` for ordinary
routes and `store/syncDbSdk.ts` for synced collections. The scaffold can only generate the first,
so add a script for the second.

Add a `sync-sdk` script to the `scripts` in `frontend/package.json`. The scaffold ships `sdk`
and `api-sdk`, which generate only `store/apiSdk.ts`:

```json title="frontend/package.json"
"sync-sdk": "terreno-syncdb-codegen --schema ${OPENAPI_URL:-http://localhost:4000/openapi.json} --out ./store/syncDbSdk.ts"
```
Then change one line in `frontend/store/syncdb.ts` to add `"todos"` to the synced collections:

```typescript title="frontend/store/syncdb.ts"
export const SYNC_COLLECTIONS: string[] = ["todos"];
```
With the backend running, from `frontend/`:

```bash
bun run sdk       # store/apiSdk.ts: every non-synced route
bun run sync-sdk  # store/syncDbSdk.ts: useTodos, useCreateTodo, and the other collection hooks
```

Open `frontend/store/syncDbSdk.ts`: it now exports `useTodos` and `useCreateTodo`. Never edit
either generated file by hand; run the two commands again whenever the backend's models change.
[Generate the client SDK](../how-to/generate-the-client-sdk.md) explains both files.

## 5. Build the list-and-create screen

Replace the home tab with a screen that lists your todos and adds new ones. Reads come from the
local store, so the list updates the moment you add a todo, before the server has answered.
Writes wait until `syncDb.start()` has resolved for the signed-in user, which is why the button
starts disabled.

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
Go back to `http://localhost:8082`, signed in as `test@example.com`. The Home tab now shows
**Todos** and "No todos yet.". Type `Buy milk` into **New todo** and press **Add**:

- "Buy milk" appears in the list at once, without a reload
- refresh the browser, and "Buy milk" is still there, because the server stored it and synced it
  back

## 6. See the todos in the admin panel

Every scaffolded app has an admin panel on the **Admin** tab. A model shows up there when its
`modelRouter` has an `admin` option. Add one to the route from step 3:

```typescript title="backend/src/api/todos.ts"
import {modelRouter, Permissions} from "@terreno/api";
import type {} from "@terreno/api/expressUser";
import {Todo} from "../models/todo";
import type {TodoDocument} from "../types/models/todoTypes";

export const todoRouter = modelRouter("/todos", Todo, {
  admin: {
    displayName: "Todos",
    listFields: ["title", "completed", "ownerId", "created"],
  },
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

`AdminApp` in `server.ts` is registered after `todoRouter`, so it picks the option up with no
other backend change.

The scaffold's admin tab lists models, but it has no page for a single model yet. Add one: it
hands the model name from the URL to `AdminScreenRouter`, which renders that model's table.

```tsx title="frontend/app/(tabs)/admin/[model]/index.tsx"
import {AdminScreenRouter} from "@terreno/admin-frontend";
import {useLocalSearchParams} from "expo-router";
import type React from "react";

const AdminModelScreen: React.FC = () => {
  const {model} = useLocalSearchParams<{model: string}>();
  return <AdminScreenRouter baseUrl="/admin" name={model} />;
};

export default AdminModelScreen;
```

Only admins can open the panel. In the web app, open the **Profile** tab, press **Logout**, and
sign in as `admin@example.com` with password `testpassword123`. Open the **Admin** tab and press
the **Todos** card. The table lists "Buy milk", with the test user's id under **Owner ID**.

If the card opens "This screen doesn't exist.", the web server has not picked up the new route
file. Stop it with Ctrl+C and start it again:

```bash
(cd frontend && bun run web)
```

## 7. Deploy

The app runs locally. To put it online, start with the
[deployment baseline](../explanation/deployment-baseline.md): a hosted MongoDB replica set, auth
secrets, and the `EXPO_PUBLIC_*` values baked in at build time. Then pick the guide for your host:

- [Deploy a generated app](../how-to/create-a-terreno-app.md#deploy): the scaffold's
  `Dockerfile` for the backend, and its `pier.toml` for Pier
- [Deploy the backend to Cloud Run](../how-to/deploy-backend-to-cloud-run.md) and
  [Deploy the web app to Cloud Storage and a CDN](../how-to/deploy-web-to-gcs-cdn.md), or both
  together in [Deploy to GCP](../how-to/deploy-to-gcp.md)
- [Deploy to Vercel](../how-to/deploy-to-vercel.md): the web app, and optionally the backend

## Next steps

- [How to create a synced model](../how-to/create-a-model.md): the same steps as a reference,
  for your next model
- [Add a model to the admin](../how-to/admin-add-model.md): search, filters, and form layout for
  admin tables
- [`@terreno/syncdb` reference](../reference/syncdb.md): sync scopes, hooks, and codegen
- [`@terreno/api` reference](../reference/api.md): every `modelRouter` option
