import {afterAll, beforeAll, beforeEach, describe, expect, it, type mock} from "bun:test";
import * as Sentry from "@sentry/bun";
import supertest from "supertest";
import {modelRouter} from "../api";
import type {UserModel as AuthUserModel} from "../auth";
import {generateTokens} from "../auth";
import {APIError} from "../errors";
import {Permissions} from "../permissions";
import {createMemoryRateLimitStore} from "../rateLimit/memoryStore";
import type {RateLimitConsumeArgs, RateLimitStore} from "../rateLimit/types";
import {TerrenoApp} from "../terrenoApp";
import {FoodModel, setupDb, UserModel} from "../tests";
import {z} from "../zodOpenApi";
import {defineRoutes} from "./defineRoutes";
import {createStack, fetchStackWarnings, forwardedIp} from "./stack";
import {toFetch} from "./toFetch";

const captureExceptionMock = Sentry.captureException as unknown as ReturnType<typeof mock>;

const ALLOWED_ORIGIN = "https://app.example.com";
const REQUEST_ID = "req-stack-test-123";

const table = defineRoutes("/api", {
  "GET /boom": {
    allowAnonymous: true,
    handler: () => {
      throw new Error("kaboom");
    },
    permissions: [Permissions.IsAny],
  },
  "GET /me": {
    handler: ({user}) => ({id: String(user?._id)}),
    permissions: [Permissions.IsAuthenticated],
  },
  "GET /quiet-boom": {
    allowAnonymous: true,
    handler: () => {
      throw new APIError({disableExternalErrorTracking: true, status: 500, title: "Quiet"});
    },
    permissions: [Permissions.IsAny],
  },
  "POST /auth/sign-in/email": {
    allowAnonymous: true,
    handler: () => ({ok: true}),
    permissions: [Permissions.IsAny],
  },
  "POST /echo": {
    allowAnonymous: true,
    body: z.object({blob: z.string()}).passthrough(),
    handler: ({body}) => ({length: body.blob.length}),
    permissions: [Permissions.IsAny],
  },
});

const todosTable = defineRoutes("/todos", {
  "GET /": {
    allowAnonymous: true,
    handler: () => [],
    permissions: [Permissions.IsAny],
  },
});

// Success bodies carry the request id, as they do under TerrenoApp's Express stack.
const withoutRequestId = (body: Record<string, unknown>): Record<string, unknown> => {
  const {requestId: _requestId, ...rest} = body;
  return rest;
};

describe("createStack", () => {
  it("returns a list of stages, each a function of (ctx, next)", () => {
    const stages = createStack({});
    expect(Array.isArray(stages)).toBe(true);
    expect(stages.length).toBeGreaterThan(0);
    for (const stage of stages) {
      expect(typeof stage).toBe("function");
    }
  });
});

describe("fetchStackWarnings", () => {
  it("flags the default memory rate limit store as per-instance", () => {
    expect(fetchStackWarnings({})).toEqual(["rate-limit-store-per-instance"]);
    expect(fetchStackWarnings({rateLimit: {store: "memory"}})).toEqual([
      "rate-limit-store-per-instance",
    ]);
  });

  it("does not flag a shared store or disabled rate limiting", () => {
    expect(fetchStackWarnings({rateLimit: {store: "redis"}})).toEqual([]);
    expect(fetchStackWarnings({rateLimit: false})).toEqual([]);
  });
});

describe("app middleware stack under toFetch", () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;
  let notAdminToken: string;
  let notAdminId: string;

  const startServer = (rateLimit?: {storeImpl: RateLimitStore}): void => {
    server?.stop(true);
    server = Bun.serve({
      fetch: toFetch([table, todosTable], {
        bodyLimit: "1mb",
        corsOrigin: [ALLOWED_ORIGIN],
        rateLimit: rateLimit ?? {storeImpl: createMemoryRateLimitStore()},
        userModel: UserModel as unknown as AuthUserModel,
      } as never),
      port: 0,
    });
    baseUrl = `http://localhost:${server.port}`;
  };

  beforeAll(() => {
    startServer();
  });

  afterAll(async () => {
    await server.stop(true);
  });

  beforeEach(async () => {
    const [, notAdmin] = await setupDb();
    notAdminId = String(notAdmin._id);
    notAdminToken = (await generateTokens(notAdmin)).token as string;
    captureExceptionMock.mockClear?.();
    startServer();
  });

  it("returns 429 on the 21st sign-in request in one window", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) {
      const res = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
        body: JSON.stringify({}),
        headers: {"content-type": "application/json"},
        method: "POST",
      });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 20).every((status) => status === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });

  it("answers OPTIONS from an allowed origin with 204 and Access-Control-Allow-Origin", async () => {
    const res = await fetch(`${baseUrl}/todos`, {
      headers: {
        "access-control-request-method": "GET",
        origin: ALLOWED_ORIGIN,
      },
      method: "OPTIONS",
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(ALLOWED_ORIGIN);
  });

  it("sends no Access-Control-Allow-Origin to a disallowed origin", async () => {
    const res = await fetch(`${baseUrl}/todos`, {
      headers: {
        "access-control-request-method": "GET",
        origin: "https://evil.example.com",
      },
      method: "OPTIONS",
    });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("resolves a live user's bearer token", async () => {
    const res = await fetch(`${baseUrl}/api/me`, {
      headers: {authorization: `Bearer ${notAdminToken}`},
    });
    expect(res.status).toBe(200);
    expect(withoutRequestId((await res.json()) as Record<string, unknown>)).toEqual({
      data: {id: notAdminId},
    });
  });

  it("returns 401 for a disabled user's bearer token", async () => {
    await UserModel.updateOne({_id: notAdminId}, {$set: {disabled: true}});
    const res = await fetch(`${baseUrl}/api/me`, {
      headers: {authorization: `Bearer ${notAdminToken}`},
    });
    expect(res.status).toBe(401);
  });

  it("returns 413 for a 2 MB JSON body over the 1 MB limit", async () => {
    const res = await fetch(`${baseUrl}/api/echo`, {
      body: JSON.stringify({blob: "x".repeat(2 * 1024 * 1024)}),
      headers: {"content-type": "application/json"},
      method: "POST",
    });
    expect(res.status).toBe(413);
  });

  it("accepts a JSON body under the limit", async () => {
    const res = await fetch(`${baseUrl}/api/echo`, {
      body: JSON.stringify({blob: "x".repeat(1024)}),
      headers: {"content-type": "application/json"},
      method: "POST",
    });
    expect(res.status).toBe(200);
    expect(withoutRequestId((await res.json()) as Record<string, unknown>)).toEqual({
      data: {length: 1024},
    });
  });

  it("parses a urlencoded body and still enforces the limit", async () => {
    const ok = await fetch(`${baseUrl}/api/echo`, {
      body: "blob=abc",
      headers: {"content-type": "application/x-www-form-urlencoded"},
      method: "POST",
    });
    expect(ok.status).toBe(200);
    expect(withoutRequestId((await ok.json()) as Record<string, unknown>)).toEqual({
      data: {length: 3},
    });
    const big = await fetch(`${baseUrl}/api/echo`, {
      body: `blob=${"x".repeat(2 * 1024 * 1024)}`,
      headers: {"content-type": "application/x-www-form-urlencoded"},
      method: "POST",
    });
    expect(big.status).toBe(413);
  });

  it("returns 500 and one Sentry capture carrying the request id for a non-APIError throw", async () => {
    const res = await fetch(`${baseUrl}/api/boom`, {headers: {"x-request-id": REQUEST_ID}});
    expect(res.status).toBe(500);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(captureExceptionMock.mock.calls)).toContain(REQUEST_ID);
  });

  it("does not capture a 5xx that opts out of external error tracking", async () => {
    const res = await fetch(`${baseUrl}/api/quiet-boom`);
    expect(res.status).toBe(500);
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it("does not capture a 4xx in Sentry", async () => {
    const res = await fetch(`${baseUrl}/api/me`);
    expect(res.status).toBe(401);
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });
});

describe("app middleware stack under toExpress", () => {
  const foodRouter = modelRouter("/food", FoodModel, {
    allowAnonymous: true,
    permissions: {
      create: [Permissions.IsAuthenticated],
      delete: [],
      list: [Permissions.IsAny],
      read: [Permissions.IsAny],
      update: [],
    },
  });

  beforeEach(async () => {
    await setupDb();
  });

  it("returns 429 on the 21st login request", async () => {
    const app = new TerrenoApp({
      logRequests: false,
      rateLimit: {storeImpl: createMemoryRateLimitStore()},
      skipListen: true,
      userModel: UserModel as unknown as AuthUserModel,
    })
      .register(foodRouter)
      .start();
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) {
      const res = await supertest(app)
        .post("/auth/login")
        .send({email: "notAdmin@example.com", password: "password"});
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 20).every((status) => status === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });

  it("counts one rate-limit hit per request, not two", async () => {
    const memory = createMemoryRateLimitStore();
    const calls: RateLimitConsumeArgs[] = [];
    const store: RateLimitStore = {
      consume: (args) => {
        calls.push(args);
        return memory.consume(args);
      },
    };
    const app = new TerrenoApp({
      logRequests: false,
      rateLimit: {storeImpl: store},
      skipListen: true,
      userModel: UserModel as unknown as AuthUserModel,
    })
      .register(foodRouter)
      .start();
    const res = await supertest(app).get("/food");
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
  });
});

describe("forwardedIp", () => {
  const req = (xff: string): Request =>
    new Request("http://localhost/x", {headers: {"x-forwarded-for": xff}});

  it("takes the entry trustProxy hops from the right, ignoring a spoofed left entry", () => {
    expect(forwardedIp({request: req("6.6.6.6, 1.2.3.4"), trustProxy: 1})).toBe("1.2.3.4");
    expect(forwardedIp({request: req("7.7.7.7, 1.2.3.4"), trustProxy: 1})).toBe("1.2.3.4");
  });

  it("takes the leftmost entry for true and ignores the header when untrusted", () => {
    expect(forwardedIp({request: req("6.6.6.6, 1.2.3.4"), trustProxy: true})).toBe("6.6.6.6");
    expect(forwardedIp({request: req("6.6.6.6"), trustProxy: undefined})).toBeUndefined();
  });
});
