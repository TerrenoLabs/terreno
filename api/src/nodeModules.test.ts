import {describe, expect, it} from "bun:test";
import {readdirSync, readFileSync, statSync} from "node:fs";
import {join} from "node:path";

import {lazyRequire} from "./lazyRequire";
import "./nodeModules";
import * as betterAuthSetup from "./betterAuthSetup";
import * as organizationModel from "./orgs/organizationModel";
import * as mongoStore from "./rateLimit/mongoStore";
import {createRouteRateLimitMiddleware} from "./rateLimit/routeRateLimit";

const SRC = __dirname;

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === "__mocks__" ? [] : sourceFiles(path);
    }
    return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  });

describe("nodeModules", () => {
  it("provides every module the source loads with lazyRequire", () => {
    const missingDir = (): string => "/nonexistent-compiled-binary-dir";
    const specifiers = new Set<string>();
    for (const file of sourceFiles(SRC)) {
      if (file.endsWith("lazyRequire.ts")) {
        continue;
      }
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/lazyRequire<[\s\S]*?>\(\s*"([^"]+)"/g)) {
        specifiers.add(match[1]);
      }
    }
    expect(specifiers.size).toBeGreaterThanOrEqual(8);
    for (const specifier of specifiers) {
      expect({
        loaded: lazyRequire<unknown>(specifier, missingDir) !== undefined,
        specifier,
      }).toEqual({loaded: true, specifier});
    }
  });

  it("resolves a relative module with no files beside it, as in a compiled binary", () => {
    const missingDir = (): string => "/nonexistent-compiled-binary-dir";
    expect(lazyRequire<unknown>("./mongoStore", missingDir)).toBe(mongoStore);
    expect(lazyRequire<unknown>("./organizationModel", missingDir)).toBe(organizationModel);
    expect(lazyRequire<unknown>("../betterAuthSetup", missingDir)).toBe(betterAuthSetup);
    expect(lazyRequire<unknown>("./not-provided", missingDir)).toBeUndefined();
  });

  it("builds a mongo-backed route limiter without reading the filesystem", () => {
    expect(() =>
      createRouteRateLimitMiddleware({max: 1, name: "upload", store: "mongo", windowMs: 60_000})
    ).not.toThrow();
  });
});
