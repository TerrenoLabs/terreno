import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import type express from "express";
import mongoose from "mongoose";
import supertest from "supertest";

import {type ModelRouterOptions, modelRouter} from "./api";
import {type UserModel as AuthUserModel, addAuthRoutes, setupAuth} from "./auth";
import {apiUnauthorizedMiddleware} from "./errors";
import {OwnerQueryFilter, Permissions} from "./permissions";
import {isDeletedPlugin} from "./plugins";
import {authAsUser, type Food, FoodModel, getBaseServer, setupDb, UserModel} from "./tests";

// A sort field whose getter changes the stored type: the range must use the stored number.
const scoreSchema = new mongoose.Schema({
  score: {
    description: "A score shown with a unit",
    get: (value: number | null | undefined): unknown =>
      value === null || value === undefined ? value : `${value} pts`,
    type: Number,
  },
});
const CursorScoreModel = mongoose.model("CursorScore", scoreSchema);

// A soft-delete model: isDeletedPlugin hides deleted rows unless the filter names `deleted`.
const softSchema = new mongoose.Schema<{deleted?: boolean; title?: string}>({
  title: {description: "The title", type: String},
});
softSchema.plugin(isDeletedPlugin);
const CursorSoftModel = mongoose.model("CursorSoft", softSchema);

type Doc = {_id: string; name?: string; calories?: number};

// A list response body as supertest parses it.
type PageBody = supertest.Response["body"];

const toCursor = (value: unknown): string =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

describe("cursor pagination", () => {
  let app: express.Application;
  let ownerIds: {admin: unknown; notAdmin: unknown};
  let spies: Array<{mockRestore: () => void}> = [];

  const mount = (options: Partial<ModelRouterOptions<Food>> = {}, path = "/food"): void => {
    app.use(
      path,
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
        sortFields: ["calories", "created"],
        ...options,
      } as ModelRouterOptions<Food>)
    );
  };

  const seed = async (
    rows: Array<Record<string, unknown>>,
    ownerId: unknown = ownerIds.admin
  ): Promise<string[]> => {
    const ids: string[] = [];
    for (const row of rows) {
      const doc = await FoodModel.create({hidden: false, ownerId, ...row} as Partial<Food>);
      ids.push(String(doc._id));
    }
    return ids;
  };

  // Follows nextCursor until it is null; returns every page body.
  const walk = async (
    client: supertest.Agent | ReturnType<typeof supertest>,
    query: string,
    path = "/food",
    startAfter: string | null = null
  ): Promise<PageBody[]> => {
    const pages: PageBody[] = [];
    let after: string | null = startAfter;
    for (let i = 0; i < 20; i++) {
      const url: string = `${path}?${query}${after ? `&after=${after}` : ""}`;
      const res = await client.get(url).expect(200);
      pages.push(res.body);
      if (!res.body.nextCursor) {
        return pages;
      }
      after = res.body.nextCursor;
    }
    throw new Error("cursor walk did not terminate");
  };

  const idsOf = (pages: PageBody[]): string[] =>
    pages.flatMap((page) => (page.data as Doc[]).map((doc) => doc._id));

  beforeEach(async () => {
    const [admin, notAdmin] = await setupDb();
    ownerIds = {admin: admin._id, notAdmin: notAdmin._id};
    app = getBaseServer();
    setupAuth(app, UserModel as unknown as AuthUserModel);
    addAuthRoutes(app, UserModel as unknown as AuthUserModel);
    spies = [];
  });

  afterEach(() => {
    for (const spy of spies) {
      spy.mockRestore();
    }
  });

  const mountAndSeedCalories = async (
    options: Partial<ModelRouterOptions<Food>> = {}
  ): Promise<string[]> => {
    mount(options);
    app.use(apiUnauthorizedMiddleware);
    return seed([
      {calories: 100, name: "a"},
      {calories: 100, name: "b"},
      {calories: 100, name: "c"},
      {calories: 200, name: "d"},
      {calories: 300, name: "e"},
    ]);
  };

  it("walks 5 docs in pages of 2 ascending with ties, each id once", async () => {
    const ids = await mountAndSeedCalories();
    const pages = await walk(supertest(app), "pagination=cursor&limit=2&sort=calories");
    expect(pages).toHaveLength(3);
    expect(pages[0].data).toHaveLength(2);
    expect(pages[0].more).toBe(true);
    expect(typeof pages[0].nextCursor).toBe("string");
    expect(pages[0].nextCursor.length).toBeGreaterThan(0);
    expect("total" in pages[0]).toBe(false);
    expect(pages[0].limit).toBe(2);
    expect(pages[2].data).toHaveLength(1);
    expect(pages[2].more).toBe(false);
    expect(pages[2].nextCursor).toBeNull();
    expect(idsOf(pages)).toEqual(ids);
  });

  it("descending sort orders ties by descending _id, each id once", async () => {
    const ids = await mountAndSeedCalories();
    const pages = await walk(supertest(app), "pagination=cursor&limit=2&sort=-calories");
    expect(idsOf(pages)).toEqual([ids[4], ids[3], ids[2], ids[1], ids[0]]);
    expect(pages[pages.length - 1].more).toBe(false);
    expect(pages[pages.length - 1].nextCursor).toBeNull();
  });

  it("pages in ascending _id with no sort anywhere", async () => {
    mount({sortFields: undefined});
    app.use(apiUnauthorizedMiddleware);
    const ids = await seed([{name: "a"}, {name: "b"}, {name: "c"}, {name: "d"}, {name: "e"}]);
    const pages = await walk(supertest(app), "pagination=cursor&limit=2");
    expect(idsOf(pages)).toEqual(ids);
  });

  it("uses the router sort when the request has none", async () => {
    mount({sort: "-calories"});
    app.use(apiUnauthorizedMiddleware);
    const ids = await seed([{calories: 1}, {calories: 3}, {calories: 2}]);
    const pages = await walk(supertest(app), "pagination=cursor&limit=2");
    expect(idsOf(pages)).toEqual([ids[1], ids[2], ids[0]]);
  });

  it("ascending: docs missing the sort field come first, each id once", async () => {
    mount();
    app.use(apiUnauthorizedMiddleware);
    const ids = await seed([
      {calories: 100},
      {name: "no-calories-1"},
      {calories: 200},
      {name: "no-calories-2"},
      {calories: 300},
    ]);
    const pages = await walk(supertest(app), "pagination=cursor&limit=2&sort=calories");
    const seen = idsOf(pages);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(seen.slice(0, 2)).toEqual([ids[1], ids[3]]);
    expect(seen.slice(2)).toEqual([ids[0], ids[2], ids[4]]);
  });

  it("descending: docs missing the sort field come last, each id once", async () => {
    mount();
    app.use(apiUnauthorizedMiddleware);
    const ids = await seed([
      {calories: 100},
      {name: "no-calories-1"},
      {calories: 200},
      {name: "no-calories-2"},
      {calories: 300},
    ]);
    const pages = await walk(supertest(app), "pagination=cursor&limit=2&sort=-calories");
    const seen = idsOf(pages);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(seen.slice(0, 3)).toEqual([ids[4], ids[2], ids[0]]);
    expect(seen.slice(3)).toEqual([ids[3], ids[1]]);
  });

  it("pages a Date sort field with ties, each id once", async () => {
    mount();
    app.use(apiUnauthorizedMiddleware);
    const t1 = new Date("2026-01-01T00:00:00.000Z");
    const t2 = new Date("2026-02-01T00:00:00.000Z");
    const ids = await seed([
      {created: t2},
      {created: t1},
      {created: t2},
      {created: t1},
      {created: t2},
    ]);
    const asc = await walk(supertest(app), "pagination=cursor&limit=2&sort=created");
    expect(idsOf(asc)).toEqual([ids[1], ids[3], ids[0], ids[2], ids[4]]);
    const desc = await walk(supertest(app), "pagination=cursor&limit=2&sort=-created");
    expect(idsOf(desc)).toEqual([ids[4], ids[2], ids[0], ids[3], ids[1]]);
  });

  it("a doc inserted before the cursor between pages never appears and nothing repeats", async () => {
    const ids = await mountAndSeedCalories();
    const client = supertest(app);
    const first = await client.get("/food?pagination=cursor&limit=2&sort=calories").expect(200);
    const [inserted] = await seed([{calories: 50, name: "early"}]);
    const rest = await walk(
      client,
      "pagination=cursor&limit=2&sort=calories",
      "/food",
      first.body.nextCursor
    );
    const seen = [...idsOf([first.body]), ...idsOf(rest)];
    expect(seen).toEqual(ids);
    expect(seen).not.toContain(inserted);
  });

  it("totalMode=exact adds total: 5 in cursor mode", async () => {
    await mountAndSeedCalories();
    const res = await supertest(app)
      .get("/food?pagination=cursor&totalMode=exact&limit=2")
      .expect(200);
    expect(res.body.total).toBe(5);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.more).toBe(true);
  });

  it("cursor mode without totalMode does not count documents", async () => {
    await mountAndSeedCalories();
    const countSpy = spyOn(FoodModel, "countDocuments");
    spies.push(countSpy);
    const res = await supertest(app).get("/food?pagination=cursor&limit=2").expect(200);
    expect("total" in res.body).toBe(false);
    expect(countSpy).toHaveBeenCalledTimes(0);
  });

  it("a non-empty after alone turns cursor mode on", async () => {
    const ids = await mountAndSeedCalories();
    const first = await supertest(app)
      .get("/food?pagination=cursor&limit=2&sort=calories")
      .expect(200);
    const res = await supertest(app)
      .get(`/food?limit=2&sort=calories&after=${first.body.nextCursor}`)
      .expect(200);
    expect(res.body.data.map((d: Doc) => d._id)).toEqual([ids[2], ids[3]]);
    expect("nextCursor" in res.body).toBe(true);
    expect("total" in res.body).toBe(false);
  });

  it("page with cursor mode is 400 cursor-with-page", async () => {
    await mountAndSeedCalories();
    const res = await supertest(app).get("/food?pagination=cursor&page=2").expect(400);
    expect(res.body.code).toBe("cursor-with-page");
  });

  it("page with after is 400 cursor-with-page", async () => {
    await mountAndSeedCalories();
    const res = await supertest(app)
      .get(`/food?page=2&after=${toCursor({id: "x", v: 1})}`)
      .expect(400);
    expect(res.body.code).toBe("cursor-with-page");
  });

  it("a space-separated multi-field sort is 400 cursor-sort-unsupported", async () => {
    await mountAndSeedCalories({queryFields: ["name"], sortFields: ["calories"]});
    const res = await supertest(app)
      .get("/food?pagination=cursor&sort=name%20-calories")
      .expect(400);
    expect(res.body.code).toBe("cursor-sort-unsupported");
  });

  it("a two-key object router sort is 400 cursor-sort-unsupported", async () => {
    mount({sort: {calories: 1, name: 1} as unknown as ModelRouterOptions<Food>["sort"]});
    app.use(apiUnauthorizedMiddleware);
    const res = await supertest(app).get("/food?pagination=cursor").expect(400);
    expect(res.body.code).toBe("cursor-sort-unsupported");
  });

  it("a sort value that is an object is 400 cursor-sort-unsupported", async () => {
    mount({sortFields: ["source"]});
    app.use(apiUnauthorizedMiddleware);
    await seed([
      {name: "a", source: {href: "h1", name: "n1"}},
      {name: "b", source: {href: "h2", name: "n2"}},
      {name: "c", source: {href: "h3", name: "n3"}},
    ]);
    const first = await supertest(app).get("/food?pagination=cursor&limit=1&sort=source");
    // The first page has no anchor yet; a second request carrying a cursor must reject.
    if (first.status === 400) {
      expect(first.body.code).toBe("cursor-sort-unsupported");
      return;
    }
    const res = await supertest(app)
      .get(`/food?pagination=cursor&limit=1&sort=source&after=${first.body.nextCursor}`)
      .expect(400);
    expect(res.body.code).toBe("cursor-sort-unsupported");
  });

  it("a sort value that is an array is 400 cursor-sort-unsupported", async () => {
    mount({sortFields: ["tags"]});
    app.use(apiUnauthorizedMiddleware);
    const ids = await seed([{tags: ["a", "b"]}, {tags: ["c"]}]);
    const res = await supertest(app)
      .get(`/food?pagination=cursor&sort=tags&after=${toCursor({id: ids[0], v: 1})}`)
      .expect(400);
    expect(res.body.code).toBe("cursor-sort-unsupported");
  });

  it("a disallowed sort field keeps the existing allowlist error", async () => {
    await mountAndSeedCalories();
    const res = await supertest(app).get("/food?pagination=cursor&sort=hidden").expect(400);
    expect(res.body.code).toBe("sort-field-not-allowed");
    expect(res.body.meta.sortField).toBe("hidden");
  });

  it("the allowlist error comes before cursor validation", async () => {
    await mountAndSeedCalories();
    const res = await supertest(app).get("/food?pagination=cursor&page=2&sort=hidden").expect(400);
    expect(res.body.code).toBe("sort-field-not-allowed");
  });

  describe("invalid cursors", () => {
    let validId: string;

    beforeEach(async () => {
      validId = (await mountAndSeedCalories())[0];
    });

    const expectInvalid = async (after: string): Promise<void> => {
      const res = await supertest(app)
        .get(`/food?pagination=cursor&sort=calories&after=${after}`)
        .expect(400);
      expect(res.body.code).toBe("invalid-cursor");
    };

    it("rejects text that is not base64url JSON", async () => {
      await expectInvalid("not-base64");
    });

    it("rejects an id that is an operator object", async () => {
      await expectInvalid(toCursor({id: {$ne: null}, v: 1}));
    });

    it("rejects an extra key", async () => {
      await expectInvalid(toCursor({id: validId, s: 5, v: 1}));
    });

    it("rejects an unknown version", async () => {
      await expectInvalid(toCursor({id: validId, v: 2}));
    });

    it("rejects a well-formed cursor whose id is not a valid ObjectId", async () => {
      await expectInvalid(toCursor({id: "not-an-object-id", v: 1}));
    });

    it("rejects after sent more than once", async () => {
      const cursor = toCursor({id: validId, v: 1});
      const res = await supertest(app)
        .get(`/food?pagination=cursor&sort=calories&after=${cursor}&after=${cursor}`)
        .expect(400);
      expect(res.body.code).toBe("invalid-cursor");
    });

    it("rejects a cursor whose anchor does not exist", async () => {
      await expectInvalid(toCursor({id: "507f1f77bcf86cd799439011", v: 1}));
    });

    it("rejects a cursor whose anchor was deleted after page 1", async () => {
      const first = await supertest(app)
        .get("/food?pagination=cursor&limit=2&sort=calories")
        .expect(200);
      const anchorId = (first.body.data as Doc[])[1]._id;
      await FoodModel.deleteOne({_id: anchorId});
      await expectInvalid(first.body.nextCursor);
    });
  });

  it("every returned nextCursor decodes to exactly the keys v and id", async () => {
    const ids = await mountAndSeedCalories();
    const pages = await walk(supertest(app), "pagination=cursor&limit=2&sort=calories");
    const cursors = pages.map((p) => p.nextCursor).filter((c): c is string => c !== null);
    expect(cursors).toHaveLength(2);
    for (const [index, cursor] of cursors.entries()) {
      const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      expect(Object.keys(decoded).sort()).toEqual(["id", "v"]);
      expect(decoded.v).toBe(1);
      // The cursor names the last row of its page and never carries a sort value.
      expect(decoded.id).toBe(ids[index * 2 + 1]);
    }
  });

  it("nextCursor is non-null exactly when more is true", async () => {
    await mountAndSeedCalories();
    const pages = await walk(supertest(app), "pagination=cursor&limit=2&sort=calories");
    for (const page of pages) {
      expect(page.nextCursor !== null).toBe(page.more);
    }
  });

  it("an exactly full last page reports more false and nextCursor null", async () => {
    await mountAndSeedCalories();
    const res = await supertest(app)
      .get("/food?pagination=cursor&limit=5&sort=calories")
      .expect(200);
    expect(res.body.data).toHaveLength(5);
    expect(res.body.more).toBe(false);
    expect(res.body.nextCursor).toBeNull();
  });

  it("an empty collection returns no rows and a null cursor", async () => {
    mount();
    app.use(apiUnauthorizedMiddleware);
    const res = await supertest(app).get("/food?pagination=cursor&limit=2").expect(200);
    expect(res.body.data).toEqual([]);
    expect(res.body.more).toBe(false);
    expect(res.body.nextCursor).toBeNull();
  });

  it("a query filter param still narrows cursor pages", async () => {
    mount();
    app.use(apiUnauthorizedMiddleware);
    const ids = await seed([
      {calories: 1, name: "x"},
      {calories: 2, name: "y"},
      {calories: 3, name: "x"},
    ]);
    const pages = await walk(supertest(app), "pagination=cursor&limit=1&sort=calories&name=x");
    expect(idsOf(pages)).toEqual([ids[0], ids[2]]);
  });

  it("a queryFilter that returns null still answers with the cursor fields", async () => {
    mount({queryFilter: () => null} as Partial<ModelRouterOptions<Food>>);
    app.use(apiUnauthorizedMiddleware);
    await seed([{calories: 1}]);
    const res = await supertest(app).get("/food?pagination=cursor&limit=2").expect(200);
    expect(res.body).toEqual({data: [], limit: 2, more: false, nextCursor: null});
    const bad = await supertest(app).get("/food?pagination=cursor&after=not-base64").expect(400);
    expect(bad.body.code).toBe("invalid-cursor");
  });

  it("a responseHandler that drops rows does not end the walk early", async () => {
    mount({
      responseHandler: (value: unknown) =>
        Array.isArray(value)
          ? value
              .filter((doc: Food) => doc.name !== "hidden")
              .map((doc: {toJSON: () => unknown}) => doc.toJSON())
          : value,
    } as unknown as Partial<ModelRouterOptions<Food>>);
    app.use(apiUnauthorizedMiddleware);
    const ids = await seed([
      {calories: 1, name: "a"},
      {calories: 2, name: "hidden"},
      {calories: 3, name: "b"},
      {calories: 4, name: "c"},
    ]);
    const pages = await walk(supertest(app), "pagination=cursor&limit=2&sort=calories");
    expect(idsOf(pages)).toEqual([ids[0], ids[2], ids[3]]);
  });

  it("a cast error in the caller's own filter is not reported as invalid-cursor", async () => {
    const ids = await mountAndSeedCalories({queryFields: ["name", "calories"]});
    const res = await supertest(app).get(
      `/food?pagination=cursor&calories=abc&after=${toCursor({id: ids[0], v: 1})}`
    );
    expect(res.status).toBe(400);
    expect(res.body.code).not.toBe("invalid-cursor");
    expect(res.body.meta.fields.calories).toBeDefined();
  });

  it("walks a sort field whose getter changes its type, each id once", async () => {
    await CursorScoreModel.deleteMany({});
    app.use(
      "/scores",
      modelRouter(CursorScoreModel, {
        allowAnonymous: true,
        permissions: {create: [], delete: [], list: [Permissions.IsAny], read: [], update: []},
        sortFields: ["score"],
      } as unknown as ModelRouterOptions<unknown>)
    );
    app.use(apiUnauthorizedMiddleware);
    const ids: string[] = [];
    for (const score of [1, 2, 3, 4]) {
      ids.push(String((await CursorScoreModel.create({score}))._id));
    }
    const pages = await walk(supertest(app), "pagination=cursor&limit=1&sort=score", "/scores");
    expect(idsOf(pages)).toEqual(ids);
  });

  it("walks every page of a list that asks for deleted rows", async () => {
    await CursorSoftModel.collection.deleteMany({});
    app.use(
      "/soft",
      modelRouter(CursorSoftModel, {
        allowAnonymous: true,
        permissions: {create: [], delete: [], list: [Permissions.IsAny], read: [], update: []},
        queryFields: ["deleted"],
      } as unknown as ModelRouterOptions<unknown>)
    );
    app.use(apiUnauthorizedMiddleware);
    const deletedIds: string[] = [];
    for (const title of ["a", "b", "c"]) {
      deletedIds.push(String((await CursorSoftModel.create({deleted: true, title}))._id));
    }
    await CursorSoftModel.create({title: "live"});
    const pages = await walk(supertest(app), "pagination=cursor&limit=1&deleted=true", "/soft");
    expect(idsOf(pages)).toEqual(deletedIds);
  });

  describe("OwnerQueryFilter router", () => {
    beforeEach(async () => {
      mount({
        allowAnonymous: false,
        permissions: {
          create: [Permissions.IsAuthenticated],
          delete: [Permissions.IsAuthenticated],
          list: [Permissions.IsAuthenticated],
          read: [Permissions.IsAuthenticated],
          update: [Permissions.IsAuthenticated],
        },
        queryFilter: OwnerQueryFilter,
      } as Partial<ModelRouterOptions<Food>>);
      app.use(apiUnauthorizedMiddleware);
    });

    it("user B cannot resume from user A's cursor and never sees A's docs", async () => {
      const aIds = await seed([{calories: 1}, {calories: 2}, {calories: 3}], ownerIds.admin);
      const bIds = await seed([{calories: 1}, {calories: 2}], ownerIds.notAdmin);
      const agentA = await authAsUser(app, "admin");
      const agentB = await authAsUser(app, "notAdmin");

      const aFirst = await agentA.get("/food?pagination=cursor&limit=2&sort=calories").expect(200);
      expect(aFirst.body.data.map((d: Doc) => d._id)).toEqual([aIds[0], aIds[1]]);

      const res = await agentB
        .get(`/food?pagination=cursor&limit=2&sort=calories&after=${aFirst.body.nextCursor}`)
        .expect(400);
      expect(res.body.code).toBe("invalid-cursor");
      expect(JSON.stringify(res.body)).not.toContain(aIds[2]);

      const bPages = await walk(agentB, "pagination=cursor&limit=1&sort=calories");
      expect(idsOf(bPages)).toEqual(bIds);
    });
  });

  describe("without cursor params", () => {
    it("returns the plain list body with no nextCursor key", async () => {
      await mountAndSeedCalories();
      const res = await supertest(app).get("/food?limit=2&sort=calories").expect(200);
      expect(Object.keys(res.body).sort()).toEqual(["data", "limit", "more", "total"]);
      expect(res.body.total).toBe(5);
      expect(res.body.more).toBe(true);
      expect(res.body.limit).toBe(2);
    });

    it("keeps page in the body for offset pagination", async () => {
      await mountAndSeedCalories();
      const res = await supertest(app).get("/food?limit=2&page=2&sort=calories").expect(200);
      expect(Object.keys(res.body).sort()).toEqual(["data", "limit", "more", "page", "total"]);
      expect(res.body.page).toBe("2");
    });

    it("an empty after is not cursor mode and is not treated as a filter", async () => {
      await mountAndSeedCalories();
      const res = await supertest(app).get("/food?limit=2&sort=calories&after=").expect(200);
      expect("nextCursor" in res.body).toBe(false);
      expect(res.body.total).toBe(5);
      expect(res.body.data).toHaveLength(2);
    });

    it("pagination=cursor and after are reserved, never filters, when queryFields is unset", async () => {
      await mountAndSeedCalories({queryFields: undefined});
      const res = await supertest(app).get("/food?pagination=cursor&limit=10").expect(200);
      expect(res.body.data).toHaveLength(5);
    });
  });
});
