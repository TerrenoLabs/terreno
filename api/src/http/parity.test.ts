import {beforeEach, describe, expect, it} from "bun:test";
import mongoose from "mongoose";
import supertest from "supertest";
import {type ModelRouterRegistration, modelRouter} from "../api";
import type {UserModel as AuthUserModel} from "../auth";
import {generateTokens} from "../auth";
import {Permissions} from "../permissions";
import {TerrenoApp} from "../terrenoApp";
import {FoodModel, setupDb, UserModel} from "../tests";
import {toFetch} from "./toFetch";

interface Outcome {
  body: unknown;
  status: number;
}

type Call = (
  method: "DELETE" | "GET" | "PATCH" | "POST" | "PUT",
  path: string,
  body?: unknown,
  headers?: Record<string, string>
) => Promise<Outcome>;

const APPLE_ID = "64b000000000000000000001";
const HEX_ID = /[0-9a-f]{24}/g;
const REQUEST_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ISO_DATE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g;

const allPermissions = {
  create: [Permissions.IsAuthenticated],
  delete: [Permissions.IsAuthenticated],
  list: [Permissions.IsAuthenticated],
  read: [Permissions.IsAuthenticated],
  update: [Permissions.IsAuthenticated],
};

const buildRegistration = (): ModelRouterRegistration =>
  modelRouter("/food", FoodModel, {
    bulk: true,
    permissions: allPermissions,
    queryFields: ["name", "hidden"],
    sort: "name",
  } as never);

// Ids and timestamps differ between the two runs, so compare their shape, not their values.
const normalize = (outcome: Outcome): Outcome => ({
  body: JSON.parse(
    JSON.stringify(outcome.body)
      .replace(ISO_DATE, "<date>")
      .replace(HEX_ID, "<id>")
      .replace(REQUEST_ID, "<request>")
  ),
  status: outcome.status,
});

const seed = async (): Promise<void> => {
  await FoodModel.create({
    _id: new mongoose.Types.ObjectId(APPLE_ID) as never,
    calories: 100,
    categories: [{name: "Fruit", show: true}],
    created: new Date(),
    hidden: false,
    likesIds: [],
    name: "Apple",
    tags: ["red", "sweet"],
  });
  await FoodModel.create({calories: 20, hidden: true, likesIds: [], name: "Spinach"});
};

const idOf = (outcome: Outcome): string => (outcome.body as {data: {_id: string}}).data._id;

const SCENARIOS: Record<string, (call: Call) => Promise<Outcome[]>> = {
  "array push": async (call) => [await call("POST", `/food/${APPLE_ID}/tags`, {tags: "crunchy"})],
  "array remove missing item 404": async (call) => [
    await call("DELETE", `/food/${APPLE_ID}/categories/xyz`),
  ],
  "array update item": async (call) => {
    const apple = await call("GET", `/food/${APPLE_ID}`);
    const itemId = (apple.body as {data: {categories: {_id: string}[]}}).data.categories[0]._id;
    return [
      await call("PATCH", `/food/${APPLE_ID}/categories/${itemId}`, {
        categories: {name: "Produce", show: false},
      }),
    ];
  },
  "bulk mixed": async (call) => [
    await call("POST", "/food/bulk", {
      atomic: false,
      operations: [
        {body: {calories: 5, likesIds: [], name: "Bulk"}, method: "create"},
        {body: {name: "Apple 2"}, id: APPLE_ID, method: "update"},
        {id: "64b0000000000000000000ff", method: "delete"},
      ],
    }),
  ],
  "create 201": async (call) => [
    await call("POST", "/food", {calories: 7, likesIds: [], name: "Pear"}),
  ],
  "create rejects unknown field 400": async (call) => [
    await call("POST", "/food", {name: "Bad", notAField: true}),
  ],
  "delete 204": async (call) => [await call("DELETE", `/food/${APPLE_ID}`)],
  "list with filter": async (call) => [await call("GET", "/food?hidden=false&limit=10")],
  "patch 200": async (call) => [await call("PATCH", `/food/${APPLE_ID}`, {name: "Apple Pie"})],
  "patch 409 conflict": async (call) => [
    await call(
      "PATCH",
      `/food/${APPLE_ID}`,
      {name: "Late"},
      {
        "X-Unmodified-Since-ISO": "2000-01-01T00:00:00.000Z",
      }
    ),
  ],
  "put is rejected": async (call) => [await call("PUT", `/food/${APPLE_ID}`, {name: "Kale"})],
  "read 404": async (call) => [await call("GET", "/food/64b0000000000000000000aa")],
};

describe("modelRouter CRUD parity: toFetch and toExpress", () => {
  let token: string;

  // setupDb recreates the users, so every reset needs a fresh token.
  const resetDb = async (): Promise<void> => {
    const [, notAdmin] = await setupDb();
    token = (await generateTokens(notAdmin)).token as string;
  };

  beforeEach(resetDb);

  const fetchCall = (): Call => {
    const handler = toFetch(buildRegistration(), {
      userModel: UserModel as unknown as AuthUserModel,
    } as never);
    return async (method, path, body, headers) => {
      const res = await handler(
        new Request(`http://localhost${path}`, {
          body: body === undefined ? undefined : JSON.stringify(body),
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            ...headers,
          },
          method,
        })
      );
      const text = await res.text();
      return {body: text ? JSON.parse(text) : null, status: res.status};
    };
  };

  const expressCall = (): Call => {
    const app = new TerrenoApp({
      skipListen: true,
      userModel: UserModel as unknown as AuthUserModel,
    })
      .register(buildRegistration())
      .build();
    return async (method, path, body, headers) => {
      let req = supertest(app)
        [method.toLowerCase() as "get"](path)
        .set("authorization", `Bearer ${token}`);
      for (const [key, value] of Object.entries(headers ?? {})) {
        req = req.set(key, value);
      }
      const res = await (body === undefined ? req : req.send(body as object));
      return {body: res.text ? res.body : null, status: res.status};
    };
  };

  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    it(`gives the same status and body on both adapters: ${name}`, async () => {
      await seed();
      const viaFetch = (await scenario(fetchCall())).map(normalize);
      await resetDb();
      await seed();
      const viaExpress = (await scenario(expressCall())).map(normalize);
      expect(viaFetch).toEqual(viaExpress);
    });
  }

  it("serves the representative statuses through toFetch", async () => {
    await seed();
    const call = fetchCall();
    const created = await call("POST", "/food", {calories: 7, likesIds: [], name: "Pear"});
    expect(created.status).toBe(201);
    expect(typeof idOf(created)).toBe("string");
    expect((await call("GET", "/food/64b0000000000000000000aa")).status).toBe(404);
    expect(
      (
        await call(
          "PATCH",
          `/food/${APPLE_ID}`,
          {name: "Late"},
          {
            "X-Unmodified-Since-ISO": "2000-01-01T00:00:00.000Z",
          }
        )
      ).status
    ).toBe(409);
    expect((await call("DELETE", `/food/${APPLE_ID}`)).status).toBe(204);
    const list = await call("GET", "/food?hidden=true");
    expect((list.body as {data: unknown[]}).data).toHaveLength(1);
  });

  it("answers an anonymous request with the same non-404 status on both adapters", async () => {
    const handler = toFetch(buildRegistration(), {
      userModel: UserModel as unknown as AuthUserModel,
    } as never);
    const viaFetch = await handler(new Request("http://localhost/food"));
    const app = new TerrenoApp({
      skipListen: true,
      userModel: UserModel as unknown as AuthUserModel,
    })
      .register(buildRegistration())
      .build();
    const viaExpress = await supertest(app).get("/food");
    expect([viaFetch.status, viaExpress.status]).toEqual([viaExpress.status, viaExpress.status]);
    expect(viaExpress.status).not.toBe(404);
  });

  it("keeps endpoints(router) working under toExpress", async () => {
    const registration = modelRouter("/food", FoodModel, {
      endpoints: (router: {get: (path: string, handler: unknown) => void}) => {
        router.get("/legacy", (_req: unknown, res: {json: (body: unknown) => void}) =>
          res.json({data: "legacy"})
        );
      },
      permissions: allPermissions,
    } as never);
    const app = new TerrenoApp({
      skipListen: true,
      userModel: UserModel as unknown as AuthUserModel,
    })
      .register(registration)
      .build();
    const res = await supertest(app).get("/food/legacy").set("authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toBe("legacy");
  });

  it("puts every CRUD, array, and bulk route in the route table", () => {
    const routes = buildRegistration().fetchRoutes.routes.map(
      (route) => `${route.method} ${route.path}`
    );
    for (const expected of [
      "GET /food",
      "POST /food",
      "GET /food/:id",
      "PATCH /food/:id",
      "PUT /food/:id",
      "DELETE /food/:id",
      "POST /food/:id/:field",
      "PATCH /food/:id/:field/:itemId",
      "DELETE /food/:id/:field/:itemId",
      "POST /food/bulk",
    ]) {
      expect(routes).toContain(expected);
    }
  });
});
