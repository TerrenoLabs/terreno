import {describe, expect, it} from "bun:test";
import supertest from "supertest";
import {modelRouter} from "../api";
import type {UserModel as UserMongooseModel} from "../auth";
import {generateTokens} from "../auth";
import {Permissions} from "../permissions";
import {TerrenoApp} from "../terrenoApp";
import {setupDb, UserModel} from "../tests";
import {multipart} from "./reply";

const accessControl = {getPermissions: async () => ({user: []})};

const router = modelRouter("/users", UserModel as never, {
  accessControl: accessControl as never,
  instanceActions: {
    upload: {
      body: multipart({maxBytes: 4096}),
      handler: async ({body}) => ({received: Object.keys(body as object)}),
      method: "POST",
      permissions: [Permissions.IsAuthenticated],
    },
  },
  permissions: {
    create: [],
    delete: [],
    list: [Permissions.IsAuthenticated],
    read: [Permissions.IsAuthenticated],
    update: [],
  },
});

describe("multipart instance actions", () => {
  it("guard identity fields sent as multipart fields", async () => {
    const [admin, notAdmin] = await setupDb();
    const token = (await generateTokens(notAdmin)).token as string;
    const app = new TerrenoApp({
      skipListen: true,
      userModel: UserModel as unknown as UserMongooseModel,
    })
      .register(router)
      .build();
    const res = await supertest(app)
      .post(`/users/${admin._id}/upload`)
      .set("Authorization", `Bearer ${token}`)
      .field("email", "attacker@example.com");
    expect(res.status).toBe(403);
    const harmless = await supertest(app)
      .post(`/users/${admin._id}/upload`)
      .set("Authorization", `Bearer ${token}`)
      .field("note", "hello");
    expect(harmless.status).toBe(200);
  });
});
