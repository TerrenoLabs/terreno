import {afterAll, beforeAll, describe, expect, it} from "bun:test";
import http from "node:http";
import {generateTokens, TerrenoApp, toFetch, type UserModel as UserModelType} from "@terreno/api";
import {UserModel} from "@terreno/api/testing";
import mongoose from "mongoose";
import request from "supertest";
import {DEFAULT_APP_CONFIG} from "./appConfig";
import {AdminSpaServeApp} from "./serve";
import {
  removeStubSsrBuild,
  STUB_ASSET_CONTENT,
  STUB_ASSET_PATH,
  writeStubSsrBuild,
} from "./testing/ssrStubBuild";

// T12: the admin SPA's static files and page fallback are fetch-core `file` replies, served
// by `toFetch` as well as Express.

const ORIGIN = "http://localhost";
let distDir: string;
let distDirWithoutServer: string;
let distDirDeep: string;

beforeAll(() => {
  distDir = writeStubSsrBuild();
  distDirWithoutServer = writeStubSsrBuild({omitServer: true});
  distDirDeep = writeStubSsrBuild({
    extraRoutes: [{loaderSource: "exports.loader = () => ({});", path: "/some/deep/link"}],
  });
});

afterAll(() => {
  removeStubSsrBuild(distDir);
  removeStubSsrBuild(distDirWithoutServer);
  removeStubSsrBuild(distDirDeep);
});

const makeTerrenoApp = (dir: string): TerrenoApp =>
  new TerrenoApp({
    legacyAuth: false,
    rateLimit: false,
    skipListen: true,
    userModel: UserModel as unknown as UserModelType,
  } as never).register(new AdminSpaServeApp({appConfig: {brandName: "Acme Fetch"}, distDir: dir}));

const serve = (dir: string): ((req: Request) => Promise<Response>) =>
  toFetch(makeTerrenoApp(dir) as never);

/** Loopback backend that answers the gate's reads as a signed-in admin. */
const startAdminStub = async (): Promise<{close: () => Promise<void>; origin: string}> => {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://stub").pathname;
    const json = (body: unknown): void => {
      res.writeHead(200, {"content-type": "application/json"});
      res.end(JSON.stringify(body));
    };
    if (pathname === "/api/auth/get-session") {
      json({session: {id: "s1", userId: "ba1"}, user: {email: "a@b.c", id: "ba1"}});
      return;
    }
    if (pathname === "/auth/me") {
      json({_id: "u1", admin: true});
      return;
    }
    if (pathname === "/admin/config") {
      json({models: []});
      return;
    }
    json({});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const {port} = server.address() as {port: number};
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
    origin: `http://127.0.0.1:${port}`,
  };
};

describe("AdminSpaServeApp over toFetch", () => {
  it("renders the SPA page for an authenticated multi-segment deep link", async () => {
    const stub = await startAdminStub();
    try {
      // A stub user model keeps the sign-in off Mongo: the bearer token resolves to this admin.
      const admin = {_id: "u1", admin: true, id: "u1"};
      process.env.TOKEN_SECRET ??= "admin-spa-fetch-test-secret";
      process.env.TOKEN_ISSUER ??= "admin-spa-fetch-test";
      process.env.REFRESH_TOKEN_SECRET ??= "admin-spa-fetch-test-refresh";
      process.env.SESSION_SECRET ??= "admin-spa-fetch-test-session";
      // The default app still builds its Express side, so the stub is a real (unconnected) model
      // with the Passport statics; only `findById` is replaced to skip Mongo.
      const stubSchema = new mongoose.Schema({admin: Boolean, email: String});
      stubSchema.statics = {
        createStrategy: () => ({authenticate: () => undefined, name: "local"}),
        deserializeUser: () => undefined,
        serializeUser: () => undefined,
      };
      const stubModel =
        mongoose.models.AdminSpaFetchStub ?? mongoose.model("AdminSpaFetchStub", stubSchema);
      stubModel.findById = (async () => admin) as never;
      const token = (await generateTokens(admin as never)).token as string;
      const app = new TerrenoApp({
        rateLimit: false,
        skipListen: true,
        userModel: stubModel as unknown as UserModelType,
      } as never).register(
        new AdminSpaServeApp({distDir: distDirDeep, internalOrigin: stub.origin})
      );
      const res = await toFetch(app as never)(
        new Request(`${ORIGIN}/console/some/deep/link`, {
          headers: {authorization: `Bearer ${token}`, cookie: "sid=ba1"},
        })
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      const html = await res.text();
      // The SPA page: the server-rendered shell with the base path and brand baked in.
      expect(html).toStartWith("<!DOCTYPE html>");
      expect(html).toContain('window.__ADMIN_SPA_BASE__="/console"');
      expect(html).toContain(`<h1>${DEFAULT_APP_CONFIG.brandName}</h1>`);
      expect(html).toContain('data-testid="admin-spa-login-email"');
    } finally {
      await stub.close();
    }
  });

  it("serves a hashed asset with its bytes and an immutable cache header", async () => {
    const res = await serve(distDir)(new Request(`${ORIGIN}/console${STUB_ASSET_PATH}`));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(STUB_ASSET_CONTENT);
    expect(res.headers.get("cache-control")).toContain("immutable");
  });

  it("serves app-config.json uncached", async () => {
    const res = await serve(distDir)(new Request(`${ORIGIN}/console/app-config.json`));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(((await res.json()) as {brandName: string}).brandName).toBe("Acme Fetch");
  });

  it("renders the SPA page for /console/login with 200 html and no-store, private", async () => {
    const res = await serve(distDir)(new Request(`${ORIGIN}/console/login`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-store, private");
    expect(await res.text()).toContain("Acme Fetch");
  });

  it("answers 503 for a page when the bundle has no server build", async () => {
    const res = await serve(distDirWithoutServer)(new Request(`${ORIGIN}/console/login`));
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("Admin SPA unavailable");
  });
});

/** The response parts a client sees, read the same way from either adapter. */
interface Seen {
  status: number;
  contentType: string | null;
  cacheControl: string | null;
  body: string;
}

/** Drops per-request noise (a requestId in a JSON body, spacing after `;` in a media type). */
const normalize = (seen: Seen): Seen => {
  let body = seen.body;
  if (seen.contentType?.startsWith("application/json")) {
    const {requestId: _requestId, ...rest} = JSON.parse(body) as Record<string, unknown>;
    body = JSON.stringify(rest);
  }
  return {...seen, body, contentType: seen.contentType?.replace(/;\s*/g, "; ") ?? null};
};

const viaFetch = async (dir: string, urlPath: string): Promise<Seen> => {
  const res = await serve(dir)(new Request(`${ORIGIN}${urlPath}`));
  return {
    body: await res.text(),
    cacheControl: res.headers.get("cache-control"),
    contentType: res.headers.get("content-type"),
    status: res.status,
  };
};

const viaExpress = async (dir: string, urlPath: string): Promise<Seen> => {
  const res = await request(makeTerrenoApp(dir).build())
    .get(urlPath)
    .buffer(true)
    .parse((stream, done) => {
      let text = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        text += chunk;
      });
      stream.on("end", () => done(null, text));
    });
  return {
    body: res.body as string,
    cacheControl: (res.headers["cache-control"] as string | undefined) ?? null,
    contentType: (res.headers["content-type"] as string | undefined) ?? null,
    status: res.status,
  };
};

describe("AdminSpaServeApp answers the same over toFetch and Express", () => {
  const cases: Array<{name: string; path: string; dir: () => string}> = [
    {dir: () => distDir, name: "hashed asset", path: `/console${STUB_ASSET_PATH}`},
    {dir: () => distDir, name: "static asset under /assets", path: "/console/assets/logo.png"},
    {dir: () => distDir, name: "app-config.json", path: "/console/app-config.json"},
    {dir: () => distDir, name: "login page", path: "/console/login"},
    {dir: () => distDirWithoutServer, name: "page with no server build", path: "/console/login"},
  ];

  for (const testCase of cases) {
    it(`serves the ${testCase.name} identically`, async () => {
      const expressSeen = await viaExpress(testCase.dir(), testCase.path);
      const fetchSeen = await viaFetch(testCase.dir(), testCase.path);
      expect(expressSeen.status).not.toBe(404);
      expect(normalize(fetchSeen)).toEqual(normalize(expressSeen));
    });
  }
});
