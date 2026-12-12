import {describe, expect, it} from "bun:test";
import {AsyncLocalStorage} from "node:async_hooks";
import express from "express";
import supertest from "supertest";
import {APIError} from "../errors";
import type {RouteDef, RouteTable} from "./defineRoutes";
import {file, redirect} from "./reply";
import {toExpress} from "./toExpress";
import {toFetch} from "./toFetch";

const ORIGIN = "http://localhost";

const openRoute = (path: string, handle: RouteDef["handle"]): RouteDef => ({
  allowAnonymous: true,
  handle,
  method: "GET",
  path,
  status: 200,
  unwrapResponse: true,
});

const table: RouteTable = {
  routes: [
    openRoute("/pages/gone", async () =>
      file({
        body: "Service unavailable",
        contentType: "text/plain; charset=utf-8",
        filename: "message.txt",
        headers: {"cache-control": "no-store", "content-disposition": "inline"},
        status: 503,
      })
    ),
    openRoute("/pages/login", async () =>
      redirect("/pages/home", 302, {"cache-control": "no-store, private"})
    ),
  ],
};

const urlRoute = openRoute("/echo/*", async (input) => ({url: input.url}));

describe("file() with a status", () => {
  it("answers with that status and its headers over toFetch", async () => {
    const res = await toFetch(table)(new Request(`${ORIGIN}/pages/gone`));
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe("inline");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("Service unavailable");
  });

  it("answers with that status and its headers over Express", async () => {
    const app = express().use(toExpress(table));
    const res = await supertest(app).get("/pages/gone");
    expect(res.status).toBe(503);
    expect(res.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(res.headers["content-disposition"]).toBe("inline");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.text).toBe("Service unavailable");
  });
});

describe("redirect() with headers", () => {
  it("sends the headers with the Location over toFetch", async () => {
    const res = await toFetch(table)(new Request(`${ORIGIN}/pages/login`));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/pages/home");
    expect(res.headers.get("cache-control")).toBe("no-store, private");
  });

  it("sends the headers with the Location over Express", async () => {
    const app = express().use(toExpress(table));
    const res = await supertest(app).get("/pages/login").redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/pages/home");
    expect(res.headers["cache-control"]).toBe("no-store, private");
  });
});

describe("RouteInput.url", () => {
  it("is the request URL with its query over toFetch", async () => {
    const res = await toFetch({routes: [urlRoute]})(new Request(`${ORIGIN}/echo/a/b?q=1`));
    expect(((await res.json()) as {url: string}).url).toBe(`${ORIGIN}/echo/a/b?q=1`);
  });

  it("is the request URL with its query over Express", async () => {
    const app = express().use(toExpress({routes: [urlRoute]}));
    const res = await supertest(app).get("/echo/a/b?q=1");
    expect(new URL(res.body.url as string).pathname).toBe("/echo/a/b");
    expect(new URL(res.body.url as string).search).toBe("?q=1");
  });
});

describe("toExpress middleware options", () => {
  const build = (): {app: express.Application; seen: string[]} => {
    const seen: string[] = [];
    const app = express();
    app.use(
      toExpress(table, {
        before: [
          (req, _res, next) => {
            seen.push(`before ${req.path}`);
            next();
          },
        ],
        mountMiddleware: [
          (req, _res, next) => {
            seen.push(`mount ${req.path}`);
            (req as unknown as {marked: boolean}).marked = true;
            next();
          },
        ],
      })
    );
    app.get("/after", (req, res) => {
      res.json({marked: (req as unknown as {marked?: boolean}).marked === true});
    });
    return {app, seen};
  };

  it("runs `before` on a matched route, after the mount middleware", async () => {
    const {app, seen} = build();
    const res = await supertest(app).get("/pages/gone");
    expect(res.status).toBe(503);
    expect(seen).toEqual(["mount /pages/gone", "before /pages/gone"]);
  });

  it("runs only the mount middleware for a path no route matches, and its effect carries on", async () => {
    const {app, seen} = build();
    const res = await supertest(app).get("/after");
    expect(res.status).toBe(200);
    expect(res.body.marked).toBe(true);
    expect(seen).toEqual(["mount /after"]);
  });

  it("keeps the async scope a mount middleware opens for the handlers mounted after it", async () => {
    const scope = new AsyncLocalStorage<{tenant: string}>();
    const app = express();
    app.use(
      "/tenants",
      toExpress(table, {
        mountMiddleware: [(_req, _res, next) => scope.run({tenant: "acme"}, () => next())],
      })
    );
    app.get("/tenants/current", async (_req, res) => {
      await Promise.resolve();
      res.json({tenant: scope.getStore()?.tenant ?? null});
    });
    const res = await supertest(app).get("/tenants/current");
    expect(res.body.tenant).toBe("acme");
  });

  it("hands the error a `before` middleware passes to next() on to Express, skipping the handler", async () => {
    const app = express();
    app.use(
      toExpress(table, {
        before: [
          (_req, _res, next) => next(new APIError({status: 429, title: "Too many requests"})),
        ],
        forwardErrors: true,
      })
    );
    app.use(
      (
        error: APIError,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction
      ) => {
        res.status(error.status).json({title: error.title});
      }
    );
    const res = await supertest(app).get("/pages/gone");
    expect(res.status).toBe(429);
    expect(res.body.title).toBe("Too many requests");
  });

  it("lets a `before` middleware answer the request itself", async () => {
    const app = express();
    app.use(
      toExpress(table, {
        before: [
          (_req, res) => {
            res.status(429).json({title: "Too many requests"});
          },
        ],
      })
    );
    const res = await supertest(app).get("/pages/gone");
    expect(res.status).toBe(429);
    expect(res.body.title).toBe("Too many requests");
  });
});

describe("toExpress trustRawUser", () => {
  const whoRoute = openRoute("/who", async (input) => ({isSignedIn: Boolean(input.user)}));
  // A bearer the pipeline would reject if it read credentials itself.
  const staleBearer = "Bearer eyJhbGciOiJIUzI1NiJ9.eyJpZCI6IngifQ.c2lnbmF0dXJl";

  it("treats a request without req.user as anonymous and never reads its credentials", async () => {
    const original = process.env.TOKEN_SECRET;
    process.env.TOKEN_SECRET = "adapter-options-test-secret";
    try {
      const app = express().use(toExpress({routes: [whoRoute]}, {trustRawUser: true}));
      const res = await supertest(app).get("/who").set("authorization", staleBearer);
      expect(res.status).toBe(200);
      expect(res.body.isSignedIn).toBe(false);
    } finally {
      if (original === undefined) {
        delete process.env.TOKEN_SECRET;
      } else {
        process.env.TOKEN_SECRET = original;
      }
    }
  });

  it("rejects the same bearer with 401 when the adapter resolves the caller itself", async () => {
    const original = process.env.TOKEN_SECRET;
    process.env.TOKEN_SECRET = "adapter-options-test-secret";
    try {
      const app = express().use(toExpress({routes: [whoRoute]}));
      const res = await supertest(app).get("/who").set("authorization", staleBearer);
      expect(res.status).toBe(401);
    } finally {
      if (original === undefined) {
        delete process.env.TOKEN_SECRET;
      } else {
        process.env.TOKEN_SECRET = original;
      }
    }
  });
});
