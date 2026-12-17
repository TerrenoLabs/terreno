import {beforeEach, describe, expect, it} from "bun:test";
import type express from "express";
import supertest from "supertest";

import {type ModelRouterOptions, modelRouter} from "../api";
import {type UserModel as AuthUserModel, addAuthRoutes, setupAuth} from "../auth";
import {apiUnauthorizedMiddleware, isAPIError} from "../errors";
import {createContext} from "../http/context";
import {handleList} from "../mcp/handlers";
import type {MCPRegistryEntry} from "../mcp/types";
import {Permissions} from "../permissions";
import {authAsUser, type Food, FoodModel, getBaseServer, setupDb, UserModel} from "../tests";
import {executeList} from "./listExecutor";

const NAMES = ["Apple", "Banana", "Carrot", "Donut", "Egg"];

const baseOptions = (overrides: Partial<ModelRouterOptions<Food>> = {}) =>
  ({
    allowAnonymous: true,
    permissions: {
      create: [Permissions.IsAny],
      delete: [Permissions.IsAny],
      list: [Permissions.IsAny],
      read: [Permissions.IsAny],
      update: [Permissions.IsAny],
    },
    queryFields: ["name", "calories"],
    sort: "name",
    ...overrides,
  }) as ModelRouterOptions<Food>;

const idOf = (row: unknown): string => {
  const record = row as {_id?: unknown; id?: unknown};
  return String(record.id ?? record._id);
};

describe("executeList", () => {
  beforeEach(async () => {
    const [admin] = await setupDb();
    for (const [index, name] of NAMES.entries()) {
      await FoodModel.create({calories: index + 1, hidden: false, name, ownerId: admin._id});
    }
  });

  it("returns data, more, and total for a plain query", async () => {
    const result = await executeList({
      ctx: createContext({transport: "direct"}),
      model: FoodModel,
      options: baseOptions(),
      query: {limit: "10"},
    });
    expect(result.data).toHaveLength(5);
    expect(result.more).toBe(false);
    expect(result.total).toBe(5);
    expect((result.data as {name: string}[]).map((row) => row.name)).toEqual(NAMES);
  });

  it("sets more when the limit is smaller than the collection", async () => {
    const result = await executeList({
      ctx: createContext({transport: "direct"}),
      model: FoodModel,
      options: baseOptions(),
      query: {limit: "2"},
    });
    expect(result.data).toHaveLength(2);
    expect(result.more).toBe(true);
    expect(result.total).toBe(5);
  });

  it("returns empty data when queryFilter returns null", async () => {
    const result = await executeList({
      ctx: createContext({transport: "direct"}),
      model: FoodModel,
      options: baseOptions({queryFilter: () => null}),
      query: {},
    });
    expect(result.data).toEqual([]);
    expect(result.more).toBe(false);
  });

  it("rejects a query param outside queryFields with a 400", async () => {
    let caught: unknown;
    try {
      await executeList({
        ctx: createContext({transport: "direct"}),
        model: FoodModel,
        options: baseOptions(),
        query: {hidden: "true"},
      });
    } catch (error) {
      caught = error;
    }
    expect(isAPIError(caught)).toBe(true);
    expect((caught as {status: number}).status).toBe(400);
  });

  it("applies the responseHandler to the rows", async () => {
    const result = await executeList({
      ctx: createContext({transport: "direct"}),
      model: FoodModel,
      options: baseOptions({
        responseHandler: async (value) =>
          (value as {name: string}[]).map((row) => ({shout: row.name.toUpperCase()})) as never,
      }),
      query: {limit: "2"},
    });
    expect(result.data).toEqual([{shout: "APPLE"}, {shout: "BANANA"}]);
  });

  it("returns a nextCursor that continues after the first page", async () => {
    const options = baseOptions();
    const first = await executeList({
      ctx: createContext({transport: "direct"}),
      model: FoodModel,
      options,
      query: {limit: "2", pagination: "cursor"},
    });
    expect((first.data as {name: string}[]).map((row) => row.name)).toEqual(["Apple", "Banana"]);
    expect(typeof first.nextCursor).toBe("string");
    const second = await executeList({
      ctx: createContext({transport: "direct"}),
      model: FoodModel,
      options,
      query: {after: first.nextCursor, limit: "2", pagination: "cursor"},
    });
    expect((second.data as {name: string}[]).map((row) => row.name)).toEqual(["Carrot", "Donut"]);
  });

  it("returns the same ids in the same order as the MCP list and REST list", async () => {
    const options = baseOptions();
    const direct = await executeList({
      ctx: createContext({transport: "direct"}),
      model: FoodModel,
      options,
      query: {calories: "3", limit: "10"},
    });
    const directIds = (direct.data as unknown[]).map(idOf);
    expect(directIds).toHaveLength(1);

    const sortedAll = await executeList({
      ctx: createContext({transport: "direct"}),
      model: FoodModel,
      options,
      query: {limit: "10"},
    });
    const allIds = (sortedAll.data as unknown[]).map(idOf);

    const entry = {
      config: {maxLimit: 10, methods: ["list"]},
      model: FoodModel,
      modelName: "Food",
      options,
    } as unknown as MCPRegistryEntry;
    const mcp = JSON.parse((await handleList(entry, {limit: 10})).content[0].text) as {
      data: unknown[];
    };
    expect(mcp.data.map(idOf)).toEqual(allIds);

    const app: express.Application = getBaseServer();
    setupAuth(app, UserModel as unknown as AuthUserModel);
    addAuthRoutes(app, UserModel as unknown as AuthUserModel);
    app.use("/food", modelRouter(FoodModel, options));
    app.use(apiUnauthorizedMiddleware);
    const rest = await supertest(app).get("/food?limit=10").expect(200);
    expect((rest.body.data as unknown[]).map(idOf)).toEqual(allIds);
    expect(rest.body.total).toBe(5);
    expect(rest.body.more).toBe(false);
  });

  it("REST list still answers 400 for a disallowed query param", async () => {
    const app: express.Application = getBaseServer();
    setupAuth(app, UserModel as unknown as AuthUserModel);
    addAuthRoutes(app, UserModel as unknown as AuthUserModel);
    app.use("/food", modelRouter(FoodModel, baseOptions()));
    app.use(apiUnauthorizedMiddleware);
    const agent = await authAsUser(app, "admin");
    await agent.get("/food?hidden=true").expect(400);
  });
});
