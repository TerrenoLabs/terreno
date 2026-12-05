import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {readFileSync} from "node:fs";
import net from "node:net";
import path from "node:path";
import {logger} from "@terreno/api";
import {MongoMemoryReplSet, MongoMemoryServer} from "mongodb-memory-server";
import mongoose from "mongoose";
import {connectToMongoDB, resolveMongoDbName} from "./database";

const getFreePort = async (): Promise<number> => {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const {port} = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
};

describe("resolveMongoDbName", () => {
  it("returns the PR-specific database name", () => {
    expect(resolveMongoDbName("terreno-example-pr-869")).toBe("terreno-example-pr-869");
  });

  it("trims the configured database name", () => {
    expect(resolveMongoDbName("  terreno-example-pr-42  ")).toBe("terreno-example-pr-42");
  });

  it("does not override the database from MONGO_URI when unset", () => {
    expect(resolveMongoDbName()).toBeUndefined();
    expect(resolveMongoDbName("   ")).toBeUndefined();
  });
});

describe("connectToMongoDB failure diagnosis", () => {
  let standalone: MongoMemoryServer;
  let replSet: MongoMemoryReplSet;
  let originalUri: string | undefined;
  let originalMongoUri: string | undefined;
  let originalDbName: string | undefined;
  let errorSpy: ReturnType<typeof spyOn>;

  beforeAll(async () => {
    standalone = await MongoMemoryServer.create({instance: {ip: "127.0.0.1"}});
    replSet = await MongoMemoryReplSet.create({replSet: {count: 1, name: "rs0"}});
  }, 120_000);

  afterAll(async () => {
    await standalone?.stop();
    await replSet?.stop();
  }, 120_000);

  beforeEach(async () => {
    originalMongoUri = process.env.MONGO_URI;
    originalDbName = process.env.MONGO_DB_NAME;
    Reflect.deleteProperty(process.env, "MONGO_DB_NAME");
    // The preload already connected mongoose; connectToMongoDB returns early when connected.
    originalUri = (mongoose.connection.getClient() as unknown as {s: {url: string}}).s?.url;
    await mongoose.disconnect();
    errorSpy = spyOn(logger, "error").mockImplementation(() => logger);
  });

  afterEach(async () => {
    errorSpy.mockRestore();
    await mongoose.disconnect();
    if (originalMongoUri === undefined) {
      Reflect.deleteProperty(process.env, "MONGO_URI");
    } else {
      process.env.MONGO_URI = originalMongoUri;
    }
    if (originalDbName !== undefined) {
      process.env.MONGO_DB_NAME = originalDbName;
    }
    if (originalUri) {
      await mongoose.connect(originalUri);
    }
  });

  const loggedErrors = (): string[] =>
    errorSpy.mock.calls.map((call: unknown[]) => String(call[0]));

  // Runs connectToMongoDB and returns both what mongoose.connect rejected with and what
  // connectToMongoDB rejected with, so a test can prove the original error is rethrown.
  const connectAndCapture = async (): Promise<{caught: unknown; original: unknown}> => {
    const realConnect = mongoose.connect.bind(mongoose);
    let original: unknown;
    const connectSpy = spyOn(mongoose, "connect").mockImplementation((async (
      ...args: Parameters<typeof mongoose.connect>
    ) => {
      try {
        return await realConnect(...args);
      } catch (error) {
        original = error;
        throw error;
      }
    }) as typeof mongoose.connect);
    let caught: unknown;
    try {
      await connectToMongoDB();
    } catch (error) {
      caught = error;
    } finally {
      connectSpy.mockRestore();
    }
    return {caught, original};
  };

  it("logs 'Nothing is listening at' and rethrows when nothing listens on the port", async () => {
    const port = await getFreePort();
    process.env.MONGO_URI = `mongodb://127.0.0.1:${port}/terreno-example?serverSelectionTimeoutMS=1000`;

    const {caught, original} = await connectAndCapture();
    expect(original).toBeInstanceOf(Error);
    expect(caught).toBe(original);

    expect(loggedErrors().some((line) => line.includes("Nothing is listening at"))).toBe(true);
  }, 30_000);

  it("logs 'standalone server' when a replicaSet URI reaches a standalone mongod", async () => {
    const port = Number(new URL(standalone.getUri()).port);
    process.env.MONGO_URI = `mongodb://127.0.0.1:${port}/terreno-example?replicaSet=rs0&serverSelectionTimeoutMS=1000`;

    const {caught, original} = await connectAndCapture();
    expect(original).toBeInstanceOf(Error);
    expect(caught).toBe(original);

    expect(loggedErrors().some((line) => line.includes("standalone server"))).toBe(true);
  }, 30_000);

  it("resolves and logs no diagnosis against a reachable replica set", async () => {
    const port = Number(new URL(replSet.getUri()).port);
    process.env.MONGO_URI = `mongodb://127.0.0.1:${port}/terreno-example?replicaSet=rs0`;

    await connectToMongoDB();

    expect(mongoose.connection.readyState).toBe(1);
    const lines = loggedErrors();
    expect(lines.some((line) => line.includes("Nothing is listening at"))).toBe(false);
    expect(lines.some((line) => line.includes("standalone server"))).toBe(false);
  }, 30_000);
});

describe("example-backend README", () => {
  const readme = readFileSync(path.join(import.meta.dir, "../../README.md"), "utf8");

  it("does not tell the reader to run a standalone mongo container", () => {
    expect(readme).not.toContain("docker run -d -p 27017:27017 --name mongodb mongo");
  });

  it("offers the replica-set mongod command as the manual alternative", () => {
    expect(readme).toContain("--replSet");
    expect(readme).toContain("bun run dev");
  });
});
