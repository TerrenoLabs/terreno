import {describe, expect, it} from "bun:test";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {type RouteTable, toFetch} from "@terreno/api";

import {HealthApp, type HealthOptions} from "./healthApp";

// T13: `/health` is a route table, so it is served by the fetch core without Express.
const serve = (options?: HealthOptions): ((request: Request) => Promise<Response>) => {
  const plugin = new HealthApp(options) as unknown as {fetchRoutes: () => RouteTable};
  return toFetch(plugin.fetchRoutes(), {rateLimit: false} as never);
};

describe("HealthApp over toFetch", () => {
  it("answers healthy by default", async () => {
    const res = await serve()(new Request("http://localhost/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({healthy: true});
  });

  it("serves a custom path", async () => {
    const handler = serve({path: "/status"});
    expect((await handler(new Request("http://localhost/status"))).status).toBe(200);
    expect((await handler(new Request("http://localhost/health"))).status).toBe(404);
  });

  it("returns 503 with the check result when unhealthy", async () => {
    const res = await serve({check: () => ({details: {db: "down"}, healthy: false})})(
      new Request("http://localhost/health")
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({details: {db: "down"}, healthy: false});
  });

  it("returns 503 with the error message when the check throws", async () => {
    const res = await serve({
      check: () => {
        throw new Error("boom");
      },
    })(new Request("http://localhost/health"));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({details: {error: "boom"}, healthy: false});
  });

  it("registers no route when disabled", async () => {
    const plugin = new HealthApp({enabled: false}) as unknown as {fetchRoutes: () => RouteTable};
    expect(plugin.fetchRoutes().routes).toEqual([]);
  });
});

describe("api-health source", () => {
  it("has no raw Express routes or asyncHandler", () => {
    const source = readFileSync(join(__dirname, "healthApp.ts"), "utf8");
    expect(source).not.toMatch(/\b(?:app|router)\.(?:get|post|put|patch|delete|use)\(/);
    expect(source).not.toContain("asyncHandler");
  });
});
