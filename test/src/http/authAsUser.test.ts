import {describe, expect, it} from "bun:test";
import type {AddressInfo} from "node:net";
import express from "express";

import {authAsUser} from "./authAsUser";
import {getBaseServer} from "./getBaseServer";

describe("authAsUser", () => {
  it("returns an agent with Bearer authorization after login", async () => {
    const app = getBaseServer();
    app.use(express.json());
    app.post("/auth/login", (req, res) => {
      const {email, password} = req.body as {email?: string; password?: string};
      if (email === "user@test.com" && password === "secret") {
        res.json({data: {token: "test-token-123"}});
        return;
      }
      res.status(401).json({error: "Invalid credentials"});
    });
    app.get("/protected", (req, res) => {
      res.json({authorization: req.headers.authorization});
    });

    const agent = await authAsUser(app, {email: "user@test.com", password: "secret"});
    const response = await agent.get("/protected").expect(200);

    expect(response.body.authorization).toBe("Bearer test-token-123");
  });

  it("throws when the login response does not include a token", async () => {
    const app = getBaseServer();
    app.use(express.json());
    app.post("/auth/login", (_req, res) => {
      res.json({data: {}});
    });

    await expect(authAsUser(app, {email: "user@test.com", password: "secret"})).rejects.toThrow(
      'authAsUser: expected string token at response path "data.token"'
    );
  });

  it("keeps a request open after another request on the same agent finishes", async () => {
    const app = getBaseServer();
    app.use(express.json());
    app.post("/auth/login", (_req, res) => {
      res.json({data: {token: "t"}});
    });
    let secondArrived: () => void = () => {};
    const secondGate = new Promise<void>((resolve) => {
      secondArrived = resolve;
    });
    let firstReceived: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => {
      firstReceived = resolve;
    });
    app.get("/first", async (_req, res) => {
      await secondGate;
      res.json({ok: "first"});
    });
    app.get("/second", async (_req, res) => {
      secondArrived();
      await firstGate;
      res.json({ok: "second"});
    });

    const agent = await authAsUser(app, {email: "a@test.com", password: "p"});
    const [first, second] = await Promise.all([
      agent.get("/first").then((res) => {
        firstReceived();
        return res;
      }),
      agent.get("/second").timeout(2000),
    ]);

    expect(first.body).toEqual({ok: "first"});
    expect(second.body).toEqual({ok: "second"});
  });

  it("logs in against the URL of an app that is already being served", async () => {
    const app = getBaseServer();
    app.use(express.json());
    app.post("/auth/login", (_req, res) => {
      res.json({data: {token: "served-token"}});
    });
    app.get("/protected", (req, res) => {
      res.json({authorization: req.headers.authorization});
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    try {
      const {port} = server.address() as AddressInfo;
      const agent = await authAsUser(`http://127.0.0.1:${port}`, {
        email: "a@test.com",
        password: "p",
      });
      const response = await agent.get("/protected").expect(200);

      expect(response.body.authorization).toBe("Bearer served-token");
    } finally {
      server.close();
    }
  });
});
