import {beforeEach, describe, expect, it} from "bun:test";
import {readFileSync} from "node:fs";
import path from "node:path";
import express from "express";
import supertest from "supertest";
import {modelRouter} from "../api";
import type {UserModel as UserMongooseModel} from "../auth";
import {generateTokens} from "../auth";
import {APIError} from "../errors";
import {Permissions} from "../permissions";
import {TerrenoApp} from "../terrenoApp";
import {FoodModel, setupDb, UserModel} from "../tests";
import {z} from "../zodOpenApi";
import {defineRoutes} from "./defineRoutes";
import {multipart, stream} from "./reply";
import {toExpress} from "./toExpress";
import {toFetch} from "./toFetch";

interface RawCarrier {
  raw?: {req?: {ip?: string}; res?: unknown};
}

const readRawIp = (ctx: unknown): string | undefined => (ctx as RawCarrier).raw?.req?.ip;

const hasRawRes = (ctx: unknown): boolean => (ctx as RawCarrier).raw?.res !== undefined;

const echoBody = z.object({label: z.string()}).strict();

const routeTable = defineRoutes("/things", {
  "GET /ip": {
    allowAnonymous: true,
    handler: (ctx) => ({hasRes: hasRawRes(ctx), ip: readRawIp(ctx) ?? null}),
    permissions: [Permissions.IsAny],
  },
  "GET /stream": {
    allowAnonymous: true,
    handler: () => {
      const frames = async function* (): AsyncGenerator<{n: number}> {
        yield {n: 1};
        yield {n: 2};
      };
      return stream(frames(), {format: "sse"});
    },
    permissions: [Permissions.IsAny],
  },
  "POST /echo": {
    allowAnonymous: true,
    body: echoBody,
    handler: ({body}) => ({label: body.label}),
    permissions: [Permissions.IsAny],
  },
  "POST /fail": {
    allowAnonymous: true,
    handler: () => {
      throw new APIError({code: "thing-conflict", status: 409, title: "Thing conflict"});
    },
    permissions: [Permissions.IsAny],
  },
});

const buildExpressApp = (): express.Application => {
  const app = express();
  // The parsed body is consumed before toExpress runs; the adapter must reuse it.
  app.use(express.json());
  app.use(toExpress(routeTable));
  return app;
};

describe("toExpress: route tables on a plain Express app", () => {
  it("returns an Express router that can be mounted with app.use", () => {
    const router = toExpress(routeTable);
    expect(typeof router).toBe("function");
    expect(typeof (router as unknown as {use?: unknown}).use).toBe("function");
  });

  it("reuses the body express.json already parsed", async () => {
    const res = await supertest(buildExpressApp()).post("/things/echo").send({label: "hello"});
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain("hello");
  });

  it("reads the body itself when no body parser ran before it", async () => {
    const app = express();
    app.use(toExpress(routeTable));
    const res = await supertest(app).post("/things/echo").send({label: "unparsed"});
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({label: "unparsed"});
  });

  it("answers with the same status and body as toFetch for the same route", async () => {
    const fetchHandler = toFetch(routeTable);
    const fetchRes = await fetchHandler(
      new Request("http://localhost/things/echo", {
        body: JSON.stringify({label: "same"}),
        headers: {"content-type": "application/json"},
        method: "POST",
      })
    );
    const fetchBody = (await fetchRes.json()) as Record<string, unknown>;
    const expressRes = await supertest(buildExpressApp())
      .post("/things/echo")
      .send({label: "same"});
    expect(expressRes.status).toBe(fetchRes.status);
    const {requestId: _fetchId, ...fetchRest} = fetchBody;
    const {requestId: _expressId, ...expressRest} = expressRes.body as Record<string, unknown>;
    expect(expressRest).toEqual(fetchRest);
  });

  it("rejects an invalid body with 400", async () => {
    const res = await supertest(buildExpressApp()).post("/things/echo").send({label: 5});
    expect(res.status).toBe(400);
  });

  it("sets ctx.raw.req so a handler can read req.ip under Express", async () => {
    const res = await supertest(buildExpressApp()).get("/things/ip");
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).toContain('"hasRes":true');
    expect(text).not.toContain('"ip":null');
  });

  it("writes a streamed reply back as server-sent events", async () => {
    const res = await supertest(buildExpressApp()).get("/things/stream");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.text).toBe('data: {"n":1}\n\ndata: {"n":2}\n\n');
  });

  it("writes a thrown APIError as its status, title, code, and a requestId", async () => {
    const res = await supertest(buildExpressApp()).post("/things/fail").send({});
    expect(res.status).toBe(409);
    expect(res.body.title).toBe("Thing conflict");
    expect(res.body.code).toBe("thing-conflict");
    expect(typeof res.body.requestId).toBe("string");
    expect(res.headers["x-request-id"]).toBe(res.body.requestId);
  });

  it("falls through to the next Express handler for an unknown path", async () => {
    const app = buildExpressApp();
    app.use((_req, res) => {
      res.status(404).json({fellThrough: true});
    });
    const res = await supertest(app).get("/elsewhere");
    expect(res.status).toBe(404);
    expect(res.body.fellThrough).toBe(true);
  });
});

const rawActionRouter = modelRouter("/food", FoodModel, {
  allowAnonymous: true,
  collectionActions: {
    deniedUpload: {
      body: multipart({maxBytes: 1024}),
      handler: async () => ({}),
      method: "POST",
      permissions: [Permissions.IsAdmin],
    },
    fails: {
      handler: async () => {
        throw new APIError({code: "food-conflict", status: 409, title: "Food conflict"});
      },
      method: "POST",
      permissions: [Permissions.IsAny],
    },
    rawIp: {
      handler: async (ctx) => ({hasRes: hasRawRes(ctx), ip: readRawIp(ctx) ?? null}),
      method: "GET",
      permissions: [Permissions.IsAny],
    },
    rawText: {
      handler: async ({req}) => ({isBodyUnparsed: req.body === undefined}),
      method: "POST",
      permissions: [Permissions.IsAny],
    },
    whoami: {
      handler: async ({user}) => ({id: String(user?._id)}),
      method: "GET",
      permissions: [Permissions.IsAuthenticated],
    },
  },
  permissions: {
    create: [Permissions.IsAny],
    delete: [Permissions.IsAny],
    list: [Permissions.IsAny],
    read: [Permissions.IsAny],
    update: [Permissions.IsAny],
  },
});

const buildTerrenoApp = (): express.Application =>
  new TerrenoApp({skipListen: true, userModel: UserModel as unknown as UserMongooseModel})
    .register(rawActionRouter)
    .build();

describe("toExpress: TerrenoApp mounts actions through the adapter", () => {
  let token: string;
  let userId: string;

  beforeEach(async () => {
    const [, notAdmin] = await setupDb();
    userId = String(notAdmin._id);
    token = (await generateTokens(notAdmin)).token as string;
  });

  it("gives an action handler ctx.raw.req with a defined ip", async () => {
    const res = await supertest(buildTerrenoApp()).get("/food/rawIp");
    expect(res.status).toBe(200);
    expect(res.body.data.hasRes).toBe(true);
    expect(typeof res.body.data.ip).toBe("string");
  });

  it("still authenticates before the action runs", async () => {
    const server = supertest(buildTerrenoApp());
    // An anonymous caller on an IsAuthenticated action of an allowAnonymous router is 405.
    const anonymous = await server.get("/food/whoami");
    expect(anonymous.status).toBe(405);
    const authed = await server.get("/food/whoami").set("Authorization", `Bearer ${token}`);
    expect(authed.status).toBe(200);
    expect(authed.body.data).toEqual({id: userId});
  });

  it("checks permissions before it reads a multipart upload", async () => {
    // The body is not multipart: parsing it first would answer 400 instead of the denial.
    const res = await supertest(buildTerrenoApp()).post("/food/deniedUpload").send({});
    expect(res.status).toBe(405);
    expect(res.body.code).toBe("action-access-denied");
  });

  it("leaves a body that is not JSON unread for the action handler", async () => {
    const res = await supertest(buildTerrenoApp())
      .post("/food/rawText")
      .set("Content-Type", "text/csv")
      .send("a,b\n1,2\n");
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({isBodyUnparsed: true});
  });

  it("keeps the error status and body for a thrown APIError and adds requestId", async () => {
    const res = await supertest(buildTerrenoApp()).post("/food/fails").send({});
    expect(res.status).toBe(409);
    expect(res.body.title).toBe("Food conflict");
    expect(res.body.code).toBe("food-conflict");
    expect(typeof res.body.requestId).toBe("string");
    expect(res.headers["x-request-id"]).toBe(res.body.requestId);
  });
});

const snapshotRouterOptions = {
  allowAnonymous: true,
  collectionActions: {
    summarize: {
      body: z.object({label: z.string()}).strict(),
      handler: async ({body}: {body: {label: string}}) => ({label: body.label, total: 1}),
      method: "POST" as const,
      permissions: [Permissions.IsAny],
      response: z.object({label: z.string(), total: z.number()}).strict(),
      summary: "Summarize foods collection",
      tag: "CustomFoodTag",
    },
  },
  instanceActions: {
    ping: {
      handler: async ({doc}: {doc: {_id: unknown}}) => ({id: String(doc._id)}),
      method: "GET" as const,
      permissions: [Permissions.IsAny],
      response: z.object({id: z.string()}),
      summary: "Ping a food document",
    },
  },
  permissions: {
    create: [Permissions.IsAny],
    delete: [Permissions.IsAny],
    list: [Permissions.IsAny],
    read: [Permissions.IsAny],
    update: [Permissions.IsAny],
  },
  sort: "-created",
};

describe("toExpress: action OpenAPI output", () => {
  beforeEach(() => {
    process.env.ENABLE_SWAGGER = "true";
  });

  it("emits action operations byte-identical to the pre-adapter snapshot", async () => {
    const [admin] = await setupDb();
    const food = await FoodModel.create({
      calories: 1,
      hidden: false,
      name: "SnapshotFood",
      ownerId: admin._id,
      source: {name: "test"},
    });
    const app = new TerrenoApp({
      skipListen: true,
      userModel: UserModel as unknown as UserMongooseModel,
    })
      .register(modelRouter("/food", FoodModel, snapshotRouterOptions as never))
      .build();
    const server = supertest(app);
    await server.get(`/food/${String(food._id)}/ping`).expect(200);
    await server.post("/food/summarize").send({label: "x"}).expect(200);
    const spec = (await server.get("/openapi.json").expect(200)).body as {
      paths: Record<string, unknown>;
    };
    // Fixture key order, which is not alphabetical: built from a list so the lint key sort
    // cannot reorder it.
    const actual = JSON.stringify(
      Object.fromEntries(
        ["/food/summarize", "/food/{id}/ping"].map((route) => [route, spec.paths[route]])
      ),
      null,
      2
    );
    const expected = readFileSync(
      path.join(__dirname, "fixtures", "actionsOpenApi.snapshot.json"),
      "utf8"
    ).trimEnd();
    expect(actual).toBe(expected);
  });
});
