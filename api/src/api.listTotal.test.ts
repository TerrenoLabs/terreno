import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import type express from "express";
import supertest from "supertest";

import {type ModelRouterOptions, modelRouter} from "./api";
import {type UserModel as AuthUserModel, addAuthRoutes, setupAuth} from "./auth";
import {apiUnauthorizedMiddleware} from "./errors";
import {Permissions} from "./permissions";
import {authAsUser, type Food, FoodModel, getBaseServer, setupDb, UserModel} from "./tests";

type CountSpy = ReturnType<typeof spyOn>;

describe("list total modes", () => {
  let app: express.Application;
  let countSpy: CountSpy;

  const mount = (options: Partial<ModelRouterOptions<Food>> = {}): void => {
    app.use(
      "/food",
      modelRouter(FoodModel, {
        allowAnonymous: true,
        permissions: {
          create: [Permissions.IsAny],
          delete: [Permissions.IsAny],
          list: [Permissions.IsAny],
          read: [Permissions.IsAny],
          update: [Permissions.IsAny],
        },
        queryFields: ["name"],
        sort: "name",
        ...options,
      } as ModelRouterOptions<Food>)
    );
    app.use(apiUnauthorizedMiddleware);
  };

  beforeEach(async () => {
    const [admin] = await setupDb();
    for (const name of ["Apple", "Banana", "Carrot", "Donut", "Egg"]) {
      await FoodModel.create({calories: 1, hidden: false, name, ownerId: admin._id});
    }
    app = getBaseServer();
    setupAuth(app, UserModel as unknown as AuthUserModel);
    addAuthRoutes(app, UserModel as unknown as AuthUserModel);
    // Spy after the fixtures exist so only the list request is counted.
    countSpy = spyOn(FoodModel, "countDocuments");
  });

  afterEach(() => {
    countSpy.mockRestore();
  });

  it("limit larger than the collection returns the doc count without counting", async () => {
    mount();
    const res = await supertest(app).get("/food?limit=10").expect(200);
    expect(res.body.data).toHaveLength(5);
    expect(res.body.total).toBe(5);
    expect(res.body.more).toBe(false);
    expect(countSpy).toHaveBeenCalledTimes(0);
  });

  it("a partial page runs one exact count", async () => {
    mount();
    const res = await supertest(app).get("/food?limit=2").expect(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.total).toBe(5);
    expect(res.body.more).toBe(true);
    expect(res.body.totalCapped).toBeUndefined();
    expect(countSpy).toHaveBeenCalledTimes(1);
  });

  it("the last page counts once and keeps data, total and page", async () => {
    mount();
    const res = await supertest(app).get("/food?limit=2&page=3").expect(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.total).toBe(5);
    expect(res.body.more).toBe(false);
    expect(res.body.page).toBe("3");
    expect(res.body.limit).toBe(2);
    expect(countSpy).toHaveBeenCalledTimes(1);
  });

  it("a narrowing queryFilter keeps the free path exact (find and total share the query)", async () => {
    mount({queryFilter: () => ({name: {$in: ["Apple", "Banana"]}})});
    const res = await supertest(app).get("/food?limit=10").expect(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.total).toBe(2);
    expect(countSpy).toHaveBeenCalledTimes(0);
  });

  it("defaultQueryParams narrow the counted total on a later page", async () => {
    mount({defaultQueryParams: {name: {$in: ["Apple", "Banana", "Carrot"]}}});
    const res = await supertest(app).get("/food?limit=2&page=2").expect(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.total).toBe(3);
    expect(countSpy).toHaveBeenCalledTimes(1);
  });

  it("page=1 with a complete page is free", async () => {
    mount();
    const res = await supertest(app).get("/food?limit=10&page=1").expect(200);
    expect(res.body.total).toBe(5);
    expect(countSpy).toHaveBeenCalledTimes(0);
  });

  it("request totalMode=none omits total and does not count", async () => {
    mount();
    const res = await supertest(app).get("/food?limit=2&totalMode=none").expect(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.more).toBe(true);
    expect("total" in res.body).toBe(false);
    expect(countSpy).toHaveBeenCalledTimes(0);
  });

  it("capped router reports total at the cap with totalCapped", async () => {
    mount({total: "capped", totalCap: 3});
    const res = await supertest(app).get("/food?limit=2").expect(200);
    expect(res.body.total).toBe(3);
    expect(res.body.totalCapped).toBe(true);
    expect(countSpy).toHaveBeenCalledTimes(1);
    expect(countSpy.mock.calls[0][1]).toEqual({limit: 4});
  });

  it("capped router under the cap reports the exact total and no totalCapped", async () => {
    mount({total: "capped", totalCap: 10});
    const res = await supertest(app).get("/food?limit=2").expect(200);
    expect(res.body.total).toBe(5);
    expect("totalCapped" in res.body).toBe(false);
  });

  it("a count exactly equal to the cap is not flagged as capped", async () => {
    mount({total: "capped", totalCap: 5});
    const res = await supertest(app).get("/food?limit=2").expect(200);
    expect(res.body.total).toBe(5);
    expect("totalCapped" in res.body).toBe(false);
  });

  it("capped router keeps the free path for a complete page", async () => {
    mount({total: "capped", totalCap: 3});
    const res = await supertest(app).get("/food?limit=10").expect(200);
    expect(res.body.total).toBe(5);
    expect("totalCapped" in res.body).toBe(false);
    expect(countSpy).toHaveBeenCalledTimes(0);
  });

  it("a capped router stays capped on totalMode=exact", async () => {
    mount({total: "capped", totalCap: 3});
    const res = await supertest(app).get("/food?limit=2&totalMode=exact").expect(200);
    expect(res.body.total).toBe(3);
    expect(res.body.totalCapped).toBe(true);
  });

  it("exact router lowered by totalMode=capped uses the default cap option", async () => {
    mount({totalCap: 3});
    const res = await supertest(app).get("/food?limit=2&totalMode=capped").expect(200);
    expect(res.body.total).toBe(3);
    expect(res.body.totalCapped).toBe(true);
  });

  it("none router ignores a request for totalMode=exact", async () => {
    mount({total: "none"});
    const res = await supertest(app).get("/food?limit=2&totalMode=exact").expect(200);
    expect("total" in res.body).toBe(false);
    expect(countSpy).toHaveBeenCalledTimes(0);
  });

  it("none router also omits total on a complete page", async () => {
    mount({total: "none"});
    const res = await supertest(app).get("/food?limit=10").expect(200);
    expect("total" in res.body).toBe(false);
    expect(res.body.data).toHaveLength(5);
  });

  it("an unknown totalMode is a 400 invalid-total-mode", async () => {
    mount();
    const res = await supertest(app).get("/food?totalMode=bogus").expect(400);
    expect(res.body.code).toBe("invalid-total-mode");
  });

  it("totalMode is not rejected as a disallowed query field", async () => {
    mount({queryFields: ["name"]});
    const res = await supertest(app).get("/food?totalMode=none&name=Apple").expect(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].name).toBe("Apple");
    expect("total" in res.body).toBe(false);
  });

  it("totalMode is not applied as a filter when no queryFields are set", async () => {
    mount({queryFields: undefined});
    const res = await supertest(app).get("/food?limit=10&totalMode=exact").expect(200);
    expect(res.body.data).toHaveLength(5);
    expect(res.body.total).toBe(5);
  });

  it("queryFilter returning null returns exactly {data: []}", async () => {
    mount({queryFilter: () => null});
    const res = await supertest(app).get("/food?totalMode=none").expect(200);
    expect(res.body).toEqual({data: []});
    expect(countSpy).toHaveBeenCalledTimes(0);
  });

  it("queryFilter returning null without totalMode is unchanged", async () => {
    mount({queryFilter: () => null});
    const res = await supertest(app).get("/food?limit=2").expect(200);
    expect(res.body).toEqual({data: []});
  });

  it("an unauthenticated list on an IsAuthenticated router is 401", async () => {
    mount({
      allowAnonymous: false,
      permissions: {
        create: [Permissions.IsAuthenticated],
        delete: [Permissions.IsAuthenticated],
        list: [Permissions.IsAuthenticated],
        read: [Permissions.IsAuthenticated],
        update: [Permissions.IsAuthenticated],
      },
    });
    await supertest(app).get("/food?limit=2").expect(401);
    expect(countSpy).toHaveBeenCalledTimes(0);
  });

  it("an authenticated list on the same router succeeds", async () => {
    mount({
      allowAnonymous: false,
      permissions: {
        create: [Permissions.IsAuthenticated],
        delete: [Permissions.IsAuthenticated],
        list: [Permissions.IsAuthenticated],
        read: [Permissions.IsAuthenticated],
        update: [Permissions.IsAuthenticated],
      },
    });
    const agent = await authAsUser(app, "notAdmin");
    const res = await agent.get("/food?limit=10").expect(200);
    expect(res.body.total).toBe(5);
  });
});
