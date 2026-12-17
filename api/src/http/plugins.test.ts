import {describe, expect, it} from "bun:test";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import express from "express";
import mongoose, {Schema} from "mongoose";
import supertest from "supertest";
import {AccountSecurityApp} from "../accountSecurity/accountSecurityApp";
import {AuditApp} from "../audit/auditApp";
import {type UserModel as AuthUserModel, generateTokens} from "../auth";
import {addAuthRecoveryRoutes} from "../authRecovery";
import {addTerrenoDevBrowserLogsRoute} from "../browserLogsRoute";
import {ConfigurationApp} from "../configurationApp";
import {type ConfigurationModel, configurationPlugin} from "../configurationPlugin";
import {ConsentApp} from "../consentApp";
import {NotificationsApp} from "../notifications/notificationsApp";
import {OrgsApp} from "../orgs/orgsApp";
import {createAccess} from "../rbac/access";
import {rbacRouter} from "../rbac/routes";
import {terrenoStatements} from "../rbac/statements";
import type {AnyTerrenoAccess} from "../rbac/types";
import {TerrenoApp} from "../terrenoApp";
import type {TerrenoPlugin} from "../terrenoPlugin";
import {setupDb, UserModel} from "../tests";
import {VersionCheckPlugin} from "../versionCheckPlugin";
import {hmacSignature} from "../webhooks/verifiers/hmac";
import {WebhooksApp} from "../webhooks/webhooksApp";
import type {RouteTable} from "./defineRoutes";
import {toFetch} from "./toFetch";

const SRC = join(__dirname, "..");

const parityConfigSchema = new Schema(
  {siteName: {default: "Parity", description: "Site name", type: String}},
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
);
parityConfigSchema.plugin(configurationPlugin);
const ParityConfig = (mongoose.models.PluginParityConfig ||
  mongoose.model("PluginParityConfig", parityConfigSchema)) as ConfigurationModel<{
  siteName: string;
}>;

// Plugin files whose routes move onto defineRoutes (IP T7).
const PLUGIN_FILES = [
  "consentApp.ts",
  "orgs/orgsApp.ts",
  "notifications/notificationsApp.ts",
  "rbac/routes.ts",
  "audit/auditApp.ts",
  "configurationApp.ts",
  "versionCheckPlugin.ts",
  "browserLogsRoute.ts",
  "accountSecurity/accountSecurityApp.ts",
  "webhooks/webhooksApp.ts",
  "authRecovery.ts",
];

const RAW_ROUTE = /\b(?:router|app)\s*\.\s*(?:get|post|put|patch|delete)\s*\(/;

const WEBHOOK_SECRET = "whsec_test";
const BODY = `{"id":"evt_1"}`;
/** openssl dgst -sha256 -hmac whsec_test of {"id":"evt_1"} */
const GOOD_HMAC = "030fa3b2413d1993c551364bd53bb9b3edb5c0c34d55dba6ada6041245632811";

const buildWebhooks = (): {calls: {count: number}; webhooks: WebhooksApp} => {
  const calls = {count: 0};
  const webhooks = new WebhooksApp({idempotency: {store: "memory"}});
  webhooks.route({
    eventId: (req) => String((req.body as {id?: string})?.id ?? ""),
    handler: () => {
      calls.count += 1;
    },
    path: "/webhooks/example",
    source: "example",
    verify: hmacSignature({header: "X-Webhook-Signature", secret: WEBHOOK_SECRET}),
  });
  return {calls, webhooks};
};

const viaExpress = async (
  webhooks: WebhooksApp,
  {body, signature}: {body: string; signature: string}
): Promise<number> => {
  const app = new TerrenoApp({
    logRequests: false,
    skipListen: true,
    userModel: UserModel as unknown as AuthUserModel,
  })
    .register(webhooks)
    .build();
  const res = await supertest(app)
    .post("/webhooks/example")
    .set("Content-Type", "application/json")
    .set("X-Webhook-Signature", signature)
    .send(body);
  return res.status;
};

const viaFetch = async (
  webhooks: WebhooksApp,
  {body, signature}: {body: string; signature: string}
): Promise<number> => {
  const handler = toFetch(webhooks.fetchRoutes);
  const res = await handler(
    new Request("http://localhost/webhooks/example", {
      body,
      headers: {"Content-Type": "application/json", "X-Webhook-Signature": signature},
      method: "POST",
    })
  );
  return res.status;
};

describe("built-in plugins on the fetch core", () => {
  it.each(PLUGIN_FILES)("%s declares no raw router.get/post routes", (file) => {
    const source = readFileSync(join(SRC, file), "utf8");
    expect(source).not.toMatch(RAW_ROUTE);
  });

  describe("webhooks, both adapters", () => {
    it("valid HMAC → 200 on Express and on toFetch", async () => {
      const express = buildWebhooks();
      expect(await viaExpress(express.webhooks, {body: BODY, signature: GOOD_HMAC})).toBe(200);
      expect(express.calls.count).toBe(1);

      const fetched = buildWebhooks();
      expect(await viaFetch(fetched.webhooks, {body: BODY, signature: GOOD_HMAC})).toBe(200);
      expect(fetched.calls.count).toBe(1);
    });

    it("tampered body → 401 on Express and on toFetch, handler not run", async () => {
      const tampered = `{"id":"evt_2"}`;
      const express = buildWebhooks();
      expect(await viaExpress(express.webhooks, {body: tampered, signature: GOOD_HMAC})).toBe(401);
      expect(express.calls.count).toBe(0);

      const fetched = buildWebhooks();
      expect(await viaFetch(fetched.webhooks, {body: tampered, signature: GOOD_HMAC})).toBe(401);
      expect(fetched.calls.count).toBe(0);
    });
  });

  describe("version check, through toFetch", () => {
    it("GET /version-check with no config answers status ok", async () => {
      const handler = toFetch(new VersionCheckPlugin().fetchRoutes);
      const res = await handler(new Request("http://localhost/version-check?platform=web"));
      expect(res.status).toBe(200);
      expect(((await res.json()) as {status: string}).status).toBe("ok");
    });
  });

  describe("parity: one request per plugin through toFetch", () => {
    // Contract (IP T7): after register(), each plugin exposes its route table as `fetchRoutes`
    // with full paths, the same name ModelRouterRegistration, VersionCheckPlugin and WebhooksApp
    // use; addAuthRecoveryRoutes and addTerrenoDevBrowserLogsRoute return their RouteTable.
    const routesOf = (plugin: unknown): RouteTable | undefined =>
      (plugin as {fetchRoutes?: RouteTable}).fetchRoutes;

    const buildApp = (
      plugins: TerrenoPlugin[],
      accessControl?: AnyTerrenoAccess
    ): express.Application => {
      let app = new TerrenoApp({
        ...(accessControl ? {accessControl} : {}),
        logRequests: false,
        skipListen: true,
        userModel: UserModel as unknown as AuthUserModel,
      });
      for (const plugin of plugins) {
        app = app.register(plugin);
      }
      return app.build();
    };

    interface ParityRequest {
      body?: string;
      headers?: Record<string, string>;
      method: "GET" | "POST";
      path: string;
    }

    const viaSupertest = async (
      app: express.Application,
      {body, headers = {}, method, path}: ParityRequest
    ): Promise<number> => {
      let req = method === "GET" ? supertest(app).get(path) : supertest(app).post(path);
      for (const [key, value] of Object.entries(headers)) {
        req = req.set(key, value);
      }
      const res = await (body === undefined ? req : req.send(body));
      return res.status;
    };

    const viaToFetch = async (
      table: RouteTable,
      {body, headers = {}, method, path}: ParityRequest
    ): Promise<Response> =>
      toFetch(table)(new Request(`http://localhost${path}`, {body, headers, method}));

    /** Sends the same request on Express and through toFetch; both must agree and not 404. */
    const expectParity = async (
      plugin: unknown,
      app: express.Application,
      request: ParityRequest
    ): Promise<number> => {
      const expressStatus = await viaSupertest(app, request);
      expect(expressStatus).not.toBe(404);
      expect(expressStatus).toBeLessThan(500);
      const table = routesOf(plugin);
      expect(table?.routes.length ?? 0).toBeGreaterThan(0);
      const fetchStatus = (await viaToFetch(table as RouteTable, request)).status;
      expect(fetchStatus).not.toBe(404);
      expect(fetchStatus).toBe(expressStatus);
      return fetchStatus;
    };

    const makeAccess = (organizations = false): AnyTerrenoAccess =>
      createAccess({
        connection: mongoose.connection,
        organizations,
        statements: terrenoStatements,
        userModel: UserModel as unknown as AuthUserModel,
      });

    it("consent: GET /consents/pending without a token is 401 on both adapters", async () => {
      const plugin = new ConsentApp();
      const app = buildApp([plugin]);
      expect(await expectParity(plugin, app, {method: "GET", path: "/consents/pending"})).toBe(401);
    });

    it("orgs: GET /orgs/mine without a token matches on both adapters", async () => {
      const access = makeAccess(true);
      const plugin = new OrgsApp({access, userModel: UserModel as unknown as AuthUserModel});
      const app = buildApp([plugin], access);
      await expectParity(plugin, app, {method: "GET", path: "/orgs/mine"});
    });

    it("notifications: GET /notifications without a token is 401 on both adapters", async () => {
      const plugin = new NotificationsApp();
      const app = buildApp([plugin]);
      expect(await expectParity(plugin, app, {method: "GET", path: "/notifications"})).toBe(401);
    });

    it("rbac: GET /rbac/roles without a token matches on both adapters", async () => {
      const access = makeAccess();
      const plugin = rbacRouter({access, userModel: UserModel as unknown as AuthUserModel});
      const app = buildApp([plugin], access);
      await expectParity(plugin, app, {method: "GET", path: "/rbac/roles"});
    });

    it("audit: POST to the process-queue path without the secret is refused on both adapters", async () => {
      const plugin = new AuditApp({
        processQueuePath: "/internal/audit-events",
        processQueueSecret: "queue-secret",
      });
      const app = buildApp([plugin]);
      const status = await expectParity(plugin, app, {
        body: "{}",
        headers: {"Content-Type": "application/json"},
        method: "POST",
        path: "/internal/audit-events",
      });
      expect([401, 403]).toContain(status);
    });

    it("configuration: GET /configuration without a token matches on both adapters", async () => {
      const plugin = new ConfigurationApp({model: ParityConfig});
      const app = buildApp([plugin]);
      const status = await expectParity(plugin, app, {method: "GET", path: "/configuration"});
      expect([401, 403, 405]).toContain(status);
    });

    it("version check: GET /version-check answers 200 status ok on both adapters", async () => {
      const plugin = new VersionCheckPlugin();
      const app = buildApp([plugin]);
      const request: ParityRequest = {method: "GET", path: "/version-check?platform=web"};
      expect(await expectParity(plugin, app, request)).toBe(200);
      const res = await viaToFetch(plugin.fetchRoutes, request);
      expect(((await res.json()) as {status: string}).status).toBe("ok");
    });

    it("browser logs: an anonymous POST through toFetch is 403, not 404", async () => {
      const prev = process.env.TERRENO_BROWSER_LOGS;
      process.env.TERRENO_BROWSER_LOGS = "true";
      try {
        const table = addTerrenoDevBrowserLogsRoute(express()) as unknown as RouteTable | undefined;
        expect(table?.routes.length ?? 0).toBeGreaterThan(0);
        const res = await viaToFetch(table as RouteTable, {
          body: JSON.stringify({lines: [{level: "info", message: "hi"}]}),
          headers: {"Content-Type": "application/json"},
          method: "POST",
          path: "/__terreno/browser-logs",
        });
        // Without Express there is no socket address to prove loopback, so the route refuses.
        expect(res.status).toBe(403);
      } finally {
        if (prev === undefined) {
          Reflect.deleteProperty(process.env, "TERRENO_BROWSER_LOGS");
        } else {
          process.env.TERRENO_BROWSER_LOGS = prev;
        }
      }
    });

    it("account security: GET /users/:userId/security without a token matches on both adapters", async () => {
      const plugin = new AccountSecurityApp({audit: false});
      const app = buildApp([plugin]);
      const status = await expectParity(plugin, app, {
        method: "GET",
        path: "/users/000000000000000000000000/security",
      });
      expect([401, 403]).toContain(status);
    });

    it("account security: an admin reads a user's summary, same status and body on both adapters", async () => {
      const [admin, notAdmin] = await setupDb();
      const token = (await generateTokens(admin)).token as string;
      const plugin = new AccountSecurityApp({audit: false});
      const app = buildApp([plugin]);
      const path = `/users/${notAdmin._id}/security`;
      const headers = {authorization: `Bearer ${token}`};

      const viaExpress = await supertest(app).get(path).set(headers);
      expect(viaExpress.status).toBe(200);

      const handler = toFetch(routesOf(plugin) as RouteTable, {
        userModel: UserModel as unknown as AuthUserModel,
      });
      const viaFetch = await handler(new Request(`http://localhost${path}`, {headers}));
      expect(viaFetch.status).toBe(200);
      // Each adapter mints its own requestId; everything else must match.
      const fetchBody = (await viaFetch.json()) as Record<string, unknown>;
      expect({...fetchBody, requestId: undefined}).toEqual({
        ...viaExpress.body,
        requestId: undefined,
      });
      expect((fetchBody.data as {actions?: unknown[]}).actions).toBeInstanceOf(Array);
    });

    it("account security: a delegated agent bearer is refused with 403 on both adapters", async () => {
      const plugin = new AccountSecurityApp({audit: false});
      const app = buildApp([plugin]);
      const status = await expectParity(plugin, app, {
        headers: {authorization: "Bearer mcp_not-a-session"},
        method: "GET",
        path: "/users/000000000000000000000000/security",
      });
      expect(status).toBe(403);
    });

    it("webhooks: a signed POST answers 200 on both adapters", async () => {
      const {webhooks} = buildWebhooks();
      const app = buildApp([webhooks]);
      const fresh = buildWebhooks();
      const request: ParityRequest = {
        body: BODY,
        headers: {"Content-Type": "application/json", "X-Webhook-Signature": GOOD_HMAC},
        method: "POST",
        path: "/webhooks/example",
      };
      expect(await viaSupertest(app, request)).toBe(200);
      expect((await viaToFetch(fresh.webhooks.fetchRoutes, request)).status).toBe(200);
    });

    it("authRecovery: POST /auth/forgotPassword for an unknown email is 202 on both adapters", async () => {
      const app = express();
      app.use(express.json());
      const table = addAuthRecoveryRoutes(app, UserModel as unknown as AuthUserModel) as unknown as
        | RouteTable
        | undefined;
      expect(table?.routes.length ?? 0).toBeGreaterThan(0);
      const request: ParityRequest = {
        body: JSON.stringify({email: "nobody@example.com"}),
        headers: {"Content-Type": "application/json"},
        method: "POST",
        path: "/auth/forgotPassword",
      };
      expect(await viaSupertest(app, request)).toBe(202);
      expect((await viaToFetch(table as RouteTable, request)).status).toBe(202);
    });
  });
});
