import {describe, expect, it} from "bun:test";
import express from "express";
import supertest from "supertest";
import {APIError} from "../errors";
import {Permissions} from "../permissions";
import {UserModel} from "../tests";
import {betterAuthFetchRoutes, meFetchRoutes, openApiFetchRoutes} from "./appRoutes";
import {createContext, createRawUnavailableResponse} from "./context";
import {defineRoutes} from "./defineRoutes";
import {multipart, stream} from "./reply";
import {toExpress} from "./toExpress";
import {toFetch} from "./toFetch";

const collect = async (res: Response): Promise<string> => await res.text();

describe("defineRoutes errors", () => {
  it("rejects a malformed route key", () => {
    expect(() =>
      defineRoutes("/x", {
        "NOPE /bad": {handler: () => ({}), permissions: [Permissions.IsAny]},
      } as never)
    ).toThrow(APIError);
  });

  it("answers 403 when a permission denies the caller", async () => {
    const table = defineRoutes("/x", {
      "GET /locked": {handler: () => ({ok: true}), permissions: [Permissions.IsAdmin]},
    });
    const res = await toFetch(table)(new Request("http://localhost/x/locked"));
    expect([401, 403]).toContain(res.status);
  });
});

describe("stream replies", () => {
  const table = defineRoutes("/s", {
    "GET /boom": {
      allowAnonymous: true,
      handler: () =>
        stream(
          (async function* () {
            yield {n: 1};
            throw new Error("mid-stream failure");
          })(),
          {format: "ndjson"}
        ),
      permissions: [Permissions.IsAny],
    },
    "GET /boom-raw": {
      allowAnonymous: true,
      handler: () =>
        stream(
          (async function* () {
            yield "data: 1\n\n";
            throw new Error("mid-stream failure");
          })(),
          {format: "sse-raw"}
        ),
      permissions: [Permissions.IsAny],
    },
    "GET /ndjson": {
      allowAnonymous: true,
      handler: () =>
        stream(
          (async function* () {
            yield {n: 1};
            yield {n: 2};
          })(),
          {format: "ndjson"}
        ),
      permissions: [Permissions.IsAny],
    },
    "GET /raw": {
      allowAnonymous: true,
      handler: () =>
        stream(
          (async function* () {
            yield "data: hi\n\n";
          })(),
          {format: "sse-raw"}
        ),
      permissions: [Permissions.IsAny],
    },
    "POST /upload": {
      allowAnonymous: true,
      body: multipart({maxBytes: 1024}),
      handler: ({body}) => ({files: (body as {files: unknown[]}).files.length}),
      permissions: [Permissions.IsAny],
    },
  });

  it("frames ndjson and raw sse over fetch", async () => {
    const fetcher = toFetch(table);
    const nd = await fetcher(new Request("http://localhost/s/ndjson"));
    expect(await collect(nd)).toBe('{"n":1}\n{"n":2}\n');
    const raw = await fetcher(new Request("http://localhost/s/raw"));
    expect(raw.headers.get("content-type")).toContain("text/event-stream");
    expect(await collect(raw)).toBe("data: hi\n\n");
  });

  it("frames ndjson and raw sse over express, reporting a mid-stream failure as a last frame", async () => {
    const app = express();
    app.use(toExpress(table));
    expect((await supertest(app).get("/s/ndjson")).text).toBe('{"n":1}\n{"n":2}\n');
    expect((await supertest(app).get("/s/raw")).text).toBe("data: hi\n\n");
    const boom = await supertest(app).get("/s/boom");
    // The raw error text stays out of the stream; only a generic last frame is sent.
    expect(boom.text).toContain("Stream failed");
    const boomRaw = await supertest(app).get("/s/boom-raw");
    expect(boomRaw.text).toBe("data: 1\n\n");
  });

  it("rejects a malformed multipart body with 400", async () => {
    const res = await toFetch(table)(
      new Request("http://localhost/s/upload", {
        body: "not multipart",
        headers: {"content-type": "multipart/form-data; boundary=zzz"},
        method: "POST",
      })
    );
    expect(res.status).toBe(400);
  });
});

describe("raw response stand-in", () => {
  it("answers symbol and then probes with undefined and throws for real members", () => {
    const res = createRawUnavailableResponse();
    expect((res as unknown as {then?: unknown}).then).toBeUndefined();
    expect((res as unknown as Record<symbol, unknown>)[Symbol.iterator]).toBeUndefined();
    expect(() => res.status).toThrow();
  });
});

describe("meFetchRoutes", () => {
  it("replies with the status when there is no signed-in user", async () => {
    const routes = meFetchRoutes({userModel: UserModel}).routes;
    const get = routes.find((route) => route.method === "GET");
    const patch = routes.find((route) => route.method === "PATCH");
    const input = {body: {}, headers: new Headers(), params: {}, query: {}} as never;
    expect(JSON.stringify(await get?.handle(input))).toContain("401");
    expect(JSON.stringify(await patch?.handle(input))).toContain("401");
  });
});

describe("fetch route tables that hand the request on", () => {
  const request = (headers?: Record<string, string>): never =>
    ({request: new Request("http://localhost/openapi.json", {headers})}) as never;

  it("serves the OpenAPI document with an ETag and 304s a repeat", async () => {
    const route = openApiFetchRoutes(() => ({openapi: "3.0.0"})).routes[0];
    expect(await route.handle({} as never)).toBeUndefined();
    const first = (await route.raw?.(request())) as Response;
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag") as string;
    const second = (await route.raw?.(request({"if-none-match": etag}))) as Response;
    expect(second.status).toBe(304);
  });

  it("passes the request to the Better Auth handler", async () => {
    const auth = {handler: async () => new Response("auth ok")};
    const route = betterAuthFetchRoutes({auth: auth as never, basePath: "/api/auth"}).routes[0];
    expect(route.path).toBe("/api/auth/*");
    expect(await route.handle({} as never)).toBeUndefined();
    const res = (await route.raw?.(request())) as Response;
    expect(await res.text()).toBe("auth ok");
  });
});

describe("createContext", () => {
  it("tags an MCP source and a plain source, and exposes the logger", () => {
    const mcp = createContext({req: {isMCPRequest: true} as never});
    expect(mcp.transport).toBe("mcp");
    const direct = createContext({});
    expect(direct.transport).toBe("direct");
    expect(direct.log).toBeDefined();
    expect(direct.request).toBeUndefined();
  });

  it("wraps an Express request so raw.req answers the request itself", () => {
    const req = {
      app: {},
      body: {},
      get: () => undefined,
      headers: {},
      params: {},
      query: {},
      res: {},
    };
    const ctx = createContext({req: req as never});
    expect(ctx.transport).toBe("rest");
    expect((ctx.raw as unknown as {req: unknown}).req).toBe(req);
    expect(ctx.log).toBeDefined();
  });

  it("returns an existing context unchanged", () => {
    const ctx = createContext({});
    expect(createContext({req: ctx as never})).toBe(ctx);
  });
});
