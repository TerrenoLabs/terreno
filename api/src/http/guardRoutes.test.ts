// Loaded first: importing a fetch-core module before api.ts hits its import cycle.
import "../api";
import {describe, expect, it} from "bun:test";
import type express from "express";
import {APIError} from "../errors";
import {Permissions} from "../permissions";
import type {RegisteredUser} from "../types/register";
import {defineRoutes, type RouteInput} from "./defineRoutes";
import {guardRoutes} from "./guardRoutes";
import {toFetch} from "./toFetch";

const adminOnly: express.RequestHandler = (req, _res, next) => {
  if (!(req.user as {admin?: boolean} | undefined)?.admin) {
    next(new APIError({status: 403, title: "Admin access required"}));
    return;
  }
  next();
};

const buildTable = (): {
  calls: {count: number};
  handle: (input: RouteInput) => Promise<unknown>;
} => {
  const calls = {count: 0};
  const table = defineRoutes("/secrets", {
    "GET /": {
      handler: () => {
        calls.count += 1;
        return {ok: true};
      },
      permissions: [Permissions.IsAny],
    },
  });
  const guarded = guardRoutes(table, () => [adminOnly]);
  return {calls, handle: guarded.routes[0].handle};
};

const inputFor = (user: {admin: boolean} | undefined): RouteInput => ({
  headers: {},
  params: {},
  url: "http://localhost/guarded",
  user: user as unknown as RegisteredUser | undefined,
});

describe("guardRoutes", () => {
  it("refuses a caller the guard denies, without running the handler", async () => {
    const {calls, handle} = buildTable();
    await expect(handle(inputFor({admin: false}))).rejects.toMatchObject({status: 403});
    expect(calls.count).toBe(0);
  });

  it("runs the handler for a caller the guard allows", async () => {
    const {calls, handle} = buildTable();
    expect(await handle(inputFor({admin: true}))).toEqual({ok: true});
    expect(calls.count).toBe(1);
  });

  it("turns a guard that throws into a rejection", async () => {
    const table = defineRoutes("", {
      "GET /boom": {handler: () => ({ok: true}), permissions: [Permissions.IsAny]},
    });
    const guarded = guardRoutes(table, () => [
      async (): Promise<void> => {
        throw new APIError({status: 409, title: "Guard failed"});
      },
    ]);
    await expect(guarded.routes[0].handle(inputFor({admin: true}))).rejects.toMatchObject({
      status: 409,
    });
  });

  it("does not run the guard again for a request Express already guarded", async () => {
    const {calls, handle} = buildTable();
    const raw = {req: {}, res: {}} as unknown as RouteInput["raw"];
    expect(await handle({...inputFor({admin: false}), raw})).toEqual({ok: true});
    expect(calls.count).toBe(1);
  });

  it("answers 401 through toFetch for an anonymous caller, before the guard runs", async () => {
    const table = defineRoutes("/secrets", {
      "GET /": {handler: () => ({ok: true}), permissions: [Permissions.IsAny]},
    });
    const handler = toFetch(guardRoutes(table, () => [adminOnly]));
    // A route declared at "/" under a prefix answers the prefix with or without the slash.
    expect((await handler(new Request("http://localhost/secrets"))).status).toBe(401);
    expect((await handler(new Request("http://localhost/secrets/"))).status).toBe(401);
  });

  it("leaves an anonymous caller to the guard when authenticate is off", async () => {
    const table = defineRoutes("/secrets", {
      "GET /": {handler: () => ({ok: true}), permissions: [Permissions.IsAny]},
    });
    const handler = toFetch(guardRoutes(table, () => [adminOnly], {authenticate: false}));
    expect((await handler(new Request("http://localhost/secrets"))).status).toBe(403);
  });
});
