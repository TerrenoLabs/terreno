import {beforeAll, beforeEach, describe, expect, it, setDefaultTimeout} from "bun:test";
import type {Model} from "mongoose";
import mongoose, {Schema} from "mongoose";
import passportLocalMongoose from "passport-local-mongoose";
import supertest from "supertest";
import {modelRouter} from "../api";
import type {UserModel as AuthUserModel} from "../auth";
import {generateTokens} from "../auth";
import {BetterAuthApp} from "../betterAuthApp";
import {clearMCPRegistry} from "../mcp/registry";
import {Permissions} from "../permissions";
import {createdUpdatedPlugin, isDeletedPlugin} from "../plugins";
import {SyncCounter, SyncKey, SyncMutation} from "../sync/models";
import {clearSyncRegistry, registerSync} from "../sync/registry";
import {SyncApp} from "../sync/syncApp";
import {syncPlugin} from "../sync/syncSeqPlugin";
import {TerrenoApp} from "../terrenoApp";
import {setupDb, UserModel} from "../tests";
import {API_ORIGIN, PASSWORD, SECRET, uniqueEmail} from "../tests/betterAuthStubs";
import {z} from "../zodOpenApi";
import {toFetch} from "./toFetch";

setDefaultTimeout(120_000);

// T8: auth, `/auth/me`, OpenAPI, sync, and MCP are served by the fetch core. `toFetch(app)`
// serves a whole TerrenoApp (the interface T9 names); the cast below is only because the
// FetchSource type is widened by the implementation.
const serve = (app: TerrenoApp): ((request: Request) => Promise<Response>) => toFetch(app as never);

const ORIGIN = "http://localhost";
const MCP_ACCEPT = "application/json, text/event-stream";

interface SyncItem {
  name: string;
  ownerId: string;
}

const syncItemSchema = new Schema<SyncItem>({
  name: {description: "The item name", required: true, type: String},
  ownerId: {description: "The user who owns the item", type: String},
});
syncItemSchema.plugin(isDeletedPlugin);
syncItemSchema.plugin(createdUpdatedPlugin);
syncItemSchema.plugin(syncPlugin);
const SyncItemModel =
  (mongoose.models.ServeCoreSyncItem as Model<SyncItem> | undefined) ??
  mongoose.model<SyncItem>("ServeCoreSyncItem", syncItemSchema);

// Better Auth links its users to app users by `betterAuthId`, which the shared UserModel lacks.
const betterAuthUserSchema = new Schema({
  admin: {default: false, description: "Whether the user is an admin", type: Boolean},
  betterAuthId: {description: "Linked Better Auth user id", index: true, type: String},
  email: {description: "Email address", required: true, type: String},
  name: {description: "Display name", type: String},
});
betterAuthUserSchema.plugin(
  passportLocalMongoose as unknown as (target: Schema, options?: Record<string, unknown>) => void,
  {usernameField: "email"}
);
const betterAuthUserModel = (mongoose.models.ServeCoreBetterAuthUser ??
  mongoose.model("ServeCoreBetterAuthUser", betterAuthUserSchema)) as unknown as AuthUserModel;

const itemSchema = new Schema({title: {description: "The item title", type: String}});
const ItemModel = mongoose.models.ServeCoreItem ?? mongoose.model("ServeCoreItem", itemSchema);

const itemRouter = () =>
  modelRouter("/serve-core-items", ItemModel, {
    collectionActions: {
      bulkComplete: {
        body: z.object({ids: z.array(z.string()).min(1)}).strict(),
        handler: async ({body}) => ({matched: body.ids.length}),
        mcp: {name: "todos_bulk_complete"},
        method: "POST",
        permissions: [Permissions.IsAuthenticated],
      },
    },
    permissions: {
      create: [Permissions.IsAuthenticated],
      delete: [],
      list: [Permissions.IsAuthenticated],
      read: [Permissions.IsAuthenticated],
      update: [],
    },
  });

const jsonRequest = (
  path: string,
  init: {body?: unknown; headers?: Record<string, string>; method?: string} = {}
): Request =>
  new Request(`${ORIGIN}${path}`, {
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    headers: {"content-type": "application/json", ...init.headers},
    method: init.method ?? "GET",
  });

interface JsonBody {
  [key: string]: JsonBody & JsonBody[] & string & number;
}

const readJson = async (response: Response): Promise<JsonBody> => JSON.parse(await response.text());

describe("fetch core serves auth, openapi, sync, and mcp", () => {
  const originalEnv = process.env;
  let user: Awaited<ReturnType<typeof setupDb>>[1];
  let token: string;

  beforeAll(async () => {
    await Promise.all([
      SyncCounter.ensureIndexes(),
      SyncKey.ensureIndexes(),
      SyncMutation.ensureIndexes(),
    ]);
  });

  beforeEach(async () => {
    process.env = {
      ...originalEnv,
      REFRESH_TOKEN_SECRET: "test-refresh-secret",
      SESSION_SECRET: "test-session-secret",
      TOKEN_EXPIRES_IN: "1h",
      TOKEN_ISSUER: "test-issuer",
      TOKEN_SECRET: "test-secret",
    };
    clearMCPRegistry();
    clearSyncRegistry();
    const users = await setupDb();
    user = users[1];
    token = (await generateTokens(user as never)).token as string;
    await SyncItemModel.collection.deleteMany({});
  });

  const buildLegacyApp = (): TerrenoApp =>
    new TerrenoApp({
      legacyAuth: true,
      rateLimit: false,
      skipListen: true,
      userModel: UserModel as unknown as AuthUserModel,
    } as never).register(itemRouter());

  describe("Better Auth", () => {
    it("signs up, signs in, then GET /auth/me returns 200", async () => {
      const app = new TerrenoApp({
        legacyAuth: false,
        rateLimit: false,
        skipListen: true,
        userModel: betterAuthUserModel,
      } as never).register(
        new BetterAuthApp({
          config: {baseURL: API_ORIGIN, enabled: true, secret: SECRET},
          userModel: betterAuthUserModel,
        })
      );
      const fetchHandler = serve(app);
      const email = uniqueEmail("serve-core");

      const signUp = await fetchHandler(
        jsonRequest("/api/auth/sign-up/email", {
          body: {email, name: "Serve Core", password: PASSWORD},
          headers: {origin: API_ORIGIN},
          method: "POST",
        })
      );
      expect(signUp.status).toBe(200);

      const signIn = await fetchHandler(
        jsonRequest("/api/auth/sign-in/email", {
          body: {email, password: PASSWORD},
          headers: {origin: API_ORIGIN},
          method: "POST",
        })
      );
      expect(signIn.status).toBe(200);
      const cookie = signIn.headers
        .getSetCookie()
        .map((entry) => entry.split(";")[0])
        .join("; ");
      expect(cookie).not.toBe("");

      const me = await fetchHandler(jsonRequest("/auth/me", {headers: {cookie}}));
      expect(me.status).toBe(200);
      const meBody = (await readJson(me)) as unknown as {data: {email: string}};
      expect(meBody.data.email).toBe(email);
    });

    it("GET /auth/me without a session is 401", async () => {
      const response = await serve(buildLegacyApp())(jsonRequest("/auth/me"));
      expect(response.status).toBe(401);
    });
  });

  describe("/auth/me", () => {
    it("GET matches Express for a legacy bearer JWT", async () => {
      const app = buildLegacyApp();
      const expected = await supertest(app.build())
        .get("/auth/me")
        .set("authorization", `Bearer ${token}`);
      const response = await serve(app)(
        jsonRequest("/auth/me", {headers: {authorization: `Bearer ${token}`}})
      );
      expect(expected.status).toBe(200);
      expect(response.status).toBe(200);
      expect((await readJson(response)).data).toEqual(expected.body.data);
    });

    it("PATCH updates the profile", async () => {
      const app = buildLegacyApp();
      const response = await serve(app)(
        jsonRequest("/auth/me", {
          body: {name: "Renamed Over Fetch"},
          headers: {authorization: `Bearer ${token}`},
          method: "PATCH",
        })
      );
      expect(response.status).toBe(200);
      const patched = (await readJson(response)) as unknown as {data: {name: string}};
      expect(patched.data.name).toBe("Renamed Over Fetch");
      expect((await UserModel.findById(user._id))?.name).toBe("Renamed Over Fetch");
    });

    it("rejects a malformed bearer token with 401", async () => {
      const response = await serve(buildLegacyApp())(
        jsonRequest("/auth/me", {headers: {authorization: "Bearer not-a-jwt"}})
      );
      expect(response.status).toBe(401);
    });

    it("the pipeline verifies legacy bearer JWTs for model routes", async () => {
      const response = await serve(buildLegacyApp())(
        jsonRequest("/serve-core-items", {headers: {authorization: `Bearer ${token}`}})
      );
      expect(response.status).toBe(200);
    });
  });

  describe("/openapi.json", () => {
    it("is served from the route table with the registered paths", async () => {
      const app = buildLegacyApp();
      const response = await serve(app)(jsonRequest("/openapi.json"));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      const spec = await readJson(response);
      expect(spec.openapi).toBeDefined();
      // Express documents a router's collection route with a trailing slash.
      expect(Object.keys(spec.paths)).toContain("/serve-core-items/");
      expect(Object.keys(spec.paths)).toContain("/auth/me");
    });

    it("answers a matching If-None-Match with 304", async () => {
      const fetchHandler = serve(buildLegacyApp());
      const first = await fetchHandler(jsonRequest("/openapi.json"));
      const etag = first.headers.get("etag");
      expect(etag).toBeTruthy();
      const second = await fetchHandler(
        jsonRequest("/openapi.json", {headers: {"if-none-match": etag as string}})
      );
      expect(second.status).toBe(304);
    });
  });

  describe("sync", () => {
    const buildSyncApp = (): TerrenoApp => {
      registerSync({
        config: {scope: {type: "owner"}},
        model: SyncItemModel as unknown as Model<unknown>,
        options: {
          permissions: {
            create: [Permissions.IsAuthenticated],
            delete: [Permissions.IsAuthenticated],
            list: [Permissions.IsAuthenticated],
            read: [Permissions.IsAuthenticated],
            update: [Permissions.IsAuthenticated],
          },
        } as never,
        routePath: "/serveCoreItems",
      });
      return new TerrenoApp({
        legacyAuth: true,
        rateLimit: false,
        skipListen: true,
        userModel: UserModel as unknown as AuthUserModel,
      } as never).register(new SyncApp({getUserScopes: () => []}));
    };

    it("snapshot over toFetch has the same payload as Express", async () => {
      const app = buildSyncApp();
      await SyncItemModel.create({name: "Synced", ownerId: String(user._id)});
      const path = `/sync/snapshot?stream=${encodeURIComponent(`serveCoreItems|owner:${user._id}`)}`;
      const headers = {authorization: `Bearer ${token}`};

      const expected = await supertest(app.build()).get(path).set(headers);
      const response = await serve(app)(jsonRequest(path, {headers}));

      expect(expected.status).toBe(200);
      expect(response.status).toBe(200);
      // Each transport mints its own request id; every other field must match.
      const {requestId: _fetchRequestId, ...body} = await readJson(response);
      const {requestId: _expressRequestId, ...expectedBody} = expected.body;
      expect(body).toEqual(expectedBody);
      expect(body.entities ?? body.data).toBeDefined();
    });

    it("snapshot requires authentication", async () => {
      const response = await serve(buildSyncApp())(
        jsonRequest(`/sync/snapshot?stream=${encodeURIComponent("serveCoreItems|owner:x")}`)
      );
      expect(response.status).toBe(401);
    });

    it("snapshot of another user's stream is 403", async () => {
      const response = await serve(buildSyncApp())(
        jsonRequest(
          `/sync/snapshot?stream=${encodeURIComponent("serveCoreItems|owner:someoneElse")}`,
          {headers: {authorization: `Bearer ${token}`}}
        )
      );
      expect(response.status).toBe(403);
    });
  });

  describe("MCP over the web-standard streamable HTTP transport", () => {
    const rpc = (method: string, params: unknown = {}, headers: Record<string, string> = {}) =>
      jsonRequest("/mcp", {
        body: {id: 1, jsonrpc: "2.0", method, params},
        headers: {accept: MCP_ACCEPT, authorization: `Bearer ${token}`, ...headers},
        method: "POST",
      });

    it("tools/list includes todos_bulk_complete", async () => {
      const response = await serve(buildLegacyApp())(rpc("tools/list"));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("todos_bulk_complete");
    });

    it("tools/call runs the action and returns its result", async () => {
      const response = await serve(buildLegacyApp())(
        rpc("tools/call", {arguments: {ids: ["a", "b"]}, name: "todos_bulk_complete"})
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("matched");
    });

    it("answers 401 to a credential-less request when mcpRequireAuth is set", async () => {
      const app = new TerrenoApp({
        legacyAuth: true,
        mcpRequireAuth: true,
        rateLimit: false,
        skipListen: true,
        userModel: UserModel as unknown as AuthUserModel,
      } as never).register(itemRouter());
      const response = await serve(app)(
        jsonRequest("/mcp", {
          body: {id: 1, jsonrpc: "2.0", method: "tools/list", params: {}},
          headers: {accept: MCP_ACCEPT},
          method: "POST",
        })
      );
      expect(response.status).toBe(401);
    });
  });
});
