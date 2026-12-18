/**
 * Real-process smoke for @terreno/api. Run `bun e2e/smoke.ts` after `bun run compile`.
 *
 * The smoke re-runs this file with `serve` as a child process: a minimal TerrenoApp built from
 * the compiled package with one modelRouter model, on a free port, against `smokeMongoUri()`.
 * The parent then checks over real HTTP that `/health` answers, a user can sign up, and that
 * user can create and list a document. Exits non-zero on the first failed check.
 */
import {
  freePort,
  type SpawnedProcess,
  smokeMongoUri,
  spawnUntilReady,
  stopSmokeMongo,
} from "@terreno/test";
import type express from "express";
import {DateTime} from "luxon";
import type {Schema} from "mongoose";

const SERVE_ARG = "serve";
// Third argument of the child: also register SigningApp with in-memory fixture ports.
const SIGNING_ARG = "signing";
// Third argument of the child: serve with `legacyAuth: false` and a user model with no Passport.
const NO_LEGACY_ARG = "no-legacy";

interface SmokeWidget {
  _id: string;
  name: string;
  ownerId: string;
}

/**
 * Child: the compiled API with auth, one owner-scoped model, and a health plugin. The API is
 * imported here, not at the top, so the parent process never loads it.
 */
const serve = async (): Promise<void> => {
  const {
    createdUpdatedPlugin,
    logger,
    modelRouter,
    OwnerQueryFilter,
    Permissions,
    SigningApp,
    TerrenoApp,
  } = await import("@terreno/api");
  const {default: mongoose} = await import("mongoose");
  const {default: passportLocalMongoose} = await import("passport-local-mongoose");

  const isLegacyAuthDisabled = process.argv[3] === NO_LEGACY_ARG;
  const userSchema = new mongoose.Schema({
    admin: {default: false, description: "Whether the user is an admin", type: Boolean},
    email: {description: "Sign-in email", type: String},
    name: {description: "Display name", type: String},
  });
  if (!isLegacyAuthDisabled) {
    userSchema.plugin(
      passportLocalMongoose as unknown as (schema: Schema, options: object) => void,
      {
        usernameCaseInsensitive: true,
        usernameField: "email",
      }
    );
  }
  userSchema.plugin(createdUpdatedPlugin);
  const User = mongoose.model("User", userSchema);

  const widgetSchema = new mongoose.Schema({
    name: {description: "Widget name", required: true, type: String},
    ownerId: {description: "User who owns the widget", ref: "User", type: String},
  });
  widgetSchema.plugin(createdUpdatedPlugin);
  const Widget = mongoose.model("Widget", widgetSchema);

  const widgetRouter = modelRouter("/widgets", Widget, {
    permissions: {
      create: [Permissions.IsAuthenticated],
      delete: [],
      list: [Permissions.IsAuthenticated],
      read: [Permissions.IsOwner],
      update: [],
    },
    preCreate: (body, req) => {
      const user = req.user as unknown as {_id: string};
      return {...(body as {name: string}), ownerId: String(user._id)};
    },
    queryFilter: OwnerQueryFilter,
  });

  const healthPlugin = {
    register: (app: express.Application): void => {
      app.get("/health", (_req, res) => {
        res.json({healthy: mongoose.connection.readyState === 1});
      });
    },
  };

  await mongoose.connect(process.env.MONGO_URI as string);
  const objects = new Map<string, Buffer>();
  const outbox: {to: string; code?: string; invitation?: string}[] = [];
  const signingPorts = {
    jobs: {enqueue: async (): Promise<void> => {}},
    mail: {
      send: async (message: {to: string; code?: string; invitation?: string}): Promise<void> => {
        outbox.push(message);
      },
    },
    renderer: {
      prepare: async (): Promise<{pages: {height: number; width: number}[]}> => ({
        pages: [{height: 792, width: 612}],
      }),
    },
    signer: {
      sign: async (digest: string): Promise<{keyId: string; signature: string}> => ({
        keyId: "smoke-key",
        signature: `smoke:${digest}`,
      }),
    },
    storage: {
      get: async (key: string): Promise<Buffer | undefined> => objects.get(key),
      put: async (key: string, bytes: Buffer): Promise<void> => {
        objects.set(key, bytes);
      },
    },
  };
  const testHarness = {
    register: (app: express.Application): void => {
      // Test-only: stands in for the browser's PUT to the scoped upload target.
      app.put("/smoke-harness/upload/:id", (req, res) => {
        objects.set(`staging/${req.params.id}`, Buffer.from("%PDF-1.4 smoke"));
        res.json({ok: true});
      });
      app.get("/smoke-harness/outbox", (_req, res) => {
        res.json({outbox});
      });
    },
  };

  const app = new TerrenoApp({
    ...(isLegacyAuthDisabled ? {legacyAuth: false} : {}),
    loggingOptions: {logRequests: false},
    userModel: User as unknown as ConstructorParameters<typeof TerrenoApp>[0]["userModel"],
  })
    .register(widgetRouter)
    .register(healthPlugin);
  if (process.argv.includes(SIGNING_ARG)) {
    app
      .register(testHarness)
      .register(
        new SigningApp({ports: signingPorts as unknown as import("@terreno/api").SigningPorts})
      );
  }
  app.start();
  await app.whenReady();
  logger.info(`[apiSmoke] serving on port ${process.env.PORT}`);
};

const expectStatus = async (res: Response, status: number, step: string): Promise<unknown> => {
  const body = await res.text();
  if (res.status !== status) {
    throw new Error(`${step}: expected ${status}, got ${res.status}: ${body}`);
  }
  // A route that is not mounted gets Express's HTML 404, so only parse JSON bodies.
  const isJson = res.headers.get("content-type")?.includes("application/json") ?? false;
  return body && isJson ? JSON.parse(body) : undefined;
};

/** Parent: a second child with `legacyAuth: false` mounts no legacy routes and still guards routes. */
const runNoLegacyChecks = async (): Promise<void> => {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const server = await spawnUntilReady({
    cmd: [process.execPath, __filename, SERVE_ARG, NO_LEGACY_ARG],
    env: {
      // No JWT or session secrets: a legacyAuth: false app must boot without any of them.
      MONGO_URI: await smokeMongoUri({databaseName: "apiSmokeNoLegacy"}),
      PORT: String(port),
      REFRESH_TOKEN_SECRET: "",
      SESSION_SECRET: "",
      TOKEN_ISSUER: "",
      TOKEN_SECRET: "",
    },
    timeoutMs: 20000,
    url: `${baseUrl}/health`,
  });
  try {
    await expectStatus(
      await fetch(`${baseUrl}/auth/login`, {
        body: JSON.stringify({email: "nobody@example.com", password: "x"}),
        headers: {"Content-Type": "application/json"},
        method: "POST",
      }),
      404,
      "POST /auth/login with legacyAuth: false"
    );
    console.info("✅ legacyAuth: false mounts no POST /auth/login");
    await expectStatus(
      await fetch(`${baseUrl}/widgets`),
      401,
      "unauthenticated GET /widgets with legacyAuth: false"
    );
    console.info("✅ legacyAuth: false still answers 401 on protected routes");
  } catch (error: unknown) {
    console.error(`--- no-legacy server output ---\n${server.output()}`);
    throw error;
  } finally {
    await server.stop();
  }
};

/** Parent: drives the signing tracer from upload to receipt over real HTTP. */
const runSigningChecks = async (): Promise<void> => {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const server = await spawnUntilReady({
    cmd: [process.execPath, __filename, SERVE_ARG, "default", SIGNING_ARG],
    env: {
      MONGO_URI: await smokeMongoUri({databaseName: "apiSmokeSigning"}),
      PORT: String(port),
      REFRESH_TOKEN_SECRET: "api-smoke-refresh-secret",
      SESSION_SECRET: "api-smoke-session-secret",
      TOKEN_ISSUER: "api-smoke",
      TOKEN_SECRET: "api-smoke-token-secret",
    },
    timeoutMs: 20000,
    url: `${baseUrl}/health`,
  });
  const post = (path: string, body: object, headers: Record<string, string>): Promise<Response> =>
    fetch(`${baseUrl}${path}`, {
      body: JSON.stringify(body),
      headers: {"Content-Type": "application/json", ...headers},
      method: "POST",
    });
  const unwrap = (body: unknown): Record<string, unknown> => {
    const parsed = body as {data?: Record<string, unknown>};
    return parsed.data ?? (parsed as Record<string, unknown>);
  };
  try {
    const signup = (await expectStatus(
      await post(
        "/auth/signup",
        {
          email: `signing-smoke-${DateTime.now().toMillis()}@example.com`,
          password: "api-smoke-password-1",
        },
        {}
      ),
      200,
      "POST /auth/signup (signing)"
    )) as {data: {token: string}};
    const auth = {Authorization: `Bearer ${signup.data.token}`};

    const started = unwrap(
      await expectStatus(await post("/signing/start", {}, auth), 200, "start")
    );
    const id = String(started.id);
    await expectStatus(
      await fetch(`${baseUrl}/smoke-harness/upload/${id}`, {method: "PUT"}),
      200,
      "stage upload"
    );
    const draft = unwrap(
      await expectStatus(await post(`/signing/${id}/prepare`, {revision: 0}, auth), 200, "prepare")
    );
    await expectStatus(
      await post(
        `/signing/${id}/saveDraft`,
        {
          participants: [{email: "Signer@Example.com", id: "p1", name: "Sam Signer"}],
          revision: draft.revision,
          spots: [
            {
              h: 0.1,
              id: "s1",
              label: "Signature",
              page: 0,
              participantId: "p1",
              type: "signature",
              w: 0.3,
              x: 0.1,
              y: 0.8,
            },
          ],
        },
        auth
      ),
      200,
      "saveDraft"
    );
    const saved = unwrap(
      await expectStatus(
        await fetch(`${baseUrl}/signing/${id}/draft`, {headers: auth}),
        200,
        "draft"
      )
    );
    await expectStatus(
      await post(`/signing/${id}/send`, {revision: saved.revision}, auth),
      200,
      "send"
    );

    const mailbox = (await (await fetch(`${baseUrl}/smoke-harness/outbox`)).json()) as {
      outbox: {to: string; code?: string; invitation?: string}[];
    };
    const invitation = mailbox.outbox.find((mail) => mail.invitation)?.invitation;
    if (!invitation) {
      throw new Error("send: no invitation reached the mail port");
    }
    // The guest holds a session cookie from verify.
    await expectStatus(await post("/signing/challenge", {invitation}, {}), 200, "challenge");
    const codeMail = (
      (await (await fetch(`${baseUrl}/smoke-harness/outbox`)).json()) as typeof mailbox
    ).outbox.find((mail) => mail.code);
    const verifyRes = await post("/signing/verify", {code: codeMail?.code, invitation}, {});
    await expectStatus(verifyRes, 200, "verify");
    const cookie = (verifyRes.headers.getSetCookie?.() ?? [])
      .map((c) => c.split(";")[0])
      .join("; ");
    const guest = {Cookie: cookie};
    const review = unwrap(
      await expectStatus(await post("/signing/review", {}, guest), 200, "review")
    );
    await expectStatus(
      await post(
        "/signing/sign",
        {
          acceptedDisclosure: true,
          digest: review.digest,
          fields: [{id: "s1", mark: {kind: "typed", text: "Sam Signer"}}],
          intent: true,
          requestId: "smoke-req-1",
        },
        guest
      ),
      200,
      "sign"
    );
    const receiptRes = await post(`/signing/${id}/retrieve`, {kind: "receipt"}, auth);
    const receiptText = await receiptRes.text();
    if (receiptRes.status !== 200) {
      throw new Error(`retrieve receipt: expected 200, got ${receiptRes.status}: ${receiptText}`);
    }
    if (!receiptRes.headers.get("cache-control")?.includes("no-store")) {
      throw new Error("retrieve receipt: missing Cache-Control: no-store");
    }
    if (!receiptText.includes("signer@example.com")) {
      throw new Error("retrieve receipt: signer is missing from the receipt");
    }
    console.info("✅ SigningApp carries one fixture from upload to receipt over HTTP");
  } catch (error: unknown) {
    console.error(`--- signing server output ---\n${server.output()}`);
    throw error;
  } finally {
    await server.stop();
  }
};

/** Parent: boots the child and walks the happy path over HTTP. */
const run = async (): Promise<void> => {
  const startedAt = DateTime.now();
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: SpawnedProcess | undefined;

  try {
    server = await spawnUntilReady({
      cmd: [process.execPath, __filename, SERVE_ARG],
      env: {
        MONGO_URI: await smokeMongoUri({databaseName: "apiSmoke"}),
        PORT: String(port),
        REFRESH_TOKEN_SECRET: "api-smoke-refresh-secret",
        SESSION_SECRET: "api-smoke-session-secret",
        TOKEN_ISSUER: "api-smoke",
        TOKEN_SECRET: "api-smoke-token-secret",
      },
      timeoutMs: 20000,
      url: `${baseUrl}/health`,
    });

    const health = (await expectStatus(await fetch(`${baseUrl}/health`), 200, "GET /health")) as {
      healthy: boolean;
    };
    if (!health.healthy) {
      throw new Error("GET /health: server reports unhealthy");
    }
    console.info("✅ GET /health is healthy");

    const email = `api-smoke-${startedAt.toMillis()}@example.com`;
    const signup = (await expectStatus(
      await fetch(`${baseUrl}/auth/signup`, {
        body: JSON.stringify({email, password: "api-smoke-password-1"}),
        headers: {"Content-Type": "application/json"},
        method: "POST",
      }),
      200,
      "POST /auth/signup"
    )) as {data: {token: string; userId: string}};
    const headers = {
      Authorization: `Bearer ${signup.data.token}`,
      "Content-Type": "application/json",
    };
    console.info("✅ POST /auth/signup returns a token");

    const created = (await expectStatus(
      await fetch(`${baseUrl}/widgets`, {
        body: JSON.stringify({name: "Smoke widget"}),
        headers,
        method: "POST",
      }),
      201,
      "POST /widgets"
    )) as {data: SmokeWidget};
    if (created.data.ownerId !== String(signup.data.userId)) {
      throw new Error(`POST /widgets: ownerId ${created.data.ownerId} is not the new user`);
    }
    console.info("✅ POST /widgets creates an owned widget");

    const listed = (await expectStatus(
      await fetch(`${baseUrl}/widgets`, {headers}),
      200,
      "GET /widgets"
    )) as {data: SmokeWidget[]};
    if (!listed.data.some((widget) => widget._id === created.data._id)) {
      throw new Error("GET /widgets: the created widget is missing from the list");
    }
    console.info("✅ GET /widgets lists it");

    await runNoLegacyChecks();
    await runSigningChecks();
  } catch (error: unknown) {
    if (server) {
      console.error(`--- server output ---\n${server.output()}`);
    }
    throw error;
  } finally {
    await server?.stop();
    await stopSmokeMongo();
  }

  console.info(`api smoke passed in ${DateTime.now().diff(startedAt).toMillis()} ms`);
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
