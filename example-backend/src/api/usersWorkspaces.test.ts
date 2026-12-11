import {beforeEach, describe, expect, it} from "bun:test";
import {generateTokens, Membership, Organization, TerrenoApp} from "@terreno/api";
import mongoose from "mongoose";
import supertest from "supertest";
import {User as UserModel} from "../models/user";
import type {UserDocument} from "../types/models/userTypes";
import {usersRouter} from "./users";

describe("GET /users/workspaces", () => {
  const buildApp = () => {
    process.env.TOKEN_SECRET = process.env.TOKEN_SECRET || "test-secret";
    process.env.TOKEN_ISSUER = process.env.TOKEN_ISSUER || "example-backend-test";
    return new TerrenoApp({skipListen: true, userModel: UserModel as never})
      .register(usersRouter)
      .build();
  };

  const createUser = async (email: string): Promise<{_id: UserDocument["_id"]}> =>
    UserModel.register({email, name: email} as never, "password12345") as unknown as Promise<{
      _id: UserDocument["_id"];
    }>;

  const tokenFor = async (user: {_id: UserDocument["_id"]}): Promise<string> => {
    const {token} = await generateTokens(user as never);
    if (!token) {
      throw new Error("Failed to generate a token for test user");
    }
    return token;
  };

  beforeEach(async () => {
    await UserModel.deleteMany({});
    await Membership.deleteMany({});
    await Organization.deleteMany({});
  });

  it("returns 401 without authentication", async () => {
    await supertest(buildApp()).get("/users/workspaces").expect(401);
  });

  it("lists every enabled org the caller is an active member of, sorted by name", async () => {
    const user = await createUser("member@example.com");
    const ownerId = new mongoose.Types.ObjectId();
    const [zeta, alpha, disabled, suspended, other] = await Organization.create([
      {name: "Zeta", ownerId},
      {name: "Alpha", ownerId},
      {disabled: true, name: "Disabled", ownerId},
      {name: "Suspended", ownerId},
      {name: "Other", ownerId},
    ]);
    await Membership.create([
      {organizationId: zeta._id, roleName: "member", userId: user._id},
      {organizationId: alpha._id, roleName: "org-admin", userId: user._id},
      {organizationId: disabled._id, roleName: "member", userId: user._id},
      {
        organizationId: suspended._id,
        roleName: "member",
        status: "suspended",
        userId: user._id,
      },
      {organizationId: other._id, roleName: "member", userId: new mongoose.Types.ObjectId()},
    ]);

    const res = await supertest(buildApp())
      .get("/users/workspaces")
      .set("Authorization", `Bearer ${await tokenFor(user)}`)
      .expect(200);

    expect(res.body.data).toEqual([
      {_id: String(alpha._id), name: "Alpha"},
      {_id: String(zeta._id), name: "Zeta"},
    ]);
  });

  it("returns an empty list for a caller with no memberships", async () => {
    const user = await createUser("loner@example.com");
    const res = await supertest(buildApp())
      .get("/users/workspaces")
      .set("Authorization", `Bearer ${await tokenFor(user)}`)
      .expect(200);
    expect(res.body.data).toEqual([]);
  });
});
