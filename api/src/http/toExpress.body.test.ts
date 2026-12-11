import {describe, expect, it} from "bun:test";
import http from "node:http";
import type {AddressInfo} from "node:net";
import express from "express";
import supertest from "supertest";
import {openApiFetchRoutes} from "./appRoutes";
import type {RouteDef, RouteInput, RouteTable} from "./defineRoutes";
import {toExpress} from "./toExpress";

const route = (
  method: RouteDef["method"],
  path: string,
  handle: (input: RouteInput) => Promise<unknown>
): RouteDef => ({
  allowAnonymous: true,
  handle,
  method,
  path,
  status: 200,
  unwrapResponse: true,
});

const readText = async (input: RouteInput): Promise<unknown> => ({
  text: await (input.request as Request).text(),
});

const appWith = (table: RouteTable, before: express.RequestHandler[] = []): express.Application => {
  const app = express();
  for (const middleware of before) {
    app.use(middleware);
  }
  app.use(toExpress(table, {trustRawUser: true}));
  app.use((_req, res) => {
    res.status(404).json({fellThrough: true});
  });
  return app;
};

/** Sends a body shorter than its Content-Length, so the request stream is still open. */
const postPartialBody = async (
  app: express.Application,
  path: string
): Promise<{body: unknown; status: number}> => {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const {port} = server.address() as AddressInfo;
  try {
    return await new Promise((resolve, reject) => {
      const req = http.request(
        {
          headers: {"content-length": "100", "content-type": "text/plain"},
          host: "127.0.0.1",
          method: "POST",
          path,
          port,
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            text += chunk;
          });
          res.on("end", () => {
            resolve({body: JSON.parse(text), status: res.statusCode ?? 0});
            req.destroy();
          });
        }
      );
      req.on("error", reject);
      req.write("partial");
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};

describe("toExpress request body", () => {
  it("reads req.rawBody when a body parser already stashed the bytes", async () => {
    const app = appWith({routes: [route("POST", "/echo", readText)]}, [
      (req, _res, next): void => {
        req.rawBody = Buffer.from("stashed bytes");
        next();
      },
    ]);
    const res = await supertest(app).post("/echo").set("content-type", "text/plain").send("wire");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({text: "stashed bytes"});
  });

  it("reads an empty body when the request stream already ended", async () => {
    const app = appWith({routes: [route("POST", "/echo", readText)]}, [
      (req, _res, next): void => {
        req.on("data", () => undefined);
        req.on("end", () => next());
      },
    ]);
    const res = await supertest(app).post("/echo").set("content-type", "text/plain").send("gone");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({text: ""});
  });

  it("streams the unread body to the handler", async () => {
    const app = appWith({routes: [route("PUT", "/echo", readText)]});
    const res = await supertest(app).put("/echo").set("content-type", "text/plain").send("live");
    expect(res.body).toEqual({text: "live"});
  });

  it("hands the handler the path params as strings", async () => {
    const app = appWith({
      routes: [route("GET", "/items/:itemId", async (input) => ({params: input.params}))],
    });
    const res = await supertest(app).get("/items/abc");
    expect(res.body).toEqual({params: {itemId: "abc"}});
  });

  it("lets a handler stop reading the body partway", async () => {
    const app = appWith({
      routes: [
        route("POST", "/first-chunk", async (input) => {
          const reader = (
            (input.request as Request).body as ReadableStream<Uint8Array>
          ).getReader();
          const first = await reader.read();
          await reader.cancel();
          return {gotChunk: first.value !== undefined, isDone: first.done};
        }),
      ],
    });
    const res = await postPartialBody(app, "/first-chunk");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({gotChunk: true, isDone: false});
  });

  it("rejects the body read when the request stream errors", async () => {
    const app = appWith({
      routes: [
        route("POST", "/broken", async (input) => {
          const reading = (input.request as Request).text();
          setImmediate(() => {
            input.raw?.req.emit("error", new Error("socket reset"));
          });
          try {
            await reading;
            return {failed: false};
          } catch (error) {
            return {failed: true, message: (error as Error).message};
          }
        }),
      ],
    });
    const res = await postPartialBody(app, "/broken");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({failed: true, message: "socket reset"});
  });
});

describe("toExpress responses", () => {
  it("leaves the response alone when the handler answered through ctx.raw.res", async () => {
    const app = appWith({
      routes: [
        route("GET", "/manual", async (input) => {
          input.raw?.res.status(202).send("handled by hand");
          return {ignored: true};
        }),
      ],
    });
    const res = await supertest(app).get("/manual");
    expect(res.status).toBe(202);
    expect(res.text).toBe("handled by hand");
  });

  it("skips raw routes so the path falls through to the next Express handler", async () => {
    const app = appWith(openApiFetchRoutes(() => ({openapi: "3.0.0"})));
    const res = await supertest(app).get("/openapi.json");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({fellThrough: true});
  });
});
