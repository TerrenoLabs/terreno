import {createServer, type Server} from "node:http";
import type express from "express";
import supertest from "supertest";
import type TestAgent from "supertest/lib/agent";

export interface AuthUserCredentials {
  email: string;
  password: string;
  headers?: Record<string, string>;
}

export interface AuthAsUserOptions {
  loginPath?: string;
  tokenPath?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

/**
 * What an agent sends its requests to. A URL (a served app) is used as is. An app gets one server
 * on 127.0.0.1 that stays up for the agent's lifetime, so requests in flight at the same time
 * share it. supertest closes a server it started after each request, which would end the other
 * requests mid-flight; this server is already listening, so supertest never closes it, and it is
 * unref'd so it does not hold the process open.
 */
const listenOnLoopback = async (app: express.Application): Promise<Server> => {
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  server.unref();
  return server;
};

/**
 * Logs in via POST /auth/login (by default) and returns a supertest agent with Bearer auth.
 * `app` may be an Express app or the URL of one that is already being served.
 */
export const authAsUser = async (
  app: express.Application | string,
  credentials: AuthUserCredentials,
  options: AuthAsUserOptions = {}
): Promise<TestAgent> => {
  const loginPath = options.loginPath ?? "/auth/login";
  const tokenPath = options.tokenPath ?? "data.token";
  const timeoutMs = options.timeoutMs ?? 5000;

  const agent = supertest.agent(typeof app === "string" ? app : await listenOnLoopback(app));
  const request = agent.post(loginPath).send({
    email: credentials.email,
    password: credentials.password,
  });

  if (timeoutMs > 0) {
    request.timeout(timeoutMs);
  }

  const res = await request.expect(200);
  const token = tokenPath.split(".").reduce<unknown>((value, key) => {
    if (value && typeof value === "object" && key in (value as Record<string, unknown>)) {
      return (value as Record<string, unknown>)[key];
    }
    return undefined;
  }, res.body);

  if (typeof token !== "string" || !token) {
    throw new Error(`authAsUser: expected string token at response path "${tokenPath}"`);
  }

  const headers = {...options.headers, ...credentials.headers};
  await agent.set("authorization", `Bearer ${token}`);
  for (const [key, value] of Object.entries(headers)) {
    await agent.set(key, value);
  }

  return agent;
};
