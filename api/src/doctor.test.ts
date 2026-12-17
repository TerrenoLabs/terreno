import {afterEach, beforeEach, describe, expect, it, setDefaultTimeout, spyOn} from "bun:test";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import mongoose, {Schema} from "mongoose";
import supertest from "supertest";

import {type ModelRouterRegistration, modelRouter} from "./api";
import type {UserModel as AuthUserModel} from "./auth";
import {clearCollectionRegistry} from "./collectionRegistry";
import {type DoctorProblem, runDoctor} from "./doctor";
import {errorCatalog} from "./errorCatalog";
import {clearRawAccessRecords} from "./http/context";
import {toFetch} from "./http/toFetch";
import {logger} from "./logger";
import {Permissions} from "./permissions";
import {isDeletedPlugin} from "./plugins";
import {clearSyncRegistry} from "./sync/registry";
import {syncPlugin} from "./sync/syncSeqPlugin";
import {TerrenoApp} from "./terrenoApp";
import {setupDb, UserModel} from "./tests";

setDefaultTimeout(120_000);

// T19: `runDoctor(app, {transport})` returns every boot problem at once as {code, message, fix}.
// `transport` is "fetch" for an app served by `toFetch`, "express" (default) for `toExpress`.
// TerrenoApp takes `doctor: {ignoredModels, syncSdkPath}` so its boot report can skip models the
// app does not own and compare its sync collections with the frontend's syncDbSdk.ts.

const typedUserModel = UserModel as unknown as AuthUserModel;

const JWT_ENV_KEYS = [
  "TOKEN_SECRET",
  "TOKEN_ISSUER",
  "REFRESH_TOKEN_SECRET",
  "SESSION_SECRET",
] as const;

const DOCTOR_CODES = [
  "env-missing",
  "mongo-unreachable",
  "model-not-strict",
  "sync-sdk-stale",
  "public-app-url-missing",
  "rate-limit-store-per-instance",
  "raw-unavailable",
  "express-only-member",
  "legacy-auth-node-only",
  "realtime-node-only",
  "express-only-hook",
  "express-only-endpoints",
  "express-only-plugin",
] as const;

const unsetEnv = (...keys: string[]): void => {
  for (const key of keys) {
    delete (process.env as Record<string, string | undefined>)[key];
  }
};

const ENV_KEYS = [
  "TOKEN_SECRET",
  "TOKEN_ISSUER",
  "REFRESH_TOKEN_SECRET",
  "SESSION_SECRET",
  "MONGO_URI",
] as const;

interface ReportLike {
  problems?: DoctorProblem[];
}

const problemsOf = (report: DoctorProblem[] | ReportLike): DoctorProblem[] =>
  Array.isArray(report) ? report : (report.problems ?? []);

const severityOf = (problem: DoctorProblem): string | undefined => {
  const loose = problem as unknown as {severity?: string; level?: string};
  return loose.severity ?? loose.level;
};

const codes = (problems: DoctorProblem[]): string[] => problems.map((problem) => problem.code);

const findCode = (problems: DoctorProblem[], code: string): DoctorProblem | undefined =>
  problems.find((problem) => problem.code === code);

const mongoUriForTests = (): string => {
  const {host, port, name} = mongoose.connection;
  return `mongodb://${host}:${port}/${name}`;
};

const strictSchema = (): Schema =>
  new Schema(
    {title: {description: "Title", type: String}},
    {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
  );

const makeModel = (name: string, strict: boolean): mongoose.Model<unknown> => {
  if (mongoose.models[name]) {
    mongoose.deleteModel(name);
  }
  const schema = strict
    ? strictSchema()
    : new Schema({title: {description: "Title", type: String}});
  return mongoose.model(name, schema) as unknown as mongoose.Model<unknown>;
};

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

const setCleanEnv = (): void => {
  process.env.TOKEN_SECRET = "doctor-token-secret";
  process.env.TOKEN_ISSUER = "doctor-issuer";
  process.env.REFRESH_TOKEN_SECRET = "doctor-refresh-secret";
  process.env.SESSION_SECRET = "doctor-session-secret";
  process.env.MONGO_URI = mongoUriForTests();
};

const baseApp = (options: Partial<ConstructorParameters<typeof TerrenoApp>[0]> = {}): TerrenoApp =>
  new TerrenoApp({
    legacyAuth: false,
    skipListen: true,
    userModel: typedUserModel,
    ...options,
  });

/** Every model the process already registered is not under test; ignore it. */
const ignoreOthers = (own: string[] = []): string[] =>
  mongoose.modelNames().filter((name) => !own.includes(name));

const tempDirs: string[] = [];
const writeSdk = (collections: string[]): string => {
  const dir = mkdtempSync(join(tmpdir(), "terreno-doctor-"));
  tempDirs.push(dir);
  const file = join(dir, "syncDbSdk.ts");
  writeFileSync(
    file,
    `export const SYNC_COLLECTIONS = [${collections.map((c) => JSON.stringify(c)).join(", ")}] as const;\n`
  );
  return file;
};

describe("runDoctor", () => {
  beforeEach(async () => {
    // Connect inside the hook: the preload starts the in-memory Mongo in its beforeAll, so a
    // describe-time call would race it and fall back to a local mongod that may not exist.
    await setupDb();
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    setCleanEnv();
    clearRawAccessRecords();
    clearSyncRegistry();
    clearCollectionRegistry();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, {force: true, recursive: true});
    }
    for (const name of ["DoctorLoose", "DoctorTidy", "DoctorRawTodo"]) {
      if (mongoose.models[name]) {
        mongoose.deleteModel(name);
      }
    }
    clearRawAccessRecords();
    clearSyncRegistry();
    clearCollectionRegistry();
  });

  it("reports two missing env vars and one non-strict model in a single report", async () => {
    unsetEnv("TOKEN_SECRET", "SESSION_SECRET");
    makeModel("DoctorLoose", false);
    const problems = problemsOf(
      await runDoctor(baseApp({legacyAuth: true}), {
        ignoredModels: ignoreOthers(["DoctorLoose"]),
      })
    );

    expect(problems).toHaveLength(3);
    const messages = problems.map((problem) => problem.message).join("\n");
    expect(messages).toContain("TOKEN_SECRET");
    expect(messages).toContain("SESSION_SECRET");
    expect(messages).toContain("DoctorLoose");
    for (const problem of problems) {
      expect(typeof problem.code).toBe("string");
      expect(problem.code.length).toBeGreaterThan(0);
      expect(problem.fix.length).toBeGreaterThan(0);
      expect(severityOf(problem)).toBe("error");
    }
  });

  it("does not require the JWT secrets when legacyAuth is false, under either transport", async () => {
    unsetEnv(...JWT_ENV_KEYS);
    for (const transport of ["express", "fetch"] as const) {
      const problems = problemsOf(
        await runDoctor(baseApp({legacyAuth: false, rateLimit: false}), {
          ignoredModels: ignoreOthers(),
          transport,
        })
      );
      expect(codes(problems)).not.toContain("env-missing");
      expect(problems.filter((problem) => severityOf(problem) === "error")).toEqual([]);
    }
  });

  it("reports no problems for a clean app", async () => {
    makeModel("DoctorTidy", true);
    const problems = problemsOf(
      await runDoctor(baseApp(), {ignoredModels: ignoreOthers(["DoctorTidy"])})
    );
    expect(problems).toEqual([]);
  });

  it("reports an unreachable MONGO_URI as one mongo-unreachable error linking the baseline doc", async () => {
    process.env.MONGO_URI = "mongodb://127.0.0.1:1/doctor-unreachable";
    const problems = problemsOf(await runDoctor(baseApp(), {ignoredModels: ignoreOthers()}));

    const mongoProblems = problems.filter((problem) => problem.code === "mongo-unreachable");
    expect(mongoProblems).toHaveLength(1);
    expect(severityOf(mongoProblems[0])).toBe("error");
    expect(mongoProblems[0].fix).toContain("deployment-baseline.md");
    expect(problems).toHaveLength(1);
  });

  it("reports realtime under toFetch as realtime-node-only with a fix", async () => {
    const problems = problemsOf(
      await runDoctor(baseApp({realtime: true}), {
        ignoredModels: ignoreOthers(),
        transport: "fetch",
      })
    );
    const problem = findCode(problems, "realtime-node-only");
    expect(problem).toBeDefined();
    expect(severityOf(problem as DoctorProblem)).toBe("error");
    expect((problem as DoctorProblem).fix.length).toBeGreaterThan(0);
  });

  it("reports configureApp and addMiddleware under toFetch as express-only-hook errors", async () => {
    const withConfigure = problemsOf(
      await runDoctor(baseApp({configureApp: () => {}}), {
        ignoredModels: ignoreOthers(),
        transport: "fetch",
      })
    );
    const configure = findCode(withConfigure, "express-only-hook");
    expect(configure).toBeDefined();
    expect(severityOf(configure as DoctorProblem)).toBe("error");
    expect((configure as DoctorProblem).message).toContain("configureApp");

    const withMiddleware = problemsOf(
      await runDoctor(
        baseApp().addMiddleware((_req, _res, next) => next()),
        {
          ignoredModels: ignoreOthers(),
          transport: "fetch",
        }
      )
    );
    const middleware = findCode(withMiddleware, "express-only-hook");
    expect(middleware).toBeDefined();
    expect((middleware as DoctorProblem).message).toContain("addMiddleware");
  });

  it("warns about the memory rate-limit store under toFetch only", async () => {
    const underFetch = problemsOf(
      await runDoctor(baseApp(), {ignoredModels: ignoreOthers(), transport: "fetch"})
    );
    const warning = findCode(underFetch, "rate-limit-store-per-instance");
    expect(warning).toBeDefined();
    expect(severityOf(warning as DoctorProblem)).toBe("warning");

    const underExpress = problemsOf(
      await runDoctor(baseApp(), {ignoredModels: ignoreOthers(), transport: "express"})
    );
    expect(codes(underExpress)).not.toContain("rate-limit-store-per-instance");
  });

  it("warns about a missing publicAppUrl when mail is configured", async () => {
    const problems = problemsOf(
      await runDoctor(baseApp({authOptions: {sendMail: async () => {}}} as never), {
        ignoredModels: ignoreOthers(),
      })
    );
    const warning = findCode(problems, "public-app-url-missing");
    expect(warning).toBeDefined();
    expect(severityOf(warning as DoctorProblem)).toBe("warning");
    expect((warning as DoctorProblem).message).toContain("publicAppUrl");
  });

  describe("sync collections", () => {
    const registerComments = (): void => {
      if (mongoose.models.DoctorTidy) {
        mongoose.deleteModel("DoctorTidy");
      }
      const schema = strictSchema();
      schema.add({ownerId: {description: "Owner", type: String}});
      schema.plugin(isDeletedPlugin);
      schema.plugin(syncPlugin);
      const Comment = mongoose.model("DoctorTidy", schema);
      modelRouter("/comments", Comment, {
        permissions: {
          create: [Permissions.IsAuthenticated],
          delete: [Permissions.IsAuthenticated],
          list: [Permissions.IsAuthenticated],
          read: [Permissions.IsAuthenticated],
          update: [Permissions.IsAuthenticated],
        },
        sync: {scope: {type: "owner"}},
      } as never);
    };

    it("warns sync-sdk-stale when a backend sync collection is missing from syncDbSdk.ts", async () => {
      registerComments();
      const problems = problemsOf(
        await runDoctor(baseApp(), {
          ignoredModels: ignoreOthers(["DoctorTidy"]),
          syncSdkPath: writeSdk(["todos"]),
        })
      );
      const warning = findCode(problems, "sync-sdk-stale");
      expect(warning).toBeDefined();
      expect(severityOf(warning as DoctorProblem)).toBe("warning");
      expect((warning as DoctorProblem).message).toContain("comments");
      expect((warning as DoctorProblem).fix).toContain("bun run sync-sdk");
      expect(problems).toHaveLength(1);
    });

    it("does not warn when syncDbSdk.ts lists the collection", async () => {
      registerComments();
      const problems = problemsOf(
        await runDoctor(baseApp(), {
          ignoredModels: ignoreOthers(["DoctorTidy"]),
          syncSdkPath: writeSdk(["comments"]),
        })
      );
      expect(codes(problems)).not.toContain("sync-sdk-stale");
    });

    it("under toExpress logs only sync-sdk-stale for a stale sdk, configureApp, and a memory store", async () => {
      registerComments();
      const problems = problemsOf(
        await runDoctor(baseApp({configureApp: () => {}}), {
          ignoredModels: ignoreOthers(["DoctorTidy"]),
          syncSdkPath: writeSdk([]),
          transport: "express",
        })
      );
      expect(codes(problems)).toEqual(["sync-sdk-stale"]);
      expect(severityOf(problems[0])).toBe("warning");
    });
  });

  describe("raw access", () => {
    // A real modelRouter hook that reads an Express-only member through ctx.raw.
    const rawTodoRouter = (): ModelRouterRegistration => {
      const Model = makeModel("DoctorRawTodo", true);
      return modelRouter("/todos", Model, {
        allowAnonymous: true,
        permissions: {
          create: [Permissions.IsAny],
          delete: [],
          list: [Permissions.IsAny],
          read: [Permissions.IsAny],
          update: [],
        },
        preCreate: (body, ctx) => {
          void ctx.raw?.req.ip;
          return body;
        },
      } as never);
    };

    const postTodo = {
      body: JSON.stringify({title: "raw"}),
      headers: {"content-type": "application/json"},
      method: "POST",
    };

    it("under toFetch, todos.preCreate reading ctx.raw yields a raw-unavailable warning naming it", async () => {
      const router = rawTodoRouter();
      await toFetch(router)(new Request("http://localhost/todos", postTodo));

      const problems = problemsOf(
        await runDoctor(baseApp().register(router), {
          ignoredModels: ignoreOthers(["DoctorRawTodo"]),
          transport: "fetch",
        })
      );
      const warnings = problems.filter((problem) => problem.code === "raw-unavailable");
      expect(warnings).toHaveLength(1);
      expect(severityOf(warnings[0])).toBe("warning");
      expect(warnings[0].message).toContain("todos.preCreate");
      expect(warnings[0].fix.length).toBeGreaterThan(0);
      expect(codes(problems)).not.toContain("express-only-member");
    });

    it("under toExpress, the same hook works and yields express-only-member naming todos.preCreate", async () => {
      const router = rawTodoRouter();
      const app = baseApp().register(router);
      const res = await supertest(app.build()).post("/todos").send({title: "raw"});
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.data.title).toBe("raw");

      const problems = problemsOf(
        await runDoctor(app, {
          ignoredModels: ignoreOthers(["DoctorRawTodo"]),
          transport: "express",
        })
      );
      const warnings = problems.filter((problem) => problem.code === "express-only-member");
      expect(warnings).toHaveLength(1);
      expect(severityOf(warnings[0])).toBe("warning");
      expect(warnings[0].message).toContain("todos.preCreate");
      expect(codes(problems)).not.toContain("raw-unavailable");
    });

    it("never reports raw-unavailable when nothing read ctx.raw under toFetch", async () => {
      const problems = problemsOf(
        await runDoctor(baseApp(), {ignoredModels: ignoreOthers(), transport: "fetch"})
      );
      expect(codes(problems)).not.toContain("raw-unavailable");
    });
  });

  describe("express-only pieces under toFetch", () => {
    it("reports legacy auth as legacy-auth-node-only", async () => {
      const problems = problemsOf(
        await runDoctor(baseApp({legacyAuth: true}), {
          ignoredModels: ignoreOthers(),
          transport: "fetch",
        })
      );
      const problem = findCode(problems, "legacy-auth-node-only");
      expect(problem).toBeDefined();
      expect(severityOf(problem as DoctorProblem)).toBe("error");
      expect((problem as DoctorProblem).fix.length).toBeGreaterThan(0);
    });

    it("does not report legacy auth under toExpress", async () => {
      const problems = problemsOf(
        await runDoctor(baseApp({legacyAuth: true}), {
          ignoredModels: ignoreOthers(),
          transport: "express",
        })
      );
      expect(codes(problems)).not.toContain("legacy-auth-node-only");
    });

    it("reports a modelRouter with endpoints as express-only-endpoints", async () => {
      const Model = makeModel("DoctorTidy", true);
      const router = modelRouter("/doctor-tidy", Model, {
        endpoints: () => {},
        permissions: {
          create: [Permissions.IsAuthenticated],
          delete: [],
          list: [Permissions.IsAuthenticated],
          read: [Permissions.IsAuthenticated],
          update: [],
        },
      } as never);
      const problems = problemsOf(
        await runDoctor(baseApp().register(router), {
          ignoredModels: ignoreOthers(["DoctorTidy"]),
          transport: "fetch",
        })
      );
      const problem = findCode(problems, "express-only-endpoints");
      expect(problem).toBeDefined();
      expect(severityOf(problem as DoctorProblem)).toBe("error");
      expect((problem as DoctorProblem).message).toContain("/doctor-tidy");
    });

    it("reports a plugin without fetchRoutes as express-only-plugin, and not one with them", async () => {
      class ExpressOnlyDoctorPlugin {
        register(): void {}
      }
      class FetchReadyDoctorPlugin {
        fetchRoutes = [];
        register(): void {}
      }
      const bad = problemsOf(
        await runDoctor(baseApp().register(new ExpressOnlyDoctorPlugin() as never), {
          ignoredModels: ignoreOthers(),
          transport: "fetch",
        })
      );
      const problem = findCode(bad, "express-only-plugin");
      expect(problem).toBeDefined();
      expect(severityOf(problem as DoctorProblem)).toBe("error");
      expect((problem as DoctorProblem).message).toContain("ExpressOnlyDoctorPlugin");

      const good = problemsOf(
        await runDoctor(baseApp().register(new FetchReadyDoctorPlugin() as never), {
          ignoredModels: ignoreOthers(),
          transport: "fetch",
        })
      );
      expect(codes(good)).not.toContain("express-only-plugin");
    });
  });

  describe("catalog", () => {
    it("every doctor code is an errorCatalog key", () => {
      const doctorCodes = [
        "env-missing",
        "mongo-unreachable",
        "model-not-strict",
        "sync-sdk-stale",
        "public-app-url-missing",
        "rate-limit-store-per-instance",
        "raw-unavailable",
        "express-only-member",
        "legacy-auth-node-only",
        "realtime-node-only",
        "express-only-hook",
        "express-only-endpoints",
        "express-only-plugin",
      ];
      for (const code of doctorCodes) {
        expect(Object.keys(errorCatalog)).toContain(code);
      }
    });

    it("every code in a real report is an errorCatalog key", async () => {
      delete (process.env as Record<string, string | undefined>).TOKEN_SECRET;
      makeModel("DoctorLoose", false);
      const problems = problemsOf(
        await runDoctor(baseApp({configureApp: () => {}, legacyAuth: true, realtime: true}), {
          ignoredModels: ignoreOthers(["DoctorLoose"]),
          transport: "fetch",
        })
      );
      expect(problems.length).toBeGreaterThan(3);
      for (const problem of problems) {
        expect(Object.keys(errorCatalog)).toContain(problem.code);
      }
    });
  });

  describe("boot", () => {
    const loggedText = (spies: ReturnType<typeof spyOn>[]): string =>
      spies
        .flatMap((spy) => spy.mock.calls)
        .map((call) =>
          call.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" ")
        )
        .join("\n");

    // Boot may fail when the handler is created or on its first request; either way the whole
    // list must surface.
    const bootErrorText = async (app: TerrenoApp): Promise<{status?: number; text: string}> => {
      try {
        const response = await toFetch(app)(new Request("http://localhost/health"));
        return {status: response.status, text: await response.text()};
      } catch (error) {
        const detail = (error as {detail?: unknown}).detail;
        const meta = (error as {meta?: unknown}).meta;
        return {
          text: [
            error instanceof Error ? error.message : String(error),
            typeof detail === "string" ? detail : JSON.stringify(detail ?? ""),
            JSON.stringify(meta ?? ""),
          ].join(" "),
        };
      }
    };

    // Q17: under toExpress a legacyAuth app with JWT/session env vars unset built before T19
    // (auth.ts only logged); it must still build, and the vars surface in the logged report.
    const missingEnvCases: string[][] = [
      ...JWT_ENV_KEYS.map((key) => [key]),
      ["TOKEN_SECRET", "SESSION_SECRET", "REFRESH_TOKEN_SECRET"],
      [...JWT_ENV_KEYS],
    ];
    for (const missing of missingEnvCases) {
      it(`under toExpress, build() of a legacyAuth app does not throw with ${missing.join(", ")} unset`, () => {
        setCleanEnv();
        unsetEnv(...missing);
        expect(() =>
          baseApp({
            doctor: {ignoredModels: ignoreOthers()},
            legacyAuth: true,
            rateLimit: false,
          } as never).build()
        ).not.toThrow();
      });
    }

    it("under toExpress, a legacyAuth app with TOKEN_SECRET and SESSION_SECRET unset boots and logs env-missing naming both", async () => {
      unsetEnv("TOKEN_SECRET", "SESSION_SECRET");
      const spies = [spyOn(logger, "info"), spyOn(logger, "warn"), spyOn(logger, "error")];
      try {
        const app = baseApp({
          doctor: {ignoredModels: ignoreOthers()},
          legacyAuth: true,
          rateLimit: false,
        } as never);
        expect(() => app.start()).not.toThrow();
        await app.whenReady();

        const logged = loggedText(spies);
        expect(logged).toContain("env-missing");
        expect(logged).toContain("TOKEN_SECRET");
        expect(logged).toContain("SESSION_SECRET");
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    });

    // Q19: legacy-auth-node-only stops a toFetch boot only when `legacyAuth: true` was set by
    // name. An app that never set the option gets a warning and still serves; `false` has no
    // finding.
    const tidyApp = (legacyAuth?: boolean): TerrenoApp => {
      const Model = makeModel("DoctorTidy", true);
      const router = modelRouter("/doctor-tidy", Model, {
        allowAnonymous: true,
        permissions: {
          create: [],
          delete: [],
          list: [Permissions.IsAny],
          read: [Permissions.IsAny],
          update: [],
        },
      } as never);
      return new TerrenoApp({
        doctor: {ignoredModels: ignoreOthers(["DoctorTidy"])},
        rateLimit: false,
        skipListen: true,
        userModel: typedUserModel,
        ...(legacyAuth === undefined ? {} : {legacyAuth}),
      } as never).register(router);
    };
    const tidyReport = async (app: TerrenoApp): Promise<DoctorProblem[]> =>
      problemsOf(
        await runDoctor(app, {ignoredModels: ignoreOthers(["DoctorTidy"]), transport: "fetch"})
      );

    it("under toFetch, an explicit legacyAuth: true app reports legacy-auth-node-only as an error and fails boot", async () => {
      const app = tidyApp(true);

      const problems = await tidyReport(app);
      const problem = findCode(problems, "legacy-auth-node-only");
      expect(problem).toBeDefined();
      expect(severityOf(problem as DoctorProblem)).toBe("error");
      expect(codes(problems).filter((code) => code !== "legacy-auth-node-only")).toEqual([]);

      const {status, text} = await bootErrorText(app);
      if (status !== undefined) {
        expect(status).toBe(500);
      }
      expect(text).toContain("Boot failed");
      expect(text).toContain("legacy-auth-node-only");
    });

    it("under toFetch, an app with legacyAuth unset reports legacy-auth-node-only as a warning, logs it, and still serves", async () => {
      const app = tidyApp();

      const problems = await tidyReport(app);
      const problem = findCode(problems, "legacy-auth-node-only");
      expect(problem).toBeDefined();
      expect(severityOf(problem as DoctorProblem)).toBe("warning");
      expect(codes(problems).filter((code) => code !== "legacy-auth-node-only")).toEqual([]);

      const spies = [spyOn(logger, "info"), spyOn(logger, "warn"), spyOn(logger, "error")];
      try {
        const response = await app.fetch(new Request("http://localhost/doctor-tidy"));
        const text = await response.text();
        expect(text).not.toContain("Boot failed");
        expect(response.status).toBe(200);
        expect((JSON.parse(text) as {data?: unknown[]}).data).toEqual([]);
        expect(loggedText(spies)).toContain("legacy-auth-node-only");

        const login = await app.fetch(
          new Request("http://localhost/auth/login", {
            body: JSON.stringify({email: "a@example.com", password: "x"}),
            headers: {"content-type": "application/json"},
            method: "POST",
          })
        );
        expect(login.status).toBe(404);
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    });

    it("under toFetch, a legacyAuth: false app has no legacy-auth-node-only finding", async () => {
      const problems = await tidyReport(tidyApp(false));
      expect(codes(problems)).not.toContain("legacy-auth-node-only");
    });

    it("under toExpress, an app with a stale syncDbSdk.ts, configureApp, and a memory store boots and logs only sync-sdk-stale", async () => {
      if (mongoose.models.DoctorTidy) {
        mongoose.deleteModel("DoctorTidy");
      }
      const schema = strictSchema();
      schema.add({ownerId: {description: "Owner", type: String}});
      schema.plugin(isDeletedPlugin);
      schema.plugin(syncPlugin);
      const Comment = mongoose.model("DoctorTidy", schema);
      const router = modelRouter("/comments", Comment, {
        permissions: {
          create: [Permissions.IsAuthenticated],
          delete: [Permissions.IsAuthenticated],
          list: [Permissions.IsAuthenticated],
          read: [Permissions.IsAuthenticated],
          update: [Permissions.IsAuthenticated],
        },
        sync: {scope: {type: "owner"}},
      } as never);

      const spies = [spyOn(logger, "info"), spyOn(logger, "warn"), spyOn(logger, "error")];
      try {
        const app = baseApp({
          configureApp: () => {},
          doctor: {ignoredModels: ignoreOthers(["DoctorTidy"]), syncSdkPath: writeSdk([])},
        } as never).register(router);
        expect(() => app.start()).not.toThrow();
        await app.whenReady();

        const logged = loggedText(spies);
        const reported = DOCTOR_CODES.filter((code) => logged.includes(code));
        expect(reported).toEqual(["sync-sdk-stale"]);
        expect(logged).toContain("comments");
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    });

    it("fails toFetch boot with the whole list of errors", async () => {
      unsetEnv("TOKEN_SECRET", "SESSION_SECRET");
      const app = baseApp({
        configureApp: () => {},
        doctor: {ignoredModels: ignoreOthers()},
        legacyAuth: true,
        realtime: true,
      } as never);
      const {status, text} = await bootErrorText(app);

      if (status !== undefined) {
        expect(status).toBe(500);
      }
      expect(text).toContain("Boot failed");
      for (const expected of [
        "TOKEN_SECRET",
        "SESSION_SECRET",
        "legacy-auth-node-only",
        "realtime-node-only",
        "express-only-hook",
      ]) {
        expect(text).toContain(expected);
      }
    });

    it("boots a clean legacyAuth: false app under toFetch with no JWT secrets set", async () => {
      unsetEnv(...JWT_ENV_KEYS);
      const Model = makeModel("DoctorTidy", true);
      const router = modelRouter("/doctor-tidy", Model, {
        allowAnonymous: true,
        permissions: {
          create: [],
          delete: [],
          list: [Permissions.IsAny],
          read: [Permissions.IsAny],
          update: [],
        },
      } as never);
      const app = baseApp({
        doctor: {ignoredModels: ignoreOthers(["DoctorTidy"])},
        legacyAuth: false,
        rateLimit: false,
      } as never).register(router);

      const response = await app.fetch(new Request("http://localhost/doctor-tidy"));
      expect(response.status).toBe(200);
      const body = (await response.json()) as {data?: unknown[]};
      expect(body.data).toEqual([]);
    });
  });
});
