import {afterEach, beforeEach, describe, expect, it, setDefaultTimeout} from "bun:test";
import {mkdirSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import mongoose, {Schema} from "mongoose";
import supertest from "supertest";
import {AccountSecurityApp} from "../accountSecurity/accountSecurityApp";
import {AuditApp} from "../audit/auditApp";
import {resetAuditRecorderForTests} from "../audit/record";
import type {UserModel as AuthUserModel} from "../auth";
import {generateTokens} from "../auth";
import {ConfigurationApp} from "../configurationApp";
import {type ConfigurationModel, configurationPlugin} from "../configurationPlugin";
import {ConsentApp} from "../consentApp";
import {NotificationsApp} from "../notifications/notificationsApp";
import {OrgsApp} from "../orgs/orgsApp";
import {createdUpdatedPlugin} from "../plugins";
import {createAccess} from "../rbac/access";
import {rbacRouter} from "../rbac/routes";
import {terrenoStatements} from "../rbac/statements";
import {clearSyncRegistry} from "../sync/registry";
import {SyncApp} from "../sync/syncApp";
import {TerrenoApp} from "../terrenoApp";
import {setupDb, UserModel} from "../tests";
import {VersionCheckPlugin} from "../versionCheckPlugin";
import {hmacSignature} from "../webhooks/verifiers/hmac";
import {WebhooksApp} from "../webhooks/webhooksApp";
import {toFetch} from "./toFetch";

setDefaultTimeout(120_000);

// T7: every built-in API plugin is served by the fetch core. One request per plugin goes through
// `toFetch(app)` and through the Express app `build()` returns, and both answers must match.

const typedUserModel = UserModel as unknown as AuthUserModel;

const WEBHOOK_SECRET = "whsec_test";
const WEBHOOK_BODY = `{"id":"evt_1"}`;
/** openssl dgst -sha256 -hmac whsec_test of {"id":"evt_1"} */
const WEBHOOK_HMAC_HEX = "030fa3b2413d1993c551364bd53bb9b3edb5c0c34d55dba6ada6041245632811";
const TAMPERED_BODY = `{"id":"evt_2"}`;

const HEX_ID = /[0-9a-f]{24}/g;
const REQUEST_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ISO_DATE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g;

interface ParityConfigDocument {
  siteName: string;
}

const parityConfigSchema = new Schema<ParityConfigDocument>(
  {
    siteName: {default: "Parity Site", description: "Site name", type: String},
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
);
parityConfigSchema.plugin(configurationPlugin);
parityConfigSchema.plugin(createdUpdatedPlugin);
const ParityConfig = (mongoose.models.PluginParityConfig ||
  mongoose.model(
    "PluginParityConfig",
    parityConfigSchema
  )) as unknown as ConfigurationModel<ParityConfigDocument>;

type Caller = "admin" | "anonymous" | "notAdmin";

interface Users {
  adminId: string;
  notAdminId: string;
}

interface PluginRow {
  /** Who sends the request. */
  as: Caller;
  /** Raw request body; JSON bodies are stringified before sending. */
  body?: unknown;
  /** Builds a fresh, unbuilt app with only this plugin registered. */
  build: () => TerrenoApp;
  headers?: Record<string, string>;
  method: "DELETE" | "GET" | "PATCH" | "POST";
  path: (users: Users) => string;
  plugin: string;
  /** Rows that must reach a handler that answers 404 pin its status and title. */
  expectHandler?: {status: number; title: string};
  /** Seeds data both adapters need before the request. */
  seed?: () => Promise<void>;
}

interface Outcome {
  body: unknown;
  status: number;
}

const baseApp = (options: Partial<ConstructorParameters<typeof TerrenoApp>[0]> = {}): TerrenoApp =>
  new TerrenoApp({
    logRequests: false,
    rateLimit: false,
    skipListen: true,
    userModel: typedUserModel,
    ...options,
  });

const buildRbacAccess = (): ReturnType<typeof createAccess> =>
  createAccess({
    connection: mongoose.connection,
    resolvePermissions: async ({user}) =>
      (user as {admin?: boolean}).admin ? {rbac: ["read"]} : {},
    statements: terrenoStatements,
    userModel: typedUserModel,
  } as never);

const buildOrgAccess = (): ReturnType<typeof createAccess> =>
  createAccess({
    connection: mongoose.connection,
    organizations: true,
    statements: terrenoStatements,
    userModel: typedUserModel,
  });

const buildWebhooks = (): WebhooksApp => {
  const webhooks = new WebhooksApp({idempotency: {store: "memory"}});
  webhooks.route({
    eventId: (req) => String((req.body as {id?: string})?.id ?? ""),
    handler: () => undefined,
    path: "/webhooks/example",
    source: "example",
    verify: hmacSignature({header: "X-Webhook-Signature", secret: WEBHOOK_SECRET}),
  });
  return webhooks;
};

const buildOrgsWithSecurity = (): TerrenoApp => {
  const accountSecurity = new AccountSecurityApp({audit: false, userModel: typedUserModel});
  return baseApp()
    .register(accountSecurity)
    .register(new OrgsApp({access: buildOrgAccess(), accountSecurity, userModel: typedUserModel}));
};

const seedOrgRoles = async (): Promise<void> => {
  await buildOrgAccess().roles.seedDefaults();
};

/** An organization id that does not exist, so the org security handler answers 404. */
const MISSING_ORG_ID = "0123456789abcdef01234567";

const RECOVERY_OPTIONS = {
  authOptions: {
    publicAppUrl: "https://app.example.com",
    sendMail: async (): Promise<void> => undefined,
  },
};

const PLUGINS: PluginRow[] = [
  {
    as: "notAdmin",
    build: () => baseApp().register(new ConsentApp()),
    method: "GET",
    path: () => "/consents/pending",
    plugin: "consent",
  },
  {
    as: "admin",
    build: () => baseApp().register(new ConsentApp()),
    method: "GET",
    path: () => "/consent-forms",
    plugin: "consent",
  },
  {
    as: "admin",
    build: () => baseApp().register(new ConsentApp()),
    method: "GET",
    path: () => "/consent-responses",
    plugin: "consent",
  },
  {
    as: "notAdmin",
    build: () =>
      baseApp().register(new OrgsApp({access: buildOrgAccess(), userModel: typedUserModel})),
    method: "GET",
    path: () => "/orgs/mine",
    plugin: "orgs",
    seed: seedOrgRoles,
  },
  {
    as: "admin",
    build: buildOrgsWithSecurity,
    expectHandler: {status: 404, title: "Organization not found"},
    method: "GET",
    path: ({notAdminId}) => `/orgs/${MISSING_ORG_ID}/members/${notAdminId}/security`,
    plugin: "orgs",
    seed: seedOrgRoles,
  },
  {
    as: "notAdmin",
    body: {},
    build: () => {
      clearSyncRegistry();
      return baseApp()
        .register(new SyncApp({}))
        .register(new NotificationsApp({userModel: UserModel}));
    },
    method: "POST",
    path: () => "/notifications/mark-all-read",
    plugin: "notifications",
  },
  {
    as: "admin",
    build: () =>
      baseApp().register(rbacRouter({access: buildRbacAccess(), userModel: typedUserModel})),
    method: "GET",
    path: () => "/rbac/statements",
    plugin: "rbac",
  },
  {
    as: "admin",
    build: () => baseApp().register(new AuditApp()),
    method: "GET",
    path: () => "/audit-events",
    plugin: "audit",
  },
  {
    as: "admin",
    build: () => baseApp().register(new ConfigurationApp({model: ParityConfig as never})),
    method: "GET",
    path: () => "/configuration/meta",
    plugin: "configuration",
  },
  {
    as: "anonymous",
    build: () => baseApp().register(new VersionCheckPlugin()),
    method: "GET",
    path: () => "/version-check?platform=web&version=100",
    plugin: "versionCheck",
  },
  {
    as: "notAdmin",
    body: {entries: [{level: "error", message: "from parity"}]},
    build: () => baseApp(),
    method: "POST",
    path: () => "/__terreno/browser-logs",
    plugin: "browserLogs",
  },
  {
    as: "admin",
    build: () =>
      baseApp().register(new AccountSecurityApp({audit: false, userModel: typedUserModel})),
    method: "GET",
    path: ({notAdminId}) => `/users/${notAdminId}/security`,
    plugin: "accountSecurity",
  },
  {
    as: "anonymous",
    body: WEBHOOK_BODY,
    build: () => baseApp().register(buildWebhooks()),
    headers: {"X-Webhook-Signature": WEBHOOK_HMAC_HEX},
    method: "POST",
    path: () => "/webhooks/example",
    plugin: "webhooks",
  },
  {
    as: "anonymous",
    body: {email: "notAdmin@example.com"},
    build: () =>
      baseApp({
        authOptions: {
          publicAppUrl: "https://app.example.com",
          sendMail: async () => undefined,
        },
      }),
    method: "POST",
    path: () => "/auth/forgotPassword",
    plugin: "authRecovery",
  },
  // Error bodies must match too: Express sends no requestId on these, so neither may toFetch.
  {
    as: "anonymous",
    body: {password: "abcdefgh1234", token: "not-a-real-token"},
    build: () => baseApp(RECOVERY_OPTIONS),
    expectHandler: {status: 400, title: "Invalid or expired reset token"},
    method: "POST",
    path: () => "/auth/resetPassword",
    plugin: "authRecovery",
  },
  {
    as: "anonymous",
    body: {password: "abcdefgh1234", token: "not-a-real-token"},
    build: () => baseApp(RECOVERY_OPTIONS),
    expectHandler: {status: 400, title: "Invalid or expired reset token"},
    method: "POST",
    path: () => "/resetPassword",
    plugin: "authRecovery",
  },
  {
    as: "anonymous",
    body: {token: "not-a-real-token"},
    build: () => baseApp(RECOVERY_OPTIONS),
    expectHandler: {status: 400, title: "Invalid or expired verification token"},
    method: "POST",
    path: () => "/auth/verifyEmail",
    plugin: "authRecovery",
  },
];

// Ids, timestamps, and request ids differ between the two runs, so compare shape, not values.
const normalize = (outcome: Outcome): Outcome => ({
  body: JSON.parse(
    JSON.stringify(outcome.body ?? null)
      .replace(ISO_DATE, "<date>")
      .replace(HEX_ID, "<id>")
      .replace(REQUEST_ID, "<request>")
  ),
  status: outcome.status,
});

const encodeBody = (body: unknown): string | undefined => {
  if (body === undefined) {
    return undefined;
  }
  return typeof body === "string" ? body : JSON.stringify(body);
};

const viaFetch = async (
  app: TerrenoApp,
  {
    body,
    headers,
    method,
    path,
    token,
  }: {
    body?: unknown;
    headers?: Record<string, string>;
    method: string;
    path: string;
    token?: string;
  }
): Promise<Outcome> => {
  const handler = toFetch(app as never);
  const res = await handler(
    new Request(`http://localhost${path}`, {
      body: encodeBody(body),
      headers: {
        "content-type": "application/json",
        ...(token ? {authorization: `Bearer ${token}`} : {}),
        ...headers,
      },
      method,
    })
  );
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return {body: parsed, status: res.status};
};

const viaExpress = async (
  app: TerrenoApp,
  {
    body,
    headers,
    method,
    path,
    token,
  }: {
    body?: unknown;
    headers?: Record<string, string>;
    method: string;
    path: string;
    token?: string;
  }
): Promise<Outcome> => {
  let req = supertest(app.build())
    [method.toLowerCase() as "get"](path)
    .set("content-type", "application/json");
  if (token) {
    req = req.set("authorization", `Bearer ${token}`);
  }
  for (const [key, value] of Object.entries(headers ?? {})) {
    req = req.set(key, value);
  }
  const res = await (body === undefined ? req : req.send(encodeBody(body) as string));
  return {
    body: res.text ? (Object.keys(res.body ?? {}).length ? res.body : res.text) : null,
    status: res.status,
  };
};

describe("built-in plugin parity: toFetch and toExpress", () => {
  let users: Users;
  let tokens: Record<Caller, string | undefined>;
  let prevNodeEnv: NodeJS.ProcessEnv["NODE_ENV"];
  let prevCwd: string;
  let logsDir: string;

  // setupDb recreates the users, so every reset needs fresh ids and tokens.
  const resetDb = async (): Promise<void> => {
    const [admin, notAdmin] = await setupDb();
    await mongoose.connection.collection("auditevents").deleteMany({});
    await mongoose.connection.collection("pluginparityconfigs").deleteMany({});
    users = {adminId: String(admin._id), notAdminId: String(notAdmin._id)};
    tokens = {
      admin: (await generateTokens(admin)).token as string,
      anonymous: undefined,
      notAdmin: (await generateTokens(notAdmin)).token as string,
    };
  };

  beforeEach(async () => {
    prevNodeEnv = process.env.NODE_ENV;
    prevCwd = process.cwd();
    // The browser-logs route is dev-only and writes under the working directory.
    process.env.NODE_ENV = "development";
    const base = process.env.TERRENO_TEST_TMP ?? tmpdir();
    mkdirSync(base, {recursive: true});
    logsDir = mkdtempSync(join(base, "terreno-plugin-parity-"));
    process.chdir(logsDir);
    resetAuditRecorderForTests();
    await resetDb();
  });

  afterEach(() => {
    process.chdir(prevCwd);
    process.env.NODE_ENV = prevNodeEnv ?? "test";
    rmSync(logsDir, {force: true, recursive: true});
    resetAuditRecorderForTests();
  });

  it("has one row for each of the 11 built-in plugins", () => {
    expect([...new Set(PLUGINS.map((row) => row.plugin))].sort()).toEqual(
      [
        "accountSecurity",
        "audit",
        "authRecovery",
        "browserLogs",
        "configuration",
        "consent",
        "notifications",
        "orgs",
        "rbac",
        "versionCheck",
        "webhooks",
      ].sort()
    );
  });

  for (const row of PLUGINS) {
    const label = `${row.method} ${row.path({adminId: "<admin>", notAdminId: "<user>"})}`;
    it(`serves ${row.plugin} ${label} through toFetch with the same status and body as Express`, async () => {
      await row.seed?.();
      const fetched = await viaFetch(row.build(), {
        body: row.body,
        headers: row.headers,
        method: row.method,
        path: row.path(users),
        token: tokens[row.as],
      });
      await resetDb();
      await row.seed?.();
      const expressed = await viaExpress(row.build(), {
        body: row.body,
        headers: row.headers,
        method: row.method,
        path: row.path(users),
        token: tokens[row.as],
      });
      if (row.expectHandler) {
        // The route's own handler answered, not the fetch core's route-not-found fallback.
        expect(expressed.status).toBe(row.expectHandler.status);
        expect((expressed.body as {title?: string}).title).toBe(row.expectHandler.title);
        expect(fetched.status).toBe(row.expectHandler.status);
        expect((fetched.body as {code?: string}).code).not.toBe("route-not-found");
        expect((fetched.body as {title?: string}).title).toBe(row.expectHandler.title);
      } else {
        // The Express answer is the contract; the route must exist there and not be a 404 under
        // toFetch either.
        expect(expressed.status).not.toBe(404);
        expect(fetched.status).not.toBe(404);
      }
      // Keys are compared as-is, so a requestId present on one adapter only is a mismatch.
      expect(Object.keys((fetched.body ?? {}) as object).sort()).toEqual(
        Object.keys((expressed.body ?? {}) as object).sort()
      );
      expect(normalize(fetched)).toEqual(normalize(expressed));
    });
  }

  describe("webhook signatures read the raw body on both adapters", () => {
    const send = async (adapter: "express" | "fetch", body: string): Promise<Outcome> => {
      const app = baseApp().register(buildWebhooks());
      const request = {
        body,
        headers: {"X-Webhook-Signature": WEBHOOK_HMAC_HEX},
        method: "POST",
        path: "/webhooks/example",
      };
      return adapter === "fetch" ? viaFetch(app, request) : viaExpress(app, request);
    };

    for (const adapter of ["fetch", "express"] as const) {
      it(`accepts a valid HMAC with 200 on ${adapter}`, async () => {
        const res = await send(adapter, WEBHOOK_BODY);
        expect(res.status).toBe(200);
        expect((res.body as {received?: boolean}).received).toBe(true);
      });

      it(`rejects a tampered body with 401 on ${adapter}`, async () => {
        const res = await send(adapter, TAMPERED_BODY);
        expect(res.status).toBe(401);
      });
    }
  });
});
