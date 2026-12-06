import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {createServer, type Server} from "node:http";

import type {UserModel as UserModelType} from "./auth";
import {logger} from "./logger";
import {checkMongoDeployment} from "./mongoDiagnosis";
import {RealtimeApp} from "./realtime/realtimeApp";
import {TerrenoApp} from "./terrenoApp";
import {UserModel} from "./tests";

const typedUserModel = UserModel as unknown as UserModelType;

class FakeSocketServer {
  use(): void {}
  on(): void {}
  close(cb?: () => void): void {
    cb?.();
  }
}

const realtime = (): RealtimeApp =>
  new RealtimeApp({
    SocketServer: FakeSocketServer as unknown as NonNullable<
      ConstructorParameters<typeof RealtimeApp>[0]
    >["SocketServer"],
    startChangeStreamWatcher: (): void => {},
    tokenSecret: "test-secret",
  });

const standaloneErrors = (spy: ReturnType<typeof spyOn>): string[] =>
  spy.mock.calls
    .map((call: unknown[]) => String(call[0]))
    .filter((m: string) => m.includes("standalone server"));

describe("TerrenoApp Mongo deployment check", () => {
  const originalEnv = process.env;
  let errorSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      PORT: "0",
      REFRESH_TOKEN_SECRET: "test-refresh-secret",
      SESSION_SECRET: "test-session-secret",
      TOKEN_EXPIRES_IN: "1h",
      TOKEN_ISSUER: "test-issuer",
      TOKEN_SECRET: "test-secret",
    };
    errorSpy = spyOn(logger, "error").mockImplementation(() => logger);
  });

  let httpServer: Server | undefined;

  // Close the server a listening start() attached to, so no open handle leaks into later files.
  afterEach(async () => {
    process.env = originalEnv;
    errorSpy.mockRestore();
    const server = httpServer;
    httpServer = undefined;
    if (server?.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  const listeningServer = async (): Promise<Server> => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    httpServer = server;
    return server;
  };

  describe("standalone Mongo", () => {
    it("checkMongoDeployment reports no replica set", async () => {
      const result = await checkMongoDeployment();

      expect(result.isReplicaSet).toBe(false);
      expect(result.setName).toBeUndefined();
    });

    it("logs one standalone error when listening with RealtimeApp, and keeps starting", async () => {
      const app = new TerrenoApp({
        httpServer: await listeningServer(),
        skipListen: false,
        userModel: typedUserModel,
      }).register(realtime());
      app.start();
      await app.whenReady();

      const messages = standaloneErrors(errorSpy);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain(
        "is a standalone server, but sync and realtime need a replica set"
      );
      expect(messages[0]).toContain("terreno dev");
    });

    it("logs nothing when skipListen is true", async () => {
      const app = new TerrenoApp({skipListen: true, userModel: typedUserModel}).register(
        realtime()
      );
      app.start();
      await app.whenReady();

      expect(standaloneErrors(errorSpy)).toHaveLength(0);
    });
  });
});
