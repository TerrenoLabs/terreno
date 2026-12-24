import {afterEach, beforeEach, describe, expect, it, mock} from "bun:test";
import type express from "express";
import mongoose, {Schema} from "mongoose";
import supertest from "supertest";

import {modelRouter} from "./api";
import type {UserModel as UserModelType} from "./auth";
import {BetterAuthApp} from "./betterAuthApp";
import {configurationPlugin} from "./configurationPlugin";
import {APIError} from "./errors";
import {Permissions} from "./permissions";
import {createdUpdatedPlugin} from "./plugins";
import {createAccess} from "./rbac/access";
import {terrenoStatements} from "./rbac/statements";
import {TerrenoApp} from "./terrenoApp";
import type {TerrenoPlugin} from "./terrenoPlugin";
import {authAsUser, FoodModel, setupDb, UserModel} from "./tests";

const typedUserModel = UserModel as unknown as UserModelType;

describe("TerrenoApp", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      REFRESH_TOKEN_SECRET: "test-refresh-secret",
      SESSION_SECRET: "test-session-secret",
      TOKEN_EXPIRES_IN: "1h",
      TOKEN_ISSUER: "test-issuer",
      TOKEN_SECRET: "test-secret",
    };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe("build", () => {
    it("returns an express application without listening", () => {
      const app = new TerrenoApp({
        skipListen: true,
        userModel: typedUserModel,
      }).build();

      expect(app).toBeDefined();
    });

    it("requires authentication for OpenAPI in production and keeps signup closed", async () => {
      process.env.NODE_ENV = "production";
      process.env.ENABLE_SWAGGER = "true";
      Reflect.deleteProperty(process.env, "SIGNUP_DISABLED");
      const options = {skipListen: true, userModel: typedUserModel};
      const app = new TerrenoApp(options).build();
      await supertest(app).post("/auth/signup").send({}).expect(404);
      for (const path of [
        "/openapi.json",
        "/OPENAPI.JSON/",
        "/swagger/",
        "/openapi.yaml",
        "/openapi.yml",
        "/openapi/validate",
        "/openapi/components/schemas/User.json",
      ]) {
        await supertest(app).get(path).expect(401);
      }
      await setupDb();
      const member = await authAsUser(app, "notAdmin");
      const spec = await member.get("/openapi.json").expect(200);
      expect(spec.body.openapi).toBe("3.0.0");
      expect(spec.headers["cache-control"]).toContain("private");
      await member.get("/openapi.yaml").expect(200);
      await member.get("/openapi.json").set("If-None-Match", spec.headers.etag).expect(304);
      await supertest(app).get("/openapi.json").set("If-None-Match", spec.headers.etag).expect(401);
    });

    it("rejects a guest identity before serving OpenAPI or Swagger", async () => {
      process.env.ENABLE_SWAGGER = "true";
      const guest: express.RequestHandler = (req, _res, next) => {
        req.user = {_id: "guest", admin: false, id: "guest", isAnonymous: true};
        next();
      };
      const app = new TerrenoApp({skipListen: true, userModel: typedUserModel})
        .addMiddleware(guest)
        .build();
      await supertest(app).get("/openapi.json").expect(401);
      await supertest(app).get("/swagger/").expect(401);
    });

    it("can limit the spec and Swagger to administrators or disable both", async () => {
      await setupDb();
      process.env.ENABLE_SWAGGER = "true";
      const options = {skipListen: true, userModel: typedUserModel};
      const app = new TerrenoApp({...options, openApiAccess: "admin"}).build();
      const member = await authAsUser(app, "notAdmin");
      const admin = await authAsUser(app, "admin");
      await supertest(app).get("/openapi.json").expect(401);
      for (const path of [
        "/openapi.json",
        "/openapi.yml",
        "/openapi/validate",
        "/openapi/components/schemas/User.json",
        "/swagger/",
      ]) {
        await member.get(path).expect(403);
      }
      await admin.get("/openapi.json").expect(200);
      await admin.get("/swagger/").expect(200);
      const disabled = new TerrenoApp({...options, openApiAccess: "disabled"}).build();
      await supertest(disabled).get("/openapi.json").expect(404);
      await supertest(disabled).get("/swagger/").expect(404);
    });

    it("can explicitly publish a pristine OpenAPI document", async () => {
      const app = new TerrenoApp({
        openApiAccess: "public",
        skipListen: true,
        userModel: typedUserModel,
      }).build();

      const res = await supertest(app).get("/openapi.json").expect(200);
      expect(res.body.openapi).toBe("3.0.0");
      expect(res.body.requestId).toBeUndefined();
    });

    it("keeps parallel registration closed under the implicit Better Auth production policy", async () => {
      process.env.NODE_ENV = "production";
      process.env.SIGNUP_DISABLED = "false";
      await setupDb();
      const app = new TerrenoApp({legacyAuth: true, userModel: typedUserModel})
        .register(
          new BetterAuthApp({
            config: {
              baseURL: "https://example.test",
              enabled: true,
              secret: "test-secret-at-least-32-characters-long",
            },
          })
        )
        .build();
      await supertest(app).post("/auth/signup").send({}).expect(404);
    });

    it("charges OpenAPI and Swagger requests before authorization", async () => {
      await setupDb();
      const app = new TerrenoApp({
        openApiAccess: "admin",
        rateLimit: {limits: {apiMax: 1}},
        userModel: typedUserModel,
      }).build();
      await supertest(app).get("/openapi.json").expect(401);
      await supertest(app).get("/swagger/").expect(429);
      await supertest(app).get("/openapi.json").expect(429);
    });

    it("keeps registration and schema endpoints private in production with admin-only docs", async () => {
      process.env.NODE_ENV = "production";
      Reflect.deleteProperty(process.env, "SIGNUP_DISABLED");
      process.env.ENABLE_SWAGGER = "true";
      await setupDb();
      const app = new TerrenoApp({openApiAccess: "admin", userModel: typedUserModel}).build();
      const server = supertest(app);
      const admin = await authAsUser(app, "admin");
      const regular = await authAsUser(app, "notAdmin");
      for (const path of [
        "/openapi.json",
        "/openapi.yaml",
        "/openapi.yml",
        "/openapi/validate",
        "/swagger/",
      ]) {
        await server.get(path).expect(401);
        await regular.get(path).expect(403);
      }
      await admin.get("/openapi.json").expect("Cache-Control", "private, no-cache").expect(200);
      await admin.get("/openapi.yaml").expect(200);
      await server.post("/auth/signup").send({}).expect(404);
      const published = new TerrenoApp({
        openApiAccess: "public",
        userModel: typedUserModel,
      }).build();
      await supertest(published).get("/openapi.json").expect(200);
    });

    it("checks authenticated and custom OpenAPI access before serving any document", async () => {
      await setupDb();
      const app = new TerrenoApp({
        openApiAccess: "authenticated",
        userModel: typedUserModel,
      }).build();
      await supertest(app).get("/openapi.json").expect(401);
      await (await authAsUser(app, "notAdmin")).get("/openapi.json").expect(200);
      const scoped = new TerrenoApp({
        openApiAccess: [
          async (method, user) => method === "read" && user?.email === "notAdmin@example.com",
        ],
        userModel: typedUserModel,
      }).build();
      await (await authAsUser(scoped, "notAdmin")).get("/openapi.json").expect(200);
      await (await authAsUser(scoped, "admin")).get("/OPENAPI.JSON/").expect(403);
      const disabled = new TerrenoApp({
        openApiAccess: "disabled",
        userModel: typedUserModel,
      }).build();
      await supertest(disabled).get("/openapi.json").expect(404);
    });

    it("honors the signup flag for legacy registration in either environment", async () => {
      const closed = new TerrenoApp({signupEnabled: false, userModel: typedUserModel}).build();
      await supertest(closed).post("/auth/signup").send({}).expect(404);
      process.env.NODE_ENV = "production";
      const enabled = new TerrenoApp({signupEnabled: true, userModel: typedUserModel}).build();
      await supertest(enabled)
        .post("/auth/signup")
        .send({email: "open-signup@example.com", password: "password1234"})
        .expect(200);
    });

    it("creates server with custom corsOrigin", () => {
      const app = new TerrenoApp({
        corsOrigin: "https://example.com",
        skipListen: true,
        userModel: typedUserModel,
      }).build();

      expect(app).toBeDefined();
    });
  });

  describe("start", () => {
    it("returns an express application with skipListen", () => {
      const app = new TerrenoApp({
        skipListen: true,
        userModel: typedUserModel,
      }).start();

      expect(app).toBeDefined();
    });

    it("does not mount /orgs when organizations is omitted", async () => {
      const app = new TerrenoApp({
        skipListen: true,
        userModel: typedUserModel,
      }).start();

      const res = await supertest(app).get("/orgs");
      expect(res.status).toBe(404);
    });

    it("requires accessControl when organizations is true", () => {
      expect(() =>
        new TerrenoApp({
          organizations: true,
          skipListen: true,
          userModel: typedUserModel,
        }).start()
      ).toThrow("organizations requires accessControl");
    });

    it("mounts /orgs when organizations is true", async () => {
      await setupDb();
      const access = createAccess({
        connection: mongoose.connection,
        organizations: true,
        statements: terrenoStatements,
        userModel: typedUserModel,
      });
      const app = new TerrenoApp({
        accessControl: access,
        organizations: true,
        skipListen: true,
        userModel: typedUserModel,
      }).start();

      const res = await supertest(app).get("/orgs");
      expect(res.status).not.toBe(404);
    });
  });

  describe("register with modelRouter", () => {
    let admin: Awaited<ReturnType<typeof setupDb>>[0];

    beforeEach(async () => {
      [admin] = await setupDb();
    });

    it("mounts model router at the specified path", async () => {
      const foodRegistration = modelRouter("/food", FoodModel, {
        allowAnonymous: true,
        permissions: {
          create: [Permissions.IsAny],
          delete: [Permissions.IsAny],
          list: [Permissions.IsAny],
          read: [Permissions.IsAny],
          update: [Permissions.IsAny],
        },
        sort: "-created",
      });

      expect(foodRegistration.__type).toBe("modelRouter");
      expect(foodRegistration.path).toBe("/food");

      const app = new TerrenoApp({
        skipListen: true,
        userModel: typedUserModel,
      })
        .register(foodRegistration)
        .build();

      await FoodModel.create({
        calories: 100,
        name: "Apple",
        ownerId: admin._id,
        source: {name: "Nature"},
      });

      const agent = await authAsUser(app, "admin");
      const res = await agent.get("/food").expect(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].name).toBe("Apple");
      expect(res.body.requestId).toBe(res.headers["x-request-id"]);
    });

    it("supports chaining multiple registrations", async () => {
      const foodRegistration = modelRouter("/food", FoodModel, {
        allowAnonymous: true,
        permissions: {
          create: [Permissions.IsAny],
          delete: [Permissions.IsAny],
          list: [Permissions.IsAny],
          read: [Permissions.IsAny],
          update: [Permissions.IsAny],
        },
      });

      const app = new TerrenoApp({
        skipListen: true,
        userModel: typedUserModel,
      })
        .register(foodRegistration)
        .build();

      expect(app).toBeDefined();
    });
  });

  describe("register with plugin", () => {
    it("calls plugin.register with the express app", () => {
      const registerFn = mock(() => {});
      const plugin: TerrenoPlugin = {
        register: registerFn,
      };

      const app = new TerrenoApp({
        skipListen: true,
        userModel: typedUserModel,
      })
        .register(plugin)
        .build();

      expect(registerFn).toHaveBeenCalledTimes(1);
      const calledWith = (registerFn.mock.calls as unknown[][])[0][0];
      expect(calledWith).toBe(app);
    });
  });

  describe("addMiddleware", () => {
    it("runs request handler middleware", async () => {
      let middlewareCalled = false;
      const middleware: express.RequestHandler = (_req, _res, next) => {
        middlewareCalled = true;
        next();
      };

      const app = new TerrenoApp({
        skipListen: true,
        userModel: typedUserModel,
      })
        .addMiddleware(middleware)
        .build();

      await supertest(app).get("/nonexistent").expect(404);
      expect(middlewareCalled).toBe(true);
    });
  });

  describe("configure", () => {
    beforeEach(async () => {
      await setupDb();
    });

    it("mounts configuration routes when configure() is called", async () => {
      const cfgSchema = new Schema(
        {siteName: {default: "My Site", description: "Site name", type: String}},
        {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
      );
      cfgSchema.plugin(configurationPlugin);
      cfgSchema.plugin(createdUpdatedPlugin);

      const modelName = `CfgModel_${Date.now()}`;
      const CfgModel = mongoose.model(modelName, cfgSchema);

      const app = new TerrenoApp({
        skipListen: true,
        userModel: typedUserModel,
      })
        .configure(CfgModel)
        .build();

      const agent = await authAsUser(app, "admin");
      const res = await agent.get("/configuration/meta");
      expect(res.status).toBe(200);
      expect(res.body.requestId).toBe(res.headers["x-request-id"]);
    });

    it("supports custom basePath via configure options", async () => {
      const cfgSchema2 = new Schema(
        {siteName: {default: "Test", description: "Site name", type: String}},
        {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
      );
      cfgSchema2.plugin(configurationPlugin);
      cfgSchema2.plugin(createdUpdatedPlugin);

      const modelName = `CfgModel2_${Date.now()}`;
      const CfgModel2 = mongoose.model(modelName, cfgSchema2);

      const app = new TerrenoApp({
        skipListen: true,
        userModel: typedUserModel,
      })
        .configure(CfgModel2, {basePath: "/settings"})
        .build();

      const agent = await authAsUser(app, "admin");
      const res = await agent.get("/settings/meta");
      expect(res.status).toBe(200);
    });
  });

  describe("fallthrough error handler", () => {
    it("returns 500 for non-API errors", async () => {
      const plugin: TerrenoPlugin = {
        register: (pluginApp) => {
          pluginApp.get("/trigger-fallthrough", (_req: express.Request, _res: express.Response) => {
            throw new Error("unexpected failure");
          });
        },
      };
      const app = new TerrenoApp({
        skipListen: true,
        userModel: typedUserModel,
      })
        .register(plugin)
        .build();

      const res = await supertest(app).get("/trigger-fallthrough");
      expect(res.status).toBe(500);
      expect(res.body.requestId).toBe(res.headers["x-request-id"]);
      expect(res.body.status).toBe(500);
      expect(res.body.title).toBe("Internal server error");
    });

    it("adds requestId to APIError JSON responses", async () => {
      const plugin: TerrenoPlugin = {
        register: (pluginApp) => {
          pluginApp.get("/api-error-route", () => {
            throw new APIError({status: 400, title: "Bad request test"});
          });
        },
      };
      const app = new TerrenoApp({
        skipListen: true,
        userModel: typedUserModel,
      })
        .register(plugin)
        .build();

      const res = await supertest(app).get("/api-error-route").set("X-Request-ID", "api-err-rid");
      expect(res.status).toBe(400);
      expect(res.body.requestId).toBe("api-err-rid");
      expect(res.body.title).toBe("Bad request test");
    });
  });

  describe("start with listen", () => {
    it("starts and listens on the configured port", async () => {
      const port = "19876";
      process.env.PORT = port;
      const app = new TerrenoApp({
        userModel: typedUserModel,
      }).start();

      expect(app).toBeDefined();
    });
  });

  describe("addMiddleware with app-configuring function", () => {
    it("invokes a function that receives the express app (fn.length > 3)", async () => {
      let receivedApp: express.Application | undefined;
      const configFn = (
        _appInstance: express.Application,
        _a: unknown,
        _b: unknown,
        _c: unknown
      ): void => {
        receivedApp = _appInstance;
      };

      const app = new TerrenoApp({
        skipListen: true,
        userModel: typedUserModel,
      })
        .addMiddleware(configFn as unknown as (app: express.Application) => void)
        .build();

      expect(app).toBeDefined();
      expect(receivedApp).toBe(app);
    });
  });

  describe("logRequests option", () => {
    it("disables request logging when logRequests is false", () => {
      const app = new TerrenoApp({
        logRequests: false,
        skipListen: true,
        userModel: typedUserModel,
      }).build();

      expect(app).toBeDefined();
    });
  });

  describe("plugin register context", () => {
    it("passes TerrenoApp as the third register argument", async () => {
      let receivedTerrenoApp: TerrenoApp | undefined;
      const plugin: TerrenoPlugin = {
        register(_app, _openApi, terrenoApp) {
          receivedTerrenoApp = terrenoApp;
        },
      };

      const terrenoApp = new TerrenoApp({
        skipListen: true,
        userModel: typedUserModel,
      }).register(plugin);

      terrenoApp.build();
      expect(receivedTerrenoApp).toBe(terrenoApp);
    });

    it("exposes registrations and plugins", () => {
      const plugin: TerrenoPlugin = {
        register() {},
      };
      const foodRegistration = modelRouter("/food", FoodModel, {
        permissions: {
          create: [Permissions.IsAny],
          delete: [Permissions.IsAny],
          list: [Permissions.IsAny],
          read: [Permissions.IsAny],
          update: [Permissions.IsAny],
        },
      });

      const terrenoApp = new TerrenoApp({
        skipListen: true,
        userModel: typedUserModel,
      })
        .register(foodRegistration)
        .register(plugin);

      expect(terrenoApp.getRegistrations()).toHaveLength(2);
      expect(terrenoApp.getPlugins()).toEqual([plugin]);
    });
  });

  describe("admin model change events", () => {
    beforeEach(async () => {
      await setupDb();
    });

    it("emits admin:model.changed when admin.realtime is enabled", async () => {
      const [admin] = await setupDb();
      const events: import("./adminTypes").AdminChangeEvent[] = [];
      const terrenoApp = new TerrenoApp({
        skipListen: true,
        userModel: typedUserModel,
      });

      terrenoApp.on("admin:model.changed", (event) => {
        events.push(event);
      });

      const foodRegistration = modelRouter("/food", FoodModel, {
        admin: {
          displayName: "Food",
          hiddenFields: ["tags"],
          listFields: ["name"],
          realtime: true,
        },
        permissions: {
          create: [Permissions.IsAny],
          delete: [Permissions.IsAny],
          list: [Permissions.IsAny],
          read: [Permissions.IsAny],
          update: [Permissions.IsAny],
        },
      });

      const app = terrenoApp.register(foodRegistration).build();
      const agent = await authAsUser(app, "admin");

      await agent
        .post("/food")
        .send({
          calories: 10,
          likesIds: [],
          name: "Apple",
          ownerId: admin._id,
          tags: ["fruit"],
        })
        .expect(201);

      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe("create");
      expect(events[0]?.routePath).toBe("/food");
      expect(events[0]?.document).toEqual(expect.objectContaining({calories: 10, name: "Apple"}));
      const emittedDocument = events[0]?.document as Record<string, unknown> | undefined;
      expect(emittedDocument?.tags).toBeUndefined();
    });
  });

  describe("modelRouter overload", () => {
    it("returns ModelRouterRegistration when path is provided", () => {
      const result = modelRouter("/food", FoodModel, {
        permissions: {
          create: [Permissions.IsAny],
          delete: [Permissions.IsAny],
          list: [Permissions.IsAny],
          read: [Permissions.IsAny],
          update: [Permissions.IsAny],
        },
      });

      expect(result.__type).toBe("modelRouter");
      expect(result.path).toBe("/food");
      expect(result.router).toBeDefined();
    });

    it("returns express.Router when no path is provided", () => {
      const result = modelRouter(FoodModel, {
        permissions: {
          create: [Permissions.IsAny],
          delete: [Permissions.IsAny],
          list: [Permissions.IsAny],
          read: [Permissions.IsAny],
          update: [Permissions.IsAny],
        },
      });

      // Should be a regular router (function), not a ModelRouterRegistration
      expect(typeof result).toBe("function");
      expect((result as unknown as {__type?: string}).__type).toBeUndefined();
    });
  });
});
