import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import crypto from "node:crypto";
import type express from "express";
import type {Request} from "express";
import supertest from "supertest";

import type {UserModel as AuthUserModel} from "./auth";
import {logger} from "./logger";
import type {SecureDefaultsMode} from "./secureDefaults";
import {TerrenoApp} from "./terrenoApp";
import {setupTestData, UserModel} from "./tests";
import {WebhooksApp} from "./webhooks/webhooksApp";

const WEBHOOK_SECRET = "whsec_raw_body_test";
const WEBHOOK_PATH = "/webhooks/stripe";
const WEBHOOK_BODY = `{"id":"evt_raw_body_1"}`;
const PLAIN_BODY = `{"a": 1,  "b":2}`;

interface RawBodyState {
  seen: Record<string, unknown>;
}

const rawBodyPlugin = (state: RawBodyState): {register: (app: express.Application) => void} => ({
  register: (app: express.Application): void => {
    for (const path of ["/plain", "/plain2"]) {
      app.post(path, (req, res) => {
        // /plain reads rawBody (the thing under test); /plain2 never touches it.
        if (path === "/plain") {
          state.seen[path] = req.rawBody;
          res.json({hasRawBody: Boolean(req.rawBody)});
          return;
        }
        res.json({ok: true});
      });
    }
  },
});

const buildApp = ({
  bodyParser,
  mode,
  state,
}: {
  bodyParser?: {rawBodyPaths?: string[]};
  mode: SecureDefaultsMode;
  state: RawBodyState;
}): express.Application => {
  const webhooks = new WebhooksApp({idempotency: {store: "memory"}});
  webhooks.route({
    eventId: () => "evt_raw_body_1",
    handler: () => undefined,
    path: WEBHOOK_PATH,
    source: "raw-body-test",
    verify: (req: Request): boolean => {
      const raw = req.rawBody;
      if (raw === undefined) {
        return false;
      }
      const rawString = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      const expected = crypto.createHmac("sha256", WEBHOOK_SECRET).update(rawString).digest("hex");
      const given = String(req.headers["x-signature"] ?? "");
      return (
        given.length === expected.length &&
        crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))
      );
    },
  });
  return new TerrenoApp({
    bodyParser,
    logRequests: false,
    rateLimit: false,
    secureDefaults: mode,
    skipListen: true,
    userModel: UserModel as unknown as AuthUserModel,
  })
    .register(rawBodyPlugin(state))
    .register(webhooks)
    .build() as express.Application;
};

const postJson = (app: express.Application, path: string, body: string): supertest.Test =>
  supertest(app).post(path).set("Content-Type", "application/json").send(body);

const rawBodyWarnings = (warn: {mock: {calls: unknown[][]}}): string[] =>
  warn.mock.calls.map((call) => JSON.stringify(call)).filter((line) => line.includes("raw-body"));

describe("TerrenoApp rawBody capture", () => {
  let warn: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    await setupTestData();
    warn = spyOn(logger, "warn").mockImplementation(() => logger);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it("enforce: a signed webhook route verifies against rawBody and returns 200", async () => {
    const app = buildApp({mode: "enforce", state: {seen: {}}});
    const signature = crypto
      .createHmac("sha256", WEBHOOK_SECRET)
      .update(WEBHOOK_BODY)
      .digest("hex");
    const res = await postJson(app, WEBHOOK_PATH, WEBHOOK_BODY).set("X-Signature", signature);
    expect(res.status).toBe(200);
  });

  it("enforce: a plain route does not see rawBody", async () => {
    const state: RawBodyState = {seen: {}};
    const app = buildApp({mode: "enforce", state});
    const res = await postJson(app, "/plain", PLAIN_BODY);
    expect(res.status).toBe(200);
    expect(res.body.hasRawBody).toBe(false);
    expect(state.seen["/plain"]).toBeUndefined();
  });

  it("enforce: bodyParser.rawBodyPaths opts a plain path in with the exact bytes", async () => {
    const state: RawBodyState = {seen: {}};
    const app = buildApp({bodyParser: {rawBodyPaths: ["/plain"]}, mode: "enforce", state});
    const res = await postJson(app, "/plain", PLAIN_BODY);
    expect(res.status).toBe(200);
    expect(Buffer.isBuffer(state.seen["/plain"])).toBe(true);
    expect((state.seen["/plain"] as Buffer).equals(Buffer.from(PLAIN_BODY))).toBe(true);
  });

  it("warn: reading rawBody on a plain path still works and warns once per path", async () => {
    const state: RawBodyState = {seen: {}};
    const app = buildApp({mode: "warn", state});

    // A route that never reads rawBody must not warn.
    expect((await postJson(app, "/plain2", PLAIN_BODY)).status).toBe(200);
    expect(rawBodyWarnings(warn)).toHaveLength(0);

    const first = await postJson(app, "/plain", PLAIN_BODY);
    expect(first.status).toBe(200);
    expect(first.body.hasRawBody).toBe(true);
    expect((state.seen["/plain"] as Buffer).equals(Buffer.from(PLAIN_BODY))).toBe(true);
    const afterFirst = rawBodyWarnings(warn);
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]).toContain("/plain");

    await postJson(app, "/plain", PLAIN_BODY);
    expect(rawBodyWarnings(warn)).toHaveLength(1);
  });

  it("warn: a webhook route reading rawBody does not warn", async () => {
    const app = buildApp({mode: "warn", state: {seen: {}}});
    const signature = crypto
      .createHmac("sha256", WEBHOOK_SECRET)
      .update(WEBHOOK_BODY)
      .digest("hex");
    const hook = await postJson(app, WEBHOOK_PATH, WEBHOOK_BODY).set("X-Signature", signature);
    expect(hook.status).toBe(200);
    expect(rawBodyWarnings(warn)).toHaveLength(0);

    // Control: the same app does warn for a non-webhook read, so silence above is meaningful.
    await postJson(app, "/plain", PLAIN_BODY);
    expect(rawBodyWarnings(warn)).toHaveLength(1);
  });
});
