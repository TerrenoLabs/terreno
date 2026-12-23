import {beforeAll, describe, expect, it, setDefaultTimeout} from "bun:test";
import type express from "express";
import mongoose, {Schema} from "mongoose";
import supertest from "supertest";
import type {UserModel as LegacyUserModel} from "./auth";
import {BetterAuthApp} from "./betterAuthApp";
import {TerrenoApp} from "./terrenoApp";
import {setupDb} from "./tests";
import {API_ORIGIN, PASSWORD, SECRET, uniqueEmail} from "./tests/betterAuthStubs";

setDefaultTimeout(120_000);

// An app User model with no Passport plugin and app-owned fields clients must not self-assign.
const schema = new Schema({
  admin: {default: false, description: "Whether the user is an admin", type: Boolean},
  betterAuthId: {description: "The linked Better Auth user id", type: String},
  credits: {default: 0, description: "Account credits", type: Number},
  email: {description: "The user's email", required: true, type: String},
  name: {description: "The user's display name", type: String},
  oauthProvider: {description: "The provider the user first signed in with", type: String},
  plan: {default: "free", description: "Billing plan", type: String},
});
const SelfServicePlainUser = (mongoose.models.BetterAuthSelfServiceUser ??
  mongoose.model("BetterAuthSelfServiceUser", schema)) as unknown as LegacyUserModel;

const buildApp = (): express.Application =>
  new TerrenoApp({
    authOptions: {profileWritableFields: ["name"]},
    legacyAuth: false,
    skipListen: true,
    userModel: SelfServicePlainUser,
  } as never)
    .register(
      new BetterAuthApp({
        config: {baseURL: API_ORIGIN, enabled: true, secret: SECRET, signUp: {mode: "open"}},
      })
    )
    .build();

describe("Better Auth sign-up with profileWritableFields", () => {
  beforeAll(async () => {
    await setupDb();
  }, 120_000);

  it("does not copy plan or credits from the sign-up body to the app user row", async () => {
    const email = uniqueEmail("ba-self-service");
    const app = buildApp();

    const res = await supertest(app)
      .post("/api/auth/sign-up/email")
      .set("content-type", "application/json")
      .send({credits: 999, email, name: "Ann", password: PASSWORD, plan: "pro"});

    expect(res.status).toBe(200);
    const row = (await SelfServicePlainUser.findOne({email}).lean()) as unknown as {
      credits: number;
      plan: string;
    } | null;
    expect(row).not.toBeNull();
    expect(row?.plan).toBe("free");
    expect(row?.credits).toBe(0);
  });
});
