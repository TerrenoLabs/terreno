import {afterAll, beforeAll, describe, expect, it} from "bun:test";
import net from "node:net";
import {MongoMemoryReplSet, MongoMemoryServer} from "mongodb-memory-server";

import {
  checkMongoDeployment,
  DEPLOYMENT_BASELINE_URL,
  describeMongoConnectionFailure,
} from "./mongoDiagnosis";

const DOCS_URL =
  "https://github.com/TerrenoLabs/terreno/blob/master/docs/explanation/deployment-baseline.md";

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

describe("mongoDiagnosis", () => {
  let standalone: MongoMemoryServer;
  let replSet: MongoMemoryReplSet;
  let standalonePort: number;

  beforeAll(async () => {
    standalone = await MongoMemoryServer.create({instance: {ip: "127.0.0.1"}});
    replSet = await MongoMemoryReplSet.create({
      replSet: {count: 1, name: "rs0"},
    });
    standalonePort = Number(new URL(standalone.getUri()).port);
  }, 120_000);

  afterAll(async () => {
    await standalone?.stop();
    await replSet?.stop();
  }, 120_000);

  it("exports the deployment baseline URL constant", () => {
    expect(DEPLOYMENT_BASELINE_URL).toBe(DOCS_URL);
  });

  describe("describeMongoConnectionFailure", () => {
    it("reports a standalone server reached with a replicaSet URI", async () => {
      const uri = `mongodb://127.0.0.1:${standalonePort}/app?replicaSet=rs0`;
      const result = await describeMongoConnectionFailure({
        error: new Error("Server selection timed out"),
        uri,
      });

      expect(result.kind).toBe("standalone");
      expect(result.message).toBe(
        `MongoDB at 127.0.0.1:${standalonePort} is a standalone server, but sync and realtime need a replica set (a single node is enough). Run terreno dev to start one, or restart mongod with --replSet rs0 and run rs.initiate(). See ${DOCS_URL}`
      );
    });

    it("reports a wrong replica set name with both names", async () => {
      const port = Number(new URL(replSet.getUri()).port);
      const result = await describeMongoConnectionFailure({
        error: new Error("Server selection timed out"),
        uri: `mongodb://127.0.0.1:${port}/app?replicaSet=other`,
      });

      expect(result.kind).toBe("wrongSetName");
      expect(result.message).toContain('"rs0"');
      expect(result.message).toContain('"other"');
    });

    it("reports nothing listening on a free port", async () => {
      const port = await getFreePort();
      const result = await describeMongoConnectionFailure({
        error: new Error("connect ECONNREFUSED"),
        uri: `mongodb://127.0.0.1:${port}/app?replicaSet=rs0`,
      });

      expect(result.kind).toBe("unreachable");
      expect(result.message).toContain(`Nothing is listening at 127.0.0.1:${port}`);
      expect(result.message).toContain("terreno dev");
    });

    it("masks credentials in the message", async () => {
      const port = await getFreePort();
      const result = await describeMongoConnectionFailure({
        error: new Error("connect ECONNREFUSED"),
        uri: `mongodb://alice:secret@127.0.0.1:${port}/app`,
      });

      expect(result.message).not.toContain("secret");
      expect(result.message).not.toContain("alice");
    });

    it("leaks no query-string secret or '@'-bearing password fragment", async () => {
      const port = await getFreePort();
      const result = await describeMongoConnectionFailure({
        error: new Error("connect ECONNREFUSED"),
        uri: `mongodb://u:p@ss@127.0.0.1:${port}/app?tlsCertificateKeyFilePassword=hunter2`,
      });

      expect(result.kind).toBe("unreachable");
      expect(result.message).toContain(`Nothing is listening at 127.0.0.1:${port}`);
      expect(result.message).not.toContain("hunter2");
      expect(result.message).not.toContain("ss@");
      expect(result.message).not.toContain("p@");
    });

    it("masks query-string secrets in the original error text", async () => {
      const result = await describeMongoConnectionFailure({
        error: new Error("bad uri mongodb://h/app?tlsCertificateKeyFilePassword=hunter2 here"),
        uri: "not a uri at all",
      });

      expect(result.message).not.toContain("hunter2");
    });

    it("masks credentials that appear in the original error text", async () => {
      const result = await describeMongoConnectionFailure({
        error: new Error("bad uri mongodb://alice:secret@host/app"),
        uri: "not a uri at all",
      });

      expect(result.message).not.toContain("secret");
    });

    it("returns unknown with the original error text for a malformed URI", async () => {
      const result = await describeMongoConnectionFailure({
        error: new Error("Invalid scheme, expected connection string to start with mongodb://"),
        uri: "http://not-mongo",
      });

      expect(result.kind).toBe("unknown");
      expect(result.message).toContain(
        "Invalid scheme, expected connection string to start with mongodb://"
      );
    });

    it("never throws for a non-Error error value", async () => {
      const result = await describeMongoConnectionFailure({error: "plain string", uri: "nope"});

      expect(result.kind).toBe("unknown");
      expect(result.message).toContain("plain string");
    });
  });

  describe("checkMongoDeployment", () => {
    it("is exported as a function", () => {
      expect(typeof checkMongoDeployment).toBe("function");
    });
  });
});
