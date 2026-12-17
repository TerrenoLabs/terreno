import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import supertest from "supertest";

import {modelRouter} from "./api";
import type {UserModel as UserMongooseModel} from "./auth";
import {catalogCode, errorCatalog} from "./errorCatalog";
import {APIError, logAndCaptureAPIError, serializeAPIError, setExposeErrorHints} from "./errors";
import {logger} from "./logger";
import {Permissions} from "./permissions";
import {TerrenoApp} from "./terrenoApp";
import {FoodModel, setupDb, UserModel} from "./tests";

const originalEnv = process.env.NODE_ENV;

afterEach(() => {
  process.env.NODE_ENV = originalEnv;
  setExposeErrorHints(false);
});

const listSourceFiles = (dir: string): string[] => {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "tests" || name === "__tests__" || name === "__snapshots__") {
        continue;
      }
      files.push(...listSourceFiles(full));
      continue;
    }
    if (full.endsWith(".ts") && !/\.(test|isolated)\.ts$/.test(full) && !full.endsWith(".d.ts")) {
      files.push(full);
    }
  }
  return files;
};

describe("errorCatalog", () => {
  it("uses kebab-case keys with a status, title, and hint on every entry", () => {
    for (const [key, entry] of Object.entries(errorCatalog)) {
      expect(key).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(entry.status).toBeGreaterThanOrEqual(400);
      expect(entry.status).toBeLessThan(600);
      expect(entry.title.length).toBeGreaterThan(0);
      expect(entry.hint.length).toBeGreaterThan(0);
    }
  });

  it("keeps the spelling of codes the framework already throws", () => {
    for (const key of [
      "bulk-invalid-request",
      "action-access-denied",
      "email-not-verified",
      "invalid-cursor",
      "permission-denied-owner",
    ]) {
      expect(Object.keys(errorCatalog)).toContain(key);
    }
  });

  it("catalogCode returns the key it is given", () => {
    expect(catalogCode("permission-denied-owner")).toBe("permission-denied-owner");
  });

  it("has every literal `code:` thrown in api/src as a catalog key", () => {
    const keys = new Set(Object.keys(errorCatalog));
    const missing: string[] = [];
    for (const file of listSourceFiles(join(__dirname))) {
      if (file.endsWith("errorCatalog.ts")) {
        continue;
      }
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/\bcode:\s*"([a-z0-9]+(?:-[a-z0-9]+)+)"/g)) {
        if (!keys.has(match[1])) {
          missing.push(`${file}: ${match[1]}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

describe("APIError with a catalog code", () => {
  it("fills status, title, hint, and links.about from the catalog", () => {
    process.env.NODE_ENV = "development";
    const error = new APIError({code: "permission-denied-owner"} as never);
    expect(error.status).toBe(403);
    expect(error.title).toBe(errorCatalog["permission-denied-owner"].title);
    const body = serializeAPIError(error);
    expect(body.status).toBe(403);
    expect(body.code).toBe("permission-denied-owner");
    expect(body.meta?.hint).toBe(errorCatalog["permission-denied-owner"].hint);
    expect(body.links?.about?.endsWith("#permission-denied-owner")).toBe(true);
  });

  it("keeps an explicit status and title over the catalog defaults", () => {
    const error = new APIError({
      code: "permission-denied-owner",
      status: 418,
      title: "Custom title",
    });
    expect(error.status).toBe(418);
    expect(error.title).toBe("Custom title");
  });

  it("lets an explicit hint override the catalog hint", () => {
    process.env.NODE_ENV = "development";
    const error = new APIError({code: "permission-denied-owner", hint: "x"} as never);
    expect(serializeAPIError(error).meta?.hint).toBe("x");
  });
});

describe("APIError without a catalog code", () => {
  it("serializes an app-owned code unchanged, with no links and no hint", () => {
    process.env.NODE_ENV = "development";
    const error = new APIError({code: "my-own-code", status: 502, title: "Todo sync failed"});
    const body = serializeAPIError(error);
    expect(body).toEqual({code: "my-own-code", status: 502, title: "Todo sync failed"});
    expect(body.links).toBeUndefined();
    expect(body.meta?.hint).toBeUndefined();
  });

  it("serializes an error with no code as before", () => {
    process.env.NODE_ENV = "development";
    const body = serializeAPIError(new APIError({status: 400, title: "t"}));
    expect(body).toEqual({status: 400, title: "t"});
  });
});

describe("hint exposure (Q13)", () => {
  it("omits meta.hint in production but keeps code and links.about", () => {
    process.env.NODE_ENV = "production";
    const body = serializeAPIError(new APIError({code: "permission-denied-owner"} as never));
    expect(body.code).toBe("permission-denied-owner");
    expect(body.links?.about?.endsWith("#permission-denied-owner")).toBe(true);
    expect(body.meta?.hint).toBeUndefined();
  });

  it("includes meta.hint in production when exposeErrorHints is true", () => {
    process.env.NODE_ENV = "production";
    const body = serializeAPIError(new APIError({code: "permission-denied-owner"} as never), {
      exposeErrorHints: true,
    });
    expect(body.meta?.hint).toBe(errorCatalog["permission-denied-owner"].hint);
  });
});

describe("hint in the server log", () => {
  it("includes the hint in the logged line in production", () => {
    process.env.NODE_ENV = "production";
    const warn = spyOn(logger, "warn").mockImplementation(() => undefined as never);
    try {
      logAndCaptureAPIError(
        new APIError({code: "permission-denied-owner", disableExternalErrorTracking: true} as never)
      );
      const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
      expect(logged).toContain(errorCatalog["permission-denied-owner"].hint);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("TerrenoApp exposeErrorHints", () => {
  const buildServer = (exposeErrorHints?: boolean): ReturnType<typeof supertest> => {
    const router = modelRouter("/food", FoodModel, {
      allowAnonymous: true,
      collectionActions: {
        boom: {
          handler: async () => {
            throw new APIError({code: "permission-denied-owner"} as never);
          },
          method: "POST" as const,
          permissions: [Permissions.IsAny],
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
    const app = new TerrenoApp({
      exposeErrorHints,
      skipListen: true,
      userModel: UserModel as unknown as UserMongooseModel,
    })
      .register(router)
      .build();
    return supertest(app);
  };

  beforeEach(async () => {
    process.env.REFRESH_TOKEN_SECRET = "testsecret1234";
    await setupDb();
  });

  it("sends meta.hint in production when exposeErrorHints is true", async () => {
    process.env.NODE_ENV = "production";
    const res = await buildServer(true).post("/food/boom").send({});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("permission-denied-owner");
    expect(res.body.meta?.hint).toBe(errorCatalog["permission-denied-owner"].hint);
  });

  it("omits meta.hint in production by default", async () => {
    process.env.NODE_ENV = "production";
    const res = await buildServer().post("/food/boom").send({});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("permission-denied-owner");
    expect(res.body.meta?.hint).toBeUndefined();
  });
});

describe("check:error-catalog", () => {
  const script = join(__dirname, "../../scripts/generateErrorDocs.ts");
  const run = (args: string[]): number => {
    const result = Bun.spawnSync(["bun", "run", script, ...args], {cwd: join(__dirname, "../..")});
    return result.exitCode ?? 1;
  };

  it("exits 1 when the docs file is stale", () => {
    const dir = mkdtempSync(join(tmpdir(), "error-docs-"));
    const stale = join(dir, "errors.md");
    writeFileSync(stale, "# stale\n");
    expect(run(["--check", "--out", stale])).toBe(1);
  });

  it("exits 0 after writing the docs, and the docs name every catalog key", () => {
    const dir = mkdtempSync(join(tmpdir(), "error-docs-"));
    const out = join(dir, "errors.md");
    expect(run(["--out", out])).toBe(0);
    const text = readFileSync(out, "utf8");
    for (const key of Object.keys(errorCatalog)) {
      expect(text).toContain(key);
    }
    expect(run(["--check", "--out", out])).toBe(0);
  });
});
