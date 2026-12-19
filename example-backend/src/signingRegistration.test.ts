/** SigningApp is opt-in: the example backend registers it only when signing is enabled. */
import {afterEach, describe, expect, it} from "bun:test";
import supertest from "supertest";

import {start} from "./server";

// Contract (T8): `SIGNING_ENABLED=true` registers SigningApp with the example runtime adapters;
// unset, nothing under /signing exists. Generated OpenAPI documents the registered actions.
const SIGNING_ROUTES: [string, string][] = [
  ["/signing/start", "post"],
  ["/signing/challenge", "post"],
  ["/signing/verify", "post"],
  ["/signing/recover", "post"],
  ["/signing/review", "post"],
  ["/signing/sign", "post"],
  ["/signing/{id}/prepare", "post"],
  ["/signing/{id}/saveDraft", "post"],
  ["/signing/{id}/send", "post"],
  ["/signing/{id}/resend", "post"],
  ["/signing/{id}/void", "post"],
  ["/signing/{id}/retrieve", "post"],
  ["/signing/{id}/status", "get"],
];

describe("example backend signing registration", () => {
  const previous = process.env.SIGNING_ENABLED;
  const previousTestRoutes = process.env.SIGNING_TEST_ROUTES;

  afterEach(() => {
    if (previous === undefined) {
      delete process.env.SIGNING_ENABLED;
    } else {
      process.env.SIGNING_ENABLED = previous;
    }
    if (previousTestRoutes === undefined) {
      delete process.env.SIGNING_TEST_ROUTES;
    } else {
      process.env.SIGNING_TEST_ROUTES = previousTestRoutes;
    }
  });

  it("registers signing only when enabled and documents every action", async () => {
    process.env.SIGNING_ENABLED = "true";
    const app = await start(true);
    const res = await supertest(app).get("/openapi.json").expect(200);
    const missing = SIGNING_ROUTES.filter(([path, method]) => !res.body.paths[path]?.[method]);
    expect(missing).toEqual([]);
    expect(res.body.paths["/auth/me"]?.get).toBeDefined();
    expect(res.body.paths["/files/upload"]?.post).toBeDefined();

    // Opt-in: with signing disabled nothing under /signing exists.
    process.env.SIGNING_ENABLED = "false";
    const disabled = await start(true);
    await supertest(disabled).post("/signing/start").send({}).expect(404);
    const spec = await supertest(disabled).get("/openapi.json").expect(200);
    expect(Object.keys(spec.body.paths).filter((p) => p.startsWith("/signing"))).toEqual([]);
  });

  it("mounts the e2e control endpoints (mailbox, drain, worker restart) outside production", async () => {
    process.env.SIGNING_ENABLED = "true";
    process.env.SIGNING_TEST_ROUTES = "true";
    const app = await start(true);
    await supertest(app).get("/signing/test/mailbox").expect(200);
    await supertest(app).post("/signing/test/worker/restart").send({}).expect(200);
    await supertest(app).post("/signing/test/drain").send({enabled: true}).expect(200);
    await supertest(app).post("/signing/test/drain").send({enabled: false}).expect(200);
  });
});
