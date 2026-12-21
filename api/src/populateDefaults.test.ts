import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";

import {type ModelRouterRegistration, modelRouter} from "./api";
import type {UserModel as UserModelType} from "./auth";
import {logger} from "./logger";
import {Permissions} from "./permissions";
import {findUnsafePopulatePaths} from "./populateDefaults";
import {TerrenoApp} from "./terrenoApp";
import {authAsUser, FoodModel, setupDb, UserModel} from "./tests";

const typedUserModel = UserModel as unknown as UserModelType;
const STRONG = "k9Xv2mQ7pLz4Rt8WbN3cY6hJ1sD5fG0aE2uI7oP9";

describe("findUnsafePopulatePaths", () => {
  it("returns nothing when there are no populatePaths", () => {
    expect(findUnsafePopulatePaths({modelName: "Todo"})).toEqual([]);
    expect(findUnsafePopulatePaths({modelName: "Todo", populatePaths: []})).toEqual([]);
  });

  it("returns <Model>.<path> for an entry with no fields", () => {
    expect(
      findUnsafePopulatePaths({modelName: "Todo", populatePaths: [{path: "ownerId"}]})
    ).toEqual(["Todo.ownerId"]);
  });

  it("returns the key for an empty fields array", () => {
    expect(
      findUnsafePopulatePaths({modelName: "Todo", populatePaths: [{fields: [], path: "ownerId"}]})
    ).toEqual(["Todo.ownerId"]);
  });

  it("returns the key for blocklist-only fields", () => {
    expect(
      findUnsafePopulatePaths({
        modelName: "Todo",
        populatePaths: [{fields: ["-hash"], path: "ownerId"}],
      })
    ).toEqual(["Todo.ownerId"]);
    expect(
      findUnsafePopulatePaths({
        modelName: "Todo",
        populatePaths: [{fields: ["-hash", "-salt"], path: "ownerId"}],
      })
    ).toEqual(["Todo.ownerId"]);
  });

  it("accepts an allowlist of fields", () => {
    expect(
      findUnsafePopulatePaths({
        modelName: "Todo",
        populatePaths: [{fields: ["name"], path: "ownerId"}],
      })
    ).toEqual([]);
  });

  it("returns only the unsafe entries, in order", () => {
    expect(
      findUnsafePopulatePaths({
        modelName: "Todo",
        populatePaths: [
          {path: "ownerId"},
          {fields: ["name"], path: "assigneeId"},
          {fields: ["-hash"], path: "reviewerId"},
        ],
      })
    ).toEqual(["Todo.ownerId", "Todo.reviewerId"]);
  });
});

describe("TerrenoApp populate-without-fields check", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      REFRESH_TOKEN_SECRET: STRONG,
      SESSION_SECRET: STRONG,
      TOKEN_EXPIRES_IN: "1h",
      TOKEN_ISSUER: "test-issuer",
      TOKEN_SECRET: STRONG,
    };
    delete process.env.TERRENO_SECURE_DEFAULTS;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  const foodRouter = (
    populatePaths?: {path: string; fields?: string[]}[]
  ): ModelRouterRegistration =>
    modelRouter("/food", FoodModel, {
      allowAnonymous: true,
      permissions: {
        create: [Permissions.IsAny],
        delete: [Permissions.IsAny],
        list: [Permissions.IsAny],
        read: [Permissions.IsAny],
        update: [Permissions.IsAny],
      },
      populatePaths,
    });

  const buildApp = (
    mode: "warn" | "enforce",
    populatePaths?: {path: string; fields?: string[]}[]
  ): ReturnType<TerrenoApp["build"]> =>
    new TerrenoApp({
      corsOrigin: ["https://app.example.com"],
      secureDefaults: mode,
      skipListen: true,
      userModel: typedUserModel,
    })
      .register(foodRouter(populatePaths))
      .build();

  const populateWarnings = (warn: ReturnType<typeof spyOn>): string[] =>
    warn.mock.calls
      .map((call: unknown[]) => JSON.stringify(call))
      .filter((line: string) => line.includes("populate-without-fields"));

  it("warns once under warn, builds, and still returns the populated owner", async () => {
    const [admin] = await setupDb();
    const warn = spyOn(logger, "warn").mockImplementation(() => logger);
    const app = buildApp("warn", [{path: "ownerId"}]);
    const lines = populateWarnings(warn);
    warn.mockRestore();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Food.ownerId");

    await FoodModel.create({
      calories: 100,
      name: "Apple",
      ownerId: admin._id,
      source: {name: "Nature"},
    });
    const agent = await authAsUser(app, "admin");
    const res = await agent.get("/food").expect(200);
    expect(res.body.data[0].ownerId.email).toBeDefined();
  });

  it("throws at build under enforce, naming the key and fields", () => {
    let message = "";
    try {
      buildApp("enforce", [{path: "ownerId"}]);
    } catch (error) {
      message = String((error as Error).message);
    }
    expect(message).toContain("populate-without-fields");
    expect(message).toContain("Food.ownerId");
    expect(message).toContain("fields");
  });

  it("builds under enforce with an allowlist, no warning, and only _id and name populated", async () => {
    const [admin] = await setupDb();
    const warn = spyOn(logger, "warn").mockImplementation(() => logger);
    const app = buildApp("enforce", [{fields: ["name"], path: "ownerId"}]);
    const lines = populateWarnings(warn);
    warn.mockRestore();
    expect(lines).toHaveLength(0);

    await FoodModel.create({
      calories: 100,
      name: "Apple",
      ownerId: admin._id,
      source: {name: "Nature"},
    });
    const agent = await authAsUser(app, "admin");
    const res = await agent.get("/food").expect(200);
    expect(Object.keys(res.body.data[0].ownerId).sort()).toEqual(["_id", "name"]);
  });

  it("throws under enforce for blocklist-only fields", () => {
    expect(() => buildApp("enforce", [{fields: ["-hash"], path: "ownerId"}])).toThrow(
      "Food.ownerId"
    );
  });

  it("builds under enforce without populatePaths", () => {
    expect(() => buildApp("enforce")).not.toThrow();
  });

  it("runs the check in every NODE_ENV", () => {
    for (const nodeEnv of ["test", "development", "production"] as const) {
      process.env.NODE_ENV = nodeEnv;
      expect(() => buildApp("enforce", [{path: "ownerId"}])).toThrow("Food.ownerId");
    }
  });
});
