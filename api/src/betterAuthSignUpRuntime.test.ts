import {describe, expect, it} from "bun:test";
import express from "express";
import supertest from "supertest";
import type {BetterAuthConfig} from "./betterAuth";
import {
  type BetterAuthInstance,
  createBetterAuth,
  getMongoClientFromMongoose,
  mountBetterAuthRoutes,
} from "./betterAuthSetup";
import {
  API_ORIGIN,
  betterAuthUsers,
  newStubIdentity,
  PASSWORD,
  SECRET,
  signInWithStub,
  stubOidcPlugin,
  uniqueEmail,
} from "./tests/betterAuthStubs";

interface RuntimeApp {
  app: express.Application;
  auth: BetterAuthInstance;
}

const buildApp = (overrides: Partial<BetterAuthConfig> = {}): RuntimeApp => {
  const config: BetterAuthConfig = {
    baseURL: API_ORIGIN,
    enabled: true,
    secret: SECRET,
    ...overrides,
  };
  const auth = createBetterAuth({config, mongoClient: getMongoClientFromMongoose()});
  const app = express();
  mountBetterAuthRoutes(app, auth, config.basePath);
  return {app, auth};
};

const signUpEmail = (app: express.Application, email: string): Promise<supertest.Response> =>
  supertest(app)
    .post("/api/auth/sign-up/email")
    .set("content-type", "application/json")
    .send({email, name: "Runtime User", password: PASSWORD});

const signInEmail = (app: express.Application, email: string): Promise<supertest.Response> =>
  supertest(app)
    .post("/api/auth/sign-in/email")
    .set("content-type", "application/json")
    .send({email, password: PASSWORD});

const methods = async (app: express.Application): Promise<supertest.Response> =>
  supertest(app).get("/api/auth/terreno/methods");

describe("signUp.isOpen", () => {
  it("closes production registration by default and allows an explicit opt-in", async () => {
    const original = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      const {app} = buildApp();
      const email = uniqueEmail("production-default");
      expect((await methods(app)).body.signUp).toBe(false);
      expect((await signUpEmail(app, email)).status).toBe(400);
      expect(await betterAuthUsers().countDocuments({email})).toBe(0);
      const open = buildApp({signUp: {mode: "open"}});
      expect((await signUpEmail(open.app, email)).status).toBe(200);
    } finally {
      if (original === undefined) {
        Reflect.deleteProperty(process.env, "NODE_ENV");
      } else {
        process.env.NODE_ENV = original;
      }
    }
  });
  it("refuses new-email sign-up with SIGN_UP_DISABLED while false", async () => {
    const {app} = buildApp({signUp: {isOpen: () => false, mode: "open"}});
    const email = uniqueEmail("runtime-closed");
    const res = await signUpEmail(app, email);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("SIGN_UP_DISABLED");
    expect(await betterAuthUsers().countDocuments({email})).toBe(0);
  });

  it("returns the identical body for an existing email, so accounts are not enumerable", async () => {
    let isOpen = true;
    const {app} = buildApp({signUp: {isOpen: () => isOpen, mode: "open"}});
    const existing = uniqueEmail("runtime-existing");
    expect((await signUpEmail(app, existing)).status).toBe(200);
    isOpen = false;

    const known = await signUpEmail(app, existing);
    const unknown = await signUpEmail(app, uniqueEmail("runtime-unknown"));
    expect(known.status).toBe(400);
    expect(known.body.code).toBe("SIGN_UP_DISABLED");
    expect(known.body).toEqual(unknown.body);
  });

  it("allows sign-up once the flag flips true, without rebuilding the app", async () => {
    let isOpen = false;
    const {app} = buildApp({signUp: {isOpen: () => isOpen, mode: "closed"}});
    const email = uniqueEmail("runtime-flip");
    expect((await signUpEmail(app, email)).status).toBe(400);
    isOpen = true;
    const res = await signUpEmail(app, email);
    expect(res.status).toBe(200);
    expect(await betterAuthUsers().countDocuments({email})).toBe(1);
  });

  it("closes sign-up again when the flag flips back to false", async () => {
    let isOpen = true;
    const {app} = buildApp({signUp: {isOpen: () => isOpen, mode: "open"}});
    expect((await signUpEmail(app, uniqueEmail("runtime-open"))).status).toBe(200);
    isOpen = false;
    const res = await signUpEmail(app, uniqueEmail("runtime-reclosed"));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("SIGN_UP_DISABLED");
  });

  it("accepts an async isOpen", async () => {
    const {app} = buildApp({signUp: {isOpen: async () => false, mode: "open"}});
    const res = await signUpEmail(app, uniqueEmail("runtime-async"));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("SIGN_UP_DISABLED");
  });

  it("overrides mode: isOpen true opens a closed mode", async () => {
    const {app} = buildApp({signUp: {isOpen: () => true, mode: "closed"}});
    const res = await signUpEmail(app, uniqueEmail("runtime-override-open"));
    expect(res.status).toBe(200);
  });

  it("overrides mode: isOpen false closes an open mode", async () => {
    const {app} = buildApp({signUp: {isOpen: () => false, mode: "open"}});
    const res = await signUpEmail(app, uniqueEmail("runtime-override-closed"));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("SIGN_UP_DISABLED");
  });

  it("still signs in existing users while sign-up is closed", async () => {
    let isOpen = true;
    const {app} = buildApp({signUp: {isOpen: () => isOpen, mode: "open"}});
    const email = uniqueEmail("runtime-signin");
    expect((await signUpEmail(app, email)).status).toBe(200);
    isOpen = false;
    expect((await signUpEmail(app, uniqueEmail("runtime-signin-new"))).status).toBe(400);
    const res = await signInEmail(app, email);
    expect(res.status).toBe(200);
    expect(res.body.token).toBeDefined();
  });

  it("refuses a social sign-in for an unknown email with signup_disabled", async () => {
    const identity = newStubIdentity("runtime-oauth");
    const {app} = buildApp({
      plugins: [stubOidcPlugin(identity)],
      signUp: {isOpen: () => false, mode: "open"},
    });
    const redirect = await signInWithStub(app, {requestSignUp: true});
    expect(redirect.searchParams.get("error")).toBe("signup_disabled");
    expect(await betterAuthUsers().countDocuments({email: identity.email})).toBe(0);
  });

  it("creates the social user once the flag is true", async () => {
    let isOpen = false;
    const identity = newStubIdentity("runtime-oauth-open");
    const {app} = buildApp({
      plugins: [stubOidcPlugin(identity)],
      signUp: {isOpen: () => isOpen, mode: "open"},
    });
    const refused = await signInWithStub(app, {requestSignUp: true});
    expect(refused.searchParams.get("error")).toBe("signup_disabled");
    isOpen = true;
    const redirect = await signInWithStub(app, {requestSignUp: true});
    expect(redirect.searchParams.get("error")).toBeNull();
    expect(await betterAuthUsers().countDocuments({email: identity.email})).toBe(1);
  });

  it("reports the current value on the methods endpoint", async () => {
    let isOpen = false;
    const {app} = buildApp({signUp: {isOpen: () => isOpen, mode: "open"}});
    expect((await methods(app)).body.signUp).toBe(false);
    isOpen = true;
    expect((await methods(app)).body.signUp).toBe(true);
  });

  it("treats a throwing isOpen as closed", async () => {
    const {app} = buildApp({
      signUp: {
        isOpen: () => {
          throw new Error("settings store unavailable");
        },
        mode: "open",
      },
    });
    const email = uniqueEmail("runtime-throws");
    const res = await signUpEmail(app, email);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("SIGN_UP_DISABLED");
    expect(await betterAuthUsers().countDocuments({email})).toBe(0);
    expect((await methods(app)).body.signUp).toBe(false);
  });

  it("treats a rejecting async isOpen as closed", async () => {
    const {app} = buildApp({
      signUp: {
        isOpen: async () => {
          throw new Error("settings store unavailable");
        },
        mode: "open",
      },
    });
    const res = await signUpEmail(app, uniqueEmail("runtime-rejects"));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("SIGN_UP_DISABLED");
  });
});
