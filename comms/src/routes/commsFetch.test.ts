import {beforeEach, describe, expect, it} from "bun:test";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {generateTokens, TerrenoApp, toFetch, type UserModel as UserModelType} from "@terreno/api";
import {setupDb, UserModel} from "@terreno/api/testing";
import request from "supertest";

import {CommsApp} from "../commsApp";
import {PushToken} from "../models/pushToken";

// T24: the comms routes are fetch-core routes, served by `toFetch` as well as Express.

const ORIGIN = "http://localhost";

const makeApp = (): TerrenoApp =>
  new TerrenoApp({
    legacyAuth: true,
    rateLimit: false,
    skipListen: true,
    userModel: UserModel as unknown as UserModelType,
  } as never).register(new CommsApp());

const build = async (): Promise<{
  express: ReturnType<TerrenoApp["build"]>;
  fetch: (req: Request) => Promise<Response>;
  admin: string;
  user: string;
}> => {
  const users = await setupDb();
  await PushToken.deleteMany({});
  const tokenFor = async (email: string): Promise<string> => {
    const found = users.find((entry) => (entry as unknown as {email: string}).email === email);
    return (await generateTokens(found as never)).token as string;
  };
  return {
    admin: await tokenFor("admin@example.com"),
    // A second app instance, so the Express adapter is built independently of `toFetch`.
    express: makeApp().build(),
    fetch: toFetch(makeApp() as never),
    user: await tokenFor("notAdmin@example.com"),
  };
};

const post = (token: string | undefined, body: unknown): Request =>
  new Request(`${ORIGIN}/comms/pushTokens`, {
    body: JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      ...(token ? {authorization: `Bearer ${token}`} : {}),
    },
    method: "POST",
  });

describe("comms push tokens over toFetch", () => {
  let ctx: Awaited<ReturnType<typeof build>>;

  beforeEach(async (): Promise<void> => {
    ctx = await build();
  });

  it("registers a token with the same status and body shape as Express", async () => {
    const viaFetch = await ctx.fetch(post(ctx.user, {platform: "ios", token: "tok-fetch"}));
    expect(viaFetch.status).toBe(201);
    const fetchBody = (await viaFetch.json()) as {data: Record<string, unknown>};

    const viaExpress = await request(ctx.express)
      .post("/comms/pushTokens")
      .set("authorization", `Bearer ${ctx.user}`)
      .send({platform: "ios", token: "tok-express"});
    expect(viaExpress.status).toBe(201);

    expect(fetchBody.data.token).toBe("tok-fetch");
    expect(fetchBody.data.platform).toBe("ios");
    expect(fetchBody.data.active).toBe(true);
    expect(Object.keys(fetchBody.data).sort()).toEqual(Object.keys(viaExpress.body.data).sort());
  });

  it("returns 200 when the same token is refreshed", async () => {
    await ctx.fetch(post(ctx.user, {platform: "ios", token: "tok-again"}));
    const res = await ctx.fetch(post(ctx.user, {platform: "ios", token: "tok-again"}));
    expect(res.status).toBe(200);
  });

  it("returns 401 without a token", async () => {
    const res = await ctx.fetch(post(undefined, {platform: "ios", token: "tok-anon"}));
    expect(res.status).toBe(401);
  });

  it("returns 400 for a missing token and an invalid platform", async () => {
    const noToken = await ctx.fetch(post(ctx.user, {platform: "ios"}));
    expect(noToken.status).toBe(400);
    const badPlatform = await ctx.fetch(post(ctx.user, {platform: "palm", token: "t"}));
    expect(badPlatform.status).toBe(400);
  });

  it("returns 409 when another user holds the token", async () => {
    await ctx.fetch(post(ctx.admin, {platform: "ios", token: "tok-shared"}));
    const res = await ctx.fetch(post(ctx.user, {platform: "ios", token: "tok-shared"}));
    expect(res.status).toBe(409);
  });

  it("lists only the caller's tokens and 401s anonymously", async () => {
    await ctx.fetch(post(ctx.user, {platform: "ios", token: "tok-mine"}));
    await ctx.fetch(post(ctx.admin, {platform: "web", token: "tok-theirs"}));
    const list = await ctx.fetch(
      new Request(`${ORIGIN}/comms/pushTokens`, {headers: {authorization: `Bearer ${ctx.user}`}})
    );
    expect(list.status).toBe(200);
    const body = (await list.json()) as {data: Array<{token: string}>; total: number};
    expect(body.total).toBe(1);
    expect(body.data[0].token).toBe("tok-mine");

    const anon = await ctx.fetch(new Request(`${ORIGIN}/comms/pushTokens`));
    expect(anon.status).toBe(401);
  });

  it("rejects an object-valued platform filter with 400", async () => {
    const res = await ctx.fetch(
      new Request(`${ORIGIN}/comms/pushTokens?platform[$ne]=ios`, {
        headers: {authorization: `Bearer ${ctx.user}`},
      })
    );
    expect(res.status).toBe(400);
  });

  it("deactivates an owned token with 204 and refuses another user's with 403", async () => {
    const created = await ctx.fetch(post(ctx.user, {platform: "ios", token: "tok-del"}));
    const id = ((await created.json()) as {data: {_id: string}}).data._id;
    const forbidden = await ctx.fetch(
      new Request(`${ORIGIN}/comms/pushTokens/${id}`, {
        headers: {authorization: `Bearer ${ctx.admin}`},
        method: "DELETE",
      })
    );
    expect(forbidden.status).toBe(403);
    const ok = await ctx.fetch(
      new Request(`${ORIGIN}/comms/pushTokens/${id}`, {
        headers: {authorization: `Bearer ${ctx.user}`},
        method: "DELETE",
      })
    );
    expect(ok.status).toBe(204);
  });
});

describe("comms dashboard over toFetch", () => {
  it("requires admin: 401 anonymous, 403 for a non-admin, 200 for an admin", async () => {
    const ctx = await build();
    const url = `${ORIGIN}/comms/messages`;
    expect((await ctx.fetch(new Request(url))).status).toBe(401);
    const asUser = await ctx.fetch(
      new Request(url, {headers: {authorization: `Bearer ${ctx.user}`}})
    );
    expect(asUser.status).toBe(403);
    const asAdmin = await ctx.fetch(
      new Request(url, {headers: {authorization: `Bearer ${ctx.admin}`}})
    );
    expect(asAdmin.status).toBe(200);
    const express = await request(ctx.express)
      .get("/comms/messages")
      .set("authorization", `Bearer ${ctx.admin}`);
    expect(express.status).toBe(200);
    expect(Object.keys((await asAdmin.json()) as object).sort()).toEqual(
      Object.keys(express.body).sort()
    );
  });
});

describe("comms route sources", () => {
  it.each(["commsDashboard.ts", "pushTokens.ts"])("%s defines routes with defineRoutes", (file) => {
    const source = readFileSync(join(__dirname, file), "utf8");
    expect(source.includes("defineRoutes")).toBe(true);
    expect(/\b(?:app|router)\.(?:get|post|put|patch|delete)\(/.test(source)).toBe(false);
    expect(source.includes("asyncHandler")).toBe(false);
  });
});
