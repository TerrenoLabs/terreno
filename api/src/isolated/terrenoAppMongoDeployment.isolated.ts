/**
 * Isolated because `useMongoTopology` swaps the default mongoose connection to an in-memory
 * replica set for this process, which would race other suites sharing a test shard.
 */
import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {createServer, type Server} from "node:http";
import mongoose from "mongoose";

import type {UserModel as UserModelType} from "../auth";
import {logger} from "../logger";
import {checkMongoDeployment} from "../mongoDiagnosis";
import {RealtimeApp} from "../realtime/realtimeApp";
import {TerrenoApp} from "../terrenoApp";
import {UserModel} from "../tests";
import {useMongoTopology} from "../tests/mongoTopology";

useMongoTopology({topology: "replicaSet"});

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

describe("TerrenoApp Mongo deployment check on a replica set", () => {
  const originalEnv = process.env;
  let errorSpy: ReturnType<typeof spyOn>;
  let httpServer: Server | undefined;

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

  // Close the server start() attached to, so the process exits cleanly.
  afterEach(async () => {
    process.env = originalEnv;
    errorSpy.mockRestore();
    const server = httpServer;
    httpServer = undefined;
    if (server?.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("checkMongoDeployment reports the set name", async () => {
    const hello = await mongoose.connection.db?.admin().command({hello: 1});

    const result = await checkMongoDeployment();

    expect(result.isReplicaSet).toBe(true);
    expect(result.setName).toBe(hello?.setName);
    expect(result.setName).toBeTruthy();
  });

  it("logs no standalone error", async () => {
    httpServer = createServer();
    const server = httpServer;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const app = new TerrenoApp({
      httpServer: server,
      skipListen: false,
      userModel: typedUserModel,
    }).register(realtime());
    app.start();
    await app.whenReady();

    const messages = errorSpy.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .filter((m: string) => m.includes("standalone server"));
    expect(messages).toHaveLength(0);
  });
});
