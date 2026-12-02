import mongoose from "mongoose";

export const DEPLOYMENT_BASELINE_URL =
  "https://github.com/TerrenoLabs/terreno/blob/master/docs/explanation/deployment-baseline.md";

const PROBE_TIMEOUT_MS = 2000;

export type MongoFailureKind = "standalone" | "wrongSetName" | "unreachable" | "unknown";

export interface MongoConnectionFailure {
  kind: MongoFailureKind;
  message: string;
}

export interface MongoDeployment {
  isReplicaSet: boolean;
  setName?: string;
}

const URI_PATTERN = /^mongodb:\/\/(?:[^@/]*@)?([^/?]+)(?:\/[^?]*)?(?:\?(.*))?$/;
const URI_CREDENTIALS_PATTERN = /(mongodb(?:\+srv)?:\/\/)[^@/\s]*@/g;

/** Replaces any `user:pass@` in a URI (or text containing one) with `***@`. */
const maskCredentials = (text: string): string => text.replace(URI_CREDENTIALS_PATTERN, "$1***@");

const errorText = (error: unknown): string =>
  maskCredentials(error instanceof Error ? error.message : String(error));

export const describeStandaloneMongo = (hostPort: string): string =>
  `MongoDB at ${hostPort} is a standalone server, but sync and realtime need a replica set (a single node is enough). Run terreno dev to start one, or restart mongod with --replSet rs0 and run rs.initiate(). See ${DEPLOYMENT_BASELINE_URL}`;

const probeSetName = async (
  host: string
): Promise<{reachable: true; setName?: string} | {reachable: false}> => {
  const client = new mongoose.mongo.MongoClient(`mongodb://${host}/?directConnection=true`, {
    connectTimeoutMS: PROBE_TIMEOUT_MS,
    serverSelectionTimeoutMS: PROBE_TIMEOUT_MS,
  });
  try {
    await client.connect();
    const hello = await client.db("admin").command({hello: 1});
    return {
      reachable: true,
      setName: typeof hello.setName === "string" ? hello.setName : undefined,
    };
  } catch {
    return {reachable: false};
  } finally {
    await client.close().catch(() => undefined);
  }
};

/**
 * Explains why a Mongo connection failed, in one message that names the cause and the fix.
 * Probes the server directly (2 s timeout). Never throws and never includes credentials.
 */
export const describeMongoConnectionFailure = async ({
  uri,
  error,
}: {
  uri: string;
  error: unknown;
}): Promise<MongoConnectionFailure> => {
  const unknown = (): MongoConnectionFailure => ({
    kind: "unknown",
    message: `Could not connect to MongoDB: ${errorText(error)}`,
  });
  try {
    const match = URI_PATTERN.exec(uri);
    if (!match) {
      return unknown();
    }
    const host = match[1].split(",")[0];
    const requestedSet = new URLSearchParams(match[2] ?? "").get("replicaSet");
    const probe = await probeSetName(host);
    if (!probe.reachable) {
      return {
        kind: "unreachable",
        message: `Nothing is listening at ${host}. Run terreno dev to start MongoDB, or check the host and port in your connection string (${maskCredentials(uri)}). See ${DEPLOYMENT_BASELINE_URL}`,
      };
    }
    if (!probe.setName) {
      return {kind: "standalone", message: describeStandaloneMongo(host)};
    }
    if (requestedSet && requestedSet !== probe.setName) {
      return {
        kind: "wrongSetName",
        message: `MongoDB at ${host} is replica set "${probe.setName}", but the connection string asks for "${requestedSet}". Change replicaSet=${requestedSet} to replicaSet=${probe.setName} in your connection string. See ${DEPLOYMENT_BASELINE_URL}`,
      };
    }
    return unknown();
  } catch {
    return unknown();
  }
};

/** Reads whether the server behind the current mongoose connection is a replica set member. */
export const checkMongoDeployment = async (): Promise<MongoDeployment> => {
  const db = mongoose.connection.db;
  if (!db) {
    return {isReplicaSet: false};
  }
  const hello = await db.admin().command({hello: 1});
  const setName = typeof hello.setName === "string" ? hello.setName : undefined;
  return setName ? {isReplicaSet: true, setName} : {isReplicaSet: false};
};
