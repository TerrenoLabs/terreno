/**
 * Real-process smoke for the fetch core. Run `bun e2e/fetchSmoke.ts` after `bun run compile`.
 *
 * The child serves the compiled `TerrenoApp` with `Bun.serve({fetch: app.fetch})`, with Better
 * Auth and one owner-scoped model that has a `bulkComplete` action. The parent checks over real
 * HTTP that `/todos/health` answers, a user signs up through Better Auth, and that user creates, lists,
 * and bulk-completes a document.
 */
import {
  freePort,
  type SpawnedProcess,
  smokeMongoUri,
  spawnUntilReady,
  stopSmokeMongo,
} from "@terreno/test";

const SERVE_ARG = "serve";

interface SmokeTodo {
  _id: string;
  completed: boolean;
  ownerId: string;
  title: string;
}

const serve = async (): Promise<void> => {
  const {
    BetterAuthApp,
    createdUpdatedPlugin,
    modelRouter,
    OwnerQueryFilter,
    Permissions,
    TerrenoApp,
    z,
  } = await import("@terreno/api");
  const {default: mongoose} = await import("mongoose");

  const userSchema = new mongoose.Schema({
    admin: {default: false, description: "Whether the user is an admin", type: Boolean},
    betterAuthId: {description: "Better Auth user id", index: true, type: String},
    email: {description: "Sign-in email", type: String},
    name: {description: "Display name", type: String},
  });
  userSchema.plugin(createdUpdatedPlugin);
  const User = mongoose.model("User", userSchema);

  const todoSchema = new mongoose.Schema({
    completed: {default: false, description: "Whether the todo is done", type: Boolean},
    ownerId: {description: "User who owns the todo", ref: "User", type: String},
    title: {description: "Todo title", required: true, type: String},
  });
  todoSchema.plugin(createdUpdatedPlugin);
  const Todo = mongoose.model("Todo", todoSchema);

  const todoRouter = modelRouter("/todos", Todo, {
    allowAnonymous: true,
    collectionActions: {
      bulkComplete: {
        body: z.object({ids: z.array(z.string()).min(1)}).strict(),
        handler: async ({body}) => {
          const result = await Todo.updateMany({_id: {$in: body.ids}}, {completed: true});
          return {matched: result.matchedCount, modified: result.modifiedCount};
        },
        method: "POST",
        permissions: [Permissions.IsAuthenticated],
      },
      // Anonymous liveness probe; HealthApp lives in @terreno/api-health, not this package.
      health: {
        handler: async () => ({healthy: true}),
        method: "GET",
        permissions: [Permissions.IsAny],
      },
    },
    permissions: {
      create: [Permissions.IsAuthenticated],
      delete: [],
      list: [Permissions.IsAuthenticated],
      read: [Permissions.IsOwner],
      update: [],
    },
    preCreate: (body, ctx) => ({...(body as {title: string}), ownerId: String(ctx.user?._id)}),
    queryFilter: OwnerQueryFilter,
  });

  await mongoose.connect(process.env.MONGO_URI as string);
  const app = new TerrenoApp({
    legacyAuth: false,
    loggingOptions: {logRequests: false},
    rateLimit: false,
    userModel: User as unknown as ConstructorParameters<typeof TerrenoApp>[0]["userModel"],
  })
    .register(
      new BetterAuthApp({
        config: {
          baseURL: process.env.BETTER_AUTH_URL,
          enabled: true,
          secret: "fetch-smoke-better-auth-secret-0123456789",
        },
        userModel: User as unknown as ConstructorParameters<typeof BetterAuthApp>[0]["userModel"],
      })
    )
    .register(todoRouter);
  Bun.serve({fetch: app.fetch, port: Number(process.env.PORT)});
  console.info(`[fetchSmoke] serving on port ${process.env.PORT}`);
};

const expectStatus = async (res: Response, status: number, step: string): Promise<unknown> => {
  const body = await res.text();
  if (res.status !== status) {
    throw new Error(`${step}: expected ${status}, got ${res.status}: ${body}`);
  }
  const isJson = res.headers.get("content-type")?.includes("application/json") ?? false;
  return body && isJson ? JSON.parse(body) : undefined;
};

const run = async (): Promise<void> => {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: SpawnedProcess | undefined;
  try {
    server = await spawnUntilReady({
      cmd: [process.execPath, __filename, SERVE_ARG],
      env: {
        BETTER_AUTH_URL: baseUrl,
        MONGO_URI: await smokeMongoUri({databaseName: "fetchSmoke"}),
        PORT: String(port),
      },
      timeoutMs: 30000,
      url: `${baseUrl}/todos/health`,
    });

    await expectStatus(await fetch(`${baseUrl}/todos/health`), 200, "GET /todos/health");
    console.info("✅ GET /todos/health answers through app.fetch");

    const signupRes = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      body: JSON.stringify({
        email: `fetch-smoke-${Date.now()}@example.com`,
        name: "Fetch Smoke",
        password: "fetch-smoke-password-1",
      }),
      headers: {"Content-Type": "application/json", Origin: baseUrl},
      method: "POST",
    });
    const signup = (await expectStatus(signupRes, 200, "POST /api/auth/sign-up/email")) as {
      token?: string;
    };
    const token = signupRes.headers.get("set-auth-token") ?? signup.token;
    if (!token) {
      throw new Error("sign-up returned no bearer token");
    }
    const headers = {Authorization: `Bearer ${token}`, "Content-Type": "application/json"};
    console.info("✅ Better Auth signs a user up");

    const created = (await expectStatus(
      await fetch(`${baseUrl}/todos`, {
        body: JSON.stringify({title: "One"}),
        headers,
        method: "POST",
      }),
      201,
      "POST /todos"
    )) as {data: SmokeTodo};
    const listed = (await expectStatus(
      await fetch(`${baseUrl}/todos`, {headers}),
      200,
      "GET /todos"
    )) as {data: SmokeTodo[]};
    if (!listed.data.some((todo) => todo._id === created.data._id)) {
      throw new Error("GET /todos: the created todo is missing from the list");
    }
    console.info("✅ create and list a document");

    const bulk = (await expectStatus(
      await fetch(`${baseUrl}/todos/bulkComplete`, {
        body: JSON.stringify({ids: [created.data._id]}),
        headers,
        method: "POST",
      }),
      200,
      "POST /todos/bulkComplete"
    )) as {data: {matched: number; modified: number}};
    if (bulk.data.modified !== 1) {
      throw new Error(`bulkComplete modified ${bulk.data.modified}, expected 1`);
    }
    console.info("✅ bulkComplete runs");
  } catch (error: unknown) {
    if (server) {
      console.error(`--- server output ---\n${server.output()}`);
    }
    throw error;
  } finally {
    await server?.stop();
    await stopSmokeMongo();
  }
};

const main = process.argv[2] === SERVE_ARG ? serve : run;
main().then(
  () => {
    if (main === run) {
      process.exit(0);
    }
  },
  (error: unknown) => {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
);
