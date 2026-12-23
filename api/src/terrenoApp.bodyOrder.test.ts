import {beforeEach, describe, expect, it} from "bun:test";
import crypto from "node:crypto";
import type express from "express";
import type {Request} from "express";
import supertest from "supertest";

import type {UserModel as AuthUserModel} from "./auth";
import type {RateLimitOptions} from "./rateLimit/types";
import {TerrenoApp} from "./terrenoApp";
import {setupTestData, UserModel} from "./tests";
import {WebhooksApp} from "./webhooks/webhooksApp";

const WEBHOOK_SECRET = "whsec_body_order_test";
const WEBHOOK_PATH = "/hooks/body-order";
const WEBHOOK_BODY = `{"id":"evt_body_order_1"}`;

interface EchoState {
  received: unknown[];
}

const echoPlugin = (state: EchoState): {register: (app: express.Application) => void} => ({
  register: (app: express.Application): void => {
    app.post("/echo", (req, res) => {
      state.received.push(req.body);
      res.json({body: req.body ?? null, ok: true});
    });
  },
});

const buildApp = ({
  rateLimit,
  state = {received: []},
  webhooks,
}: {
  rateLimit?: RateLimitOptions | false;
  state?: EchoState;
  webhooks?: WebhooksApp;
}): express.Application => {
  const app = new TerrenoApp({
    logRequests: false,
    rateLimit,
    skipListen: true,
    userModel: UserModel as unknown as AuthUserModel,
  }).register(echoPlugin(state));
  if (webhooks) {
    app.register(webhooks);
  }
  return app.build() as express.Application;
};

const postRaw = (app: express.Application, body: string): supertest.Test =>
  supertest(app).post("/echo").set("Content-Type", "application/json").send(body);

const login = async ({
  app,
  email,
  password,
}: {
  app: express.Application;
  email: string;
  password: string;
}): Promise<string> => {
  const res = await supertest(app).post("/auth/login").send({email, password});
  expect(res.status).toBe(200);
  return res.body.data.token as string;
};

describe("TerrenoApp middleware order: rate limiter before body parsing", () => {
  beforeEach(async () => {
    await setupTestData();
  });

  it("an over-limit client sending malformed JSON gets 429, not 400", async () => {
    const app = buildApp({rateLimit: {limits: {apiMax: 1}}});

    const first = await postRaw(app, `{"a":1}`);
    expect(first.status).toBe(200);

    const second = await postRaw(app, `{"a":`);
    expect(second.status).toBe(429);
    expect(second.body.code).toBe("rate-limit-exceeded");
  });

  it("two signed-in users from one address each get their own bucket", async () => {
    const app = buildApp({rateLimit: {limits: {apiMax: 1}}});
    const userToken = await login({app, email: "notAdmin@example.com", password: "password"});
    const adminToken = await login({app, email: "admin@example.com", password: "securePassword"});

    const userRes = await supertest(app)
      .post("/echo")
      .set("Authorization", `Bearer ${userToken}`)
      .send({a: 1});
    expect(userRes.status).toBe(200);

    const adminRes = await supertest(app)
      .post("/echo")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({a: 1});
    expect(adminRes.status).toBe(200);
  });

  it("POST /auth/login with valid credentials still receives the body and returns a token", async () => {
    const app = buildApp({});
    const res = await supertest(app)
      .post("/auth/login")
      .send({email: "notAdmin@example.com", password: "password"});
    expect(res.status).toBe(200);
    expect(typeof res.body.data.token).toBe("string");
    expect(res.body.data.token.length).toBeGreaterThan(0);
  });

  it("with rateLimit: false, malformed JSON is still rejected with 400", async () => {
    const app = buildApp({rateLimit: false});
    const res = await postRaw(app, `{"a":`);
    expect(res.status).toBe(400);
  });

  it("a WebhooksApp route still receives req.rawBody and verifies an HMAC signature", async () => {
    const seenRawBodies: string[] = [];
    const webhooks = new WebhooksApp({idempotency: {store: "memory"}});
    webhooks.route({
      eventId: () => "evt_body_order_1",
      handler: () => undefined,
      path: WEBHOOK_PATH,
      source: "body-order-test",
      verify: (req: Request): boolean => {
        const raw = (req as Request & {rawBody?: Buffer | string}).rawBody;
        if (raw === undefined) {
          return false;
        }
        const rawString = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
        seenRawBodies.push(rawString);
        const expected = crypto
          .createHmac("sha256", WEBHOOK_SECRET)
          .update(rawString)
          .digest("hex");
        const given = String(req.headers["x-signature"] ?? "");
        return (
          given.length === expected.length &&
          crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))
        );
      },
    });
    const app = buildApp({rateLimit: {}, webhooks});
    const signature = crypto
      .createHmac("sha256", WEBHOOK_SECRET)
      .update(WEBHOOK_BODY)
      .digest("hex");

    const res = await supertest(app)
      .post(WEBHOOK_PATH)
      .set("Content-Type", "application/json")
      .set("X-Signature", signature)
      .send(WEBHOOK_BODY);

    expect(res.status).toBe(200);
    expect(seenRawBodies).toEqual([WEBHOOK_BODY]);
  });

  it("rateLimit.skip runs before body parsing, and the handler still receives the parsed body", async () => {
    const skipCalls: unknown[] = [];
    const state: EchoState = {received: []};
    const app = buildApp({
      rateLimit: {
        skip: (req: Request): boolean => {
          skipCalls.push(req.body);
          return false;
        },
      },
      state,
    });

    const res = await supertest(app).post("/echo").send({a: 1});

    expect(res.status).toBe(200);
    expect(skipCalls.length).toBeGreaterThan(0);
    expect(skipCalls[0]).toBeUndefined();
    expect(state.received).toEqual([{a: 1}]);
    expect(res.body.body).toEqual({a: 1});
  });
});
