import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {modelRouter} from "./api";
import type {UserModel as UserModelType} from "./auth";
import {logRequests} from "./expressServer";
import {type LoggingOptions, logger} from "./logger";
import {Permissions} from "./permissions";
import {TerrenoApp} from "./terrenoApp";
import {authAsUser, FoodModel, setupDb, UserModel} from "./tests";

const typedUserModel = UserModel as unknown as UserModelType;

const runLogRequests = (
  req: Record<string, unknown>,
  loggingOptions?: LoggingOptions
): string[] => {
  const debug = spyOn(logger, "debug").mockImplementation(() => logger);
  try {
    logRequests(
      req as never,
      {locals: loggingOptions ? {loggingOptions} : {}, on: () => {}} as never,
      () => {}
    );
    return debug.mock.calls.map((call) => String(call[0]));
  } finally {
    debug.mockRestore();
  }
};

describe("request body logging", () => {
  const originalDisable = process.env.DISABLE_LOG_ALL_REQUESTS;

  beforeEach(() => {
    Reflect.deleteProperty(process.env, "DISABLE_LOG_ALL_REQUESTS");
  });

  afterEach(() => {
    if (originalDisable === undefined) {
      Reflect.deleteProperty(process.env, "DISABLE_LOG_ALL_REQUESTS");
    } else {
      process.env.DISABLE_LOG_ALL_REQUESTS = originalDisable;
    }
  });

  describe("logRequests middleware", () => {
    it("logs the byte count and no body content when the option is unset", () => {
      const lines = runLogRequests({
        body: {title: "Buy milk"},
        method: "POST",
        url: "/todos",
      });
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("POST <- /todos");
      expect(lines[0].endsWith(" Body: 20 bytes")).toBe(true);
      expect(lines[0]).not.toContain("Buy milk");
    });

    it("logs the byte count when logRequestBodies is false", () => {
      const lines = runLogRequests(
        {body: {title: "Buy milk"}, method: "POST", url: "/todos"},
        {logRequestBodies: false}
      );
      expect(lines[0].endsWith(" Body: 20 bytes")).toBe(true);
      expect(lines[0]).not.toContain("Buy milk");
    });

    it("logs the redacted JSON body when logRequestBodies is true", () => {
      const lines = runLogRequests(
        {body: {title: "Buy milk"}, method: "POST", url: "/todos"},
        {logRequestBodies: true}
      );
      expect(lines[0]).toContain('Body: {"title":"Buy milk"}');
      expect(lines[0]).not.toContain("bytes");
    });

    it("still redacts credentials when logRequestBodies is true", () => {
      const lines = runLogRequests(
        {body: {password: "hunter2"}, method: "POST", url: "/auth/login"},
        {logRequestBodies: true}
      );
      expect(lines[0]).toContain("<REDACTED>");
      expect(lines[0]).not.toContain("hunter2");
    });

    it("never logs a credential value by default", () => {
      const lines = runLogRequests({
        body: {password: "hunter2"},
        method: "POST",
        url: "/auth/login",
      });
      expect(lines[0]).not.toContain("hunter2");
      expect(lines[0]).toMatch(/Body: \d+ bytes$/);
    });

    it("has no Body segment for a request with no body", () => {
      const lines = runLogRequests({method: "GET", url: "/todos"});
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain("Body:");
    });

    it("has no Body segment for an empty body object", () => {
      const lines = runLogRequests({body: {}, method: "GET", url: "/todos"});
      expect(lines[0]).not.toContain("Body:");
    });

    it("does not log when DISABLE_LOG_ALL_REQUESTS is true", () => {
      process.env.DISABLE_LOG_ALL_REQUESTS = "true";
      const lines = runLogRequests(
        {body: {title: "Buy milk"}, method: "POST", url: "/todos"},
        {logRequestBodies: true}
      );
      expect(lines).toHaveLength(0);
    });
  });

  describe("through a built TerrenoApp", () => {
    const buildApp = (loggingOptions?: LoggingOptions): unknown =>
      new TerrenoApp({loggingOptions, skipListen: true, userModel: typedUserModel})
        .register(
          modelRouter("/food", FoodModel, {
            allowAnonymous: true,
            permissions: {
              create: [Permissions.IsAny],
              delete: [Permissions.IsAny],
              list: [Permissions.IsAny],
              read: [Permissions.IsAny],
              update: [Permissions.IsAny],
            },
          })
        )
        .build();

    const postFood = async (app: unknown): Promise<string[]> => {
      const debug = spyOn(logger, "debug").mockImplementation(() => logger);
      try {
        const agent = await authAsUser(app as never, "admin");
        debug.mockClear();
        await agent.post("/food").send({calories: 1, name: "Buy milk", source: {name: "Store"}});
        return debug.mock.calls.map((call) => String(call[0]));
      } finally {
        debug.mockRestore();
      }
    };

    beforeEach(async () => {
      await setupDb();
    });

    it("logs the body when loggingOptions.logRequestBodies is true", async () => {
      const lines = await postFood(buildApp({logRequestBodies: true}));
      const line = lines.find((entry) => entry.includes("POST <- /food"));
      expect(line).toBeDefined();
      expect(line).toContain('"name":"Buy milk"');
      expect(line).not.toContain("bytes");
    });

    it("logs only the byte count without the option", async () => {
      const lines = await postFood(buildApp());
      const line = lines.find((entry) => entry.includes("POST <- /food"));
      expect(line).toBeDefined();
      expect(line).toMatch(/ Body: \d+ bytes$/);
      expect(line).not.toContain("Buy milk");
    });
  });
});
