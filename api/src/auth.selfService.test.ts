import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import type express from "express";
import mongoose, {Schema} from "mongoose";
import passportLocalMongoose from "passport-local-mongoose";
import supertest from "supertest";
import type {UserModel as AuthUserModel} from "./auth";
import type {AuthOptions} from "./expressServer";
import {logger} from "./logger";
import {TerrenoApp} from "./terrenoApp";
import {setupDb} from "./tests";

interface SelfServiceUser {
  admin: boolean;
  credits: number;
  email: string;
  name?: string;
  plan: string;
}

// A legacy JWT user schema with app fields a client must not be able to self-assign.
const selfServiceUserSchema = new Schema<SelfServiceUser>({
  admin: {default: false, description: "Admin flag", type: Boolean},
  credits: {default: 0, description: "Account credits", type: Number},
  email: {description: "Email", type: String},
  name: {description: "Display name", type: String},
  plan: {default: "free", description: "Billing plan", type: String},
});
selfServiceUserSchema.plugin(
  passportLocalMongoose as unknown as (schema: Schema, options?: Record<string, unknown>) => void,
  {usernameCaseInsensitive: true, usernameField: "email"}
);
const SelfServiceUserModel =
  (mongoose.models.SelfServiceAuthUser as mongoose.Model<SelfServiceUser> | undefined) ??
  mongoose.model<SelfServiceUser>("SelfServiceAuthUser", selfServiceUserSchema);

const PASSWORD = "correct-horse-battery";

const buildApp = (
  authOptions?: AuthOptions,
  secureDefaults?: "warn" | "enforce"
): express.Application =>
  new TerrenoApp({
    // Registration is closed by default; these cases sign users up through /auth/signup.
    authOptions: {allowSignup: true, ...authOptions},
    secureDefaults,
    skipListen: true,
    userModel: SelfServiceUserModel as unknown as AuthUserModel,
  } as never).build();

const signupUserVia = async (
  app: express.Application,
  email: string
): Promise<{id: string; token: string}> => {
  const res = await supertest(app).post("/auth/signup").send({email, password: PASSWORD});
  expect(res.status).toBe(200);
  return {id: res.body.data.userId as string, token: res.body.data.token as string};
};

const stored = async (id: string): Promise<SelfServiceUser> => {
  const user = await SelfServiceUserModel.findById(id).lean();
  return user as unknown as SelfServiceUser;
};

const patchMe = (
  app: express.Application,
  token: string,
  body: Record<string, unknown>
): supertest.Test =>
  supertest(app).patch("/auth/me").set("authorization", `Bearer ${token}`).send(body);

const warningsMatching = (spy: ReturnType<typeof spyOn>, text: string): string[] =>
  spy.mock.calls.map((call: unknown[]) => String(call[0])).filter((line) => line.includes(text));

describe("self-service user writes", () => {
  let warn: ReturnType<typeof spyOn>;
  let emailCounter = 0;
  const nextEmail = (): string => {
    emailCounter += 1;
    return `self-service-${emailCounter}-${Date.now()}@example.com`;
  };

  beforeEach(async () => {
    await setupDb();
    await SelfServiceUserModel.deleteMany({});
    warn = spyOn(logger, "warn").mockImplementation(() => logger);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  describe("PATCH /auth/me with profileWritableFields", () => {
    it("saves listed fields, drops others, and warns with the key but not the value", async () => {
      const app = buildApp({profileWritableFields: ["name"]});
      const {id, token} = await signupUserVia(app, nextEmail());

      const res = await patchMe(app, token, {name: "Ann", plan: "pro-secret-value"});

      expect(res.status).toBe(200);
      const user = await stored(id);
      expect(user.name).toBe("Ann");
      expect(user.plan).toBe("free");
      const lines = warningsMatching(warn, "plan");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("/auth/me");
      expect(lines[0]).not.toContain("pro-secret-value");
    });

    it("ignores an email change when email is not listed", async () => {
      const email = nextEmail();
      const app = buildApp({profileWritableFields: ["name"]});
      const {id, token} = await signupUserVia(app, email);

      const res = await patchMe(app, token, {
        currentPassword: PASSWORD,
        email: "new@example.com",
      });

      expect(res.status).toBe(200);
      expect((await stored(id)).email).toBe(email);
    });

    it("saves a field once it is listed", async () => {
      const app = buildApp({profileWritableFields: ["name", "plan"]});
      const {id, token} = await signupUserVia(app, nextEmail());

      await patchMe(app, token, {plan: "pro"}).expect(200);

      expect((await stored(id)).plan).toBe("pro");
    });

    it("drops blocked fields even when listed", async () => {
      const app = buildApp({profileWritableFields: ["name", "admin"]});
      const {id, token} = await signupUserVia(app, nextEmail());

      await patchMe(app, token, {admin: true});

      expect((await stored(id)).admin).toBe(false);
    });

    it("saves nothing for a dotted key whose root field is not listed", async () => {
      const app = buildApp({profileWritableFields: ["name"]});
      const {id, token} = await signupUserVia(app, nextEmail());
      const before = await stored(id);

      await patchMe(app, token, {"plan.tier": "pro"});

      const after = await stored(id);
      expect(after.plan).toBe(before.plan);
      expect(JSON.stringify(after)).not.toContain("tier");
    });

    it("answers 401 with no token", async () => {
      const app = buildApp({profileWritableFields: ["name"]});

      await supertest(app).patch("/auth/me").send({name: "Ann"}).expect(401);
    });

    it("answers 400 for a password in the body", async () => {
      const app = buildApp({profileWritableFields: ["name"]});
      const {token} = await signupUserVia(app, nextEmail());

      await patchMe(app, token, {password: "x"}).expect(400);
    });
  });

  describe("PATCH /auth/me with profileWritableFields unset", () => {
    it("in warn mode keeps today's behaviour and warns once per field", async () => {
      const app = buildApp(undefined, "warn");
      const {id, token} = await signupUserVia(app, nextEmail());

      await patchMe(app, token, {plan: "pro"}).expect(200);
      expect((await stored(id)).plan).toBe("pro");
      expect(warningsMatching(warn, "profile-writable-fields")).toHaveLength(1);
      expect(warningsMatching(warn, "profile-writable-fields")[0]).toContain("plan");

      await patchMe(app, token, {plan: "team"}).expect(200);
      expect(warningsMatching(warn, "profile-writable-fields")).toHaveLength(1);
    });

    it("in warn mode does not warn for name or email", async () => {
      const app = buildApp(undefined, "warn");
      const {token} = await signupUserVia(app, nextEmail());

      await patchMe(app, token, {name: "Ann"}).expect(200);

      expect(warningsMatching(warn, "profile-writable-fields")).toHaveLength(0);
    });

    it("in enforce mode applies the name and email allowlist", async () => {
      const app = buildApp(undefined, "enforce");
      const {id, token} = await signupUserVia(app, nextEmail());

      await patchMe(app, token, {name: "Ann", plan: "pro"}).expect(200);

      const user = await stored(id);
      expect(user.name).toBe("Ann");
      expect(user.plan).toBe("free");
    });
  });

  describe("POST /auth/signup", () => {
    it("saves only the profile allowlist and always accepts email and password", async () => {
      const email = nextEmail();
      const app = buildApp({profileWritableFields: ["name"]});

      const res = await supertest(app)
        .post("/auth/signup")
        .send({credits: 999, email, name: "Ann", password: PASSWORD});

      expect(res.status).toBe(200);
      const user = await stored(res.body.data.userId as string);
      expect(user.name).toBe("Ann");
      expect(user.credits).toBe(0);
      expect(user.email).toBe(email);
      await supertest(app).post("/auth/login").send({email, password: PASSWORD}).expect(200);
    });

    it("uses signupWritableFields when set", async () => {
      const app = buildApp({
        profileWritableFields: ["name"],
        signupWritableFields: ["name", "credits"],
      });

      const res = await supertest(app)
        .post("/auth/signup")
        .send({credits: 999, email: nextEmail(), name: "Ann", password: PASSWORD});

      expect(res.status).toBe(200);
      expect((await stored(res.body.data.userId as string)).credits).toBe(999);
    });

    it("in enforce mode with no option drops fields outside name and email", async () => {
      const app = buildApp(undefined, "enforce");

      const res = await supertest(app)
        .post("/auth/signup")
        .send({credits: 999, email: nextEmail(), name: "Ann", password: PASSWORD});

      expect(res.status).toBe(200);
      const user = await stored(res.body.data.userId as string);
      expect(user.name).toBe("Ann");
      expect(user.credits).toBe(0);
    });
  });
});
