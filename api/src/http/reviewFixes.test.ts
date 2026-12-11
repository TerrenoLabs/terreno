import {describe, expect, it} from "bun:test";
import mongoose from "mongoose";
import {Permissions} from "../permissions";
import {createMemoryRateLimitStore} from "../rateLimit/memoryStore";
import {z} from "../zodOpenApi";
import {defineRoutes} from "./defineRoutes";
import {forwardedIp} from "./stack";
import {toFetch} from "./toFetch";

const table = defineRoutes("/api", {
  "GET /cast": {
    allowAnonymous: true,
    handler: () => {
      throw new mongoose.Error.CastError("ObjectId", "nope", "_id");
    },
    permissions: [Permissions.IsAny],
  },
  "GET /hello": {
    allowAnonymous: true,
    handler: () => ({ok: true}),
    permissions: [Permissions.IsAny],
  },
  "GET /list": {
    allowAnonymous: true,
    handler: ({query}) => ({query}),
    permissions: [Permissions.IsAny],
    query: z.any(),
  },
  "POST /auth/sign-in/email": {
    allowAnonymous: true,
    handler: () => ({ok: true}),
    permissions: [Permissions.IsAny],
  },
});

const server = (address: string) => ({requestIP: () => ({address})});

describe("fetch rate limit addresses", () => {
  it("gives two socket addresses separate buckets", async () => {
    const handler = toFetch(table, {
      rateLimit: {limits: {authMax: 1}, storeImpl: createMemoryRateLimitStore()},
    });
    const login = (): Request => new Request("http://x/api/auth/sign-in/email", {method: "POST"});
    expect((await handler(login(), server("1.1.1.1"))).status).toBe(200);
    expect((await handler(login(), server("1.1.1.1"))).status).toBe(429);
    expect((await handler(login(), server("2.2.2.2"))).status).toBe(200);
  });

  it("does not put address-less anonymous callers in one shared bucket", async () => {
    const handler = toFetch(table, {
      rateLimit: {limits: {authMax: 1}, storeImpl: createMemoryRateLimitStore()},
    });
    const login = (): Request => new Request("http://x/api/auth/sign-in/email", {method: "POST"});
    for (let i = 0; i < 3; i++) {
      expect((await handler(login())).status).toBe(200);
    }
  });
});

describe("forwardedIp with subnet trust", () => {
  const req = (xff: string): Request =>
    new Request("http://x/", {headers: {"x-forwarded-for": xff}});

  it("ignores the header from an untrusted peer", () => {
    expect(
      forwardedIp({peer: "8.8.8.8", request: req("6.6.6.6"), trustProxy: ["10.0.0.0/8"] as never})
    ).toBe("8.8.8.8");
  });

  it("walks past trusted hops from a trusted peer", () => {
    const trustProxy = ["10.0.0.0/8"] as never;
    expect(forwardedIp({peer: "10.0.0.2", request: req("6.6.6.6, 10.0.0.9"), trustProxy})).toBe(
      "6.6.6.6"
    );
    expect(forwardedIp({peer: "10.0.0.2", request: req("9.9.9.9, 6.6.6.6"), trustProxy})).toBe(
      "6.6.6.6"
    );
  });

  it("supports a comma string, named subnets, and IPv6", () => {
    expect(
      forwardedIp({peer: "::1", request: req("6.6.6.6"), trustProxy: "loopback" as never})
    ).toBe("6.6.6.6");
    expect(
      forwardedIp({peer: "fd00::1", request: req("6.6.6.6"), trustProxy: "uniquelocal" as never})
    ).toBe("6.6.6.6");
  });

  it("needs a socket address, and zero hops trusts nothing", () => {
    expect(forwardedIp({request: req("6.6.6.6"), trustProxy: ["10.0.0.0/8"] as never})).toBe(
      undefined
    );
    expect(forwardedIp({peer: "10.0.0.2", request: req("6.6.6.6"), trustProxy: 0})).toBe(undefined);
  });

  it("does not let a spoofed header buy a fresh rate limit bucket", async () => {
    const handler = toFetch(table, {
      rateLimit: {
        limits: {authMax: 1},
        storeImpl: createMemoryRateLimitStore(),
        trustProxy: ["10.0.0.0/8"] as never,
      },
    });
    const login = (xff: string): Request =>
      new Request("http://x/api/auth/sign-in/email", {
        headers: {"x-forwarded-for": xff},
        method: "POST",
      });
    expect((await handler(login("3.3.3.3"), server("8.8.8.8"))).status).toBe(200);
    expect((await handler(login("4.4.4.4"), server("8.8.8.8"))).status).toBe(429);
  });
});

describe("fetch error and query parity", () => {
  it("answers a Mongoose CastError from a handler with 400", async () => {
    const res = await toFetch(table, {rateLimit: false})(new Request("http://x/api/cast"));
    expect(res.status).toBe(400);
    expect(((await res.json()) as {title: string}).title).toBe("Validation failed");
  });

  it("calls a CORS origin callback for requests and preflights", async () => {
    const handler = toFetch(table, {
      corsOrigin: ((origin: string | undefined, done: (e: Error | null, ok?: boolean) => void) =>
        done(null, origin === "https://ok.example")) as never,
      rateLimit: false,
    });
    const allowed = await handler(
      new Request("http://x/api/hello", {headers: {origin: "https://ok.example"}})
    );
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://ok.example");
    const denied = await handler(
      new Request("http://x/api/hello", {headers: {origin: "https://bad.example"}})
    );
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    const preflight = await handler(
      new Request("http://x/api/hello", {
        headers: {"access-control-request-method": "GET", origin: "https://ok.example"},
        method: "OPTIONS",
      })
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toContain("GET");
  });

  it("parses repeated and bracketed query keys like Express", async () => {
    const handler = toFetch(table, {rateLimit: false});
    const res = await handler(new Request("http://x/api/list?a=1&a=2&f[b]=3"));
    expect(((await res.json()) as {data: {query: unknown}}).data.query).toEqual({
      a: ["1", "2"],
      f: {b: "3"},
    });
  });
});

describe("toFetch with several apps", () => {
  it("refuses to merge two TerrenoApps", () => {
    const fakeApp = {fetchSetup: () => ({pipeline: {}, stack: {}, table})} as never;
    expect(() => toFetch([fakeApp, fakeApp])).toThrow("one TerrenoApp");
  });
});
