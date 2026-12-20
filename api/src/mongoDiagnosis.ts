import mongoose from "mongoose";

export const DEPLOYMENT_BASELINE_URL =
  "https://github.com/TerrenoLabs/terreno/blob/master/docs/explanation/deployment-baseline.md";

const PROBE_TIMEOUT_MS = 2000;

type MongoFailureKind = "standalone" | "wrongSetName" | "unreachable" | "unknown";

export interface MongoConnectionFailure {
  kind: MongoFailureKind;
  message: string;
}

export interface MongoDeployment {
  isReplicaSet: boolean;
  setName?: string;
}

const URI_PATTERN = /^mongodb:\/\/([^/?]*)(?:\/[^?]*)?(?:\?(.*))?$/;
// Greedy up to the last `@` of the authority, so a password holding an unescaped `@` is fully masked.
const URI_CREDENTIALS_PATTERN = /(mongodb(?:\+srv)?:\/\/)[^/?\s]*@/g;
const URI_QUERY_PATTERN = /(mongodb(?:\+srv)?:\/\/[^\s?]*)\?\S*/g;
// Options the unauthenticated probe needs to reach a TLS-only server; nothing secret.
const PROBE_OPTION_NAMES = [
  "tls",
  "ssl",
  "tlsAllowInvalidCertificates",
  "tlsAllowInvalidHostnames",
];

/**
 * Strips `user:pass@` and the query string (which can hold tlsCertificateKeyFilePassword,
 * authMechanismProperties and similar secrets) from any URI in the text.
 */
const maskCredentials = (text: string): string =>
  text.replace(URI_CREDENTIALS_PATTERN, "$1***@").replace(URI_QUERY_PATTERN, "$1?***");

const errorText = (error: unknown): string =>
  maskCredentials(error instanceof Error ? error.message : String(error));

export const describeStandaloneMongo = (hostPort: string): string =>
  `MongoDB at ${hostPort} is a standalone server, but sync and realtime need a replica set (a single node is enough). Run terreno dev to start one, or restart mongod with --replSet rs0 and run rs.initiate(). See ${DEPLOYMENT_BASELINE_URL}`;

const probeSetName = async (
  host: string,
  options: URLSearchParams
): Promise<{reachable: true; setName?: string} | {reachable: false}> => {
  const probeParams = new URLSearchParams({directConnection: "true"});
  for (const name of PROBE_OPTION_NAMES) {
    const value = options.get(name);
    if (value !== null) {
      probeParams.set(name, value);
    }
  }
  const client = new mongoose.mongo.MongoClient(`mongodb://${host}/?${probeParams.toString()}`, {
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
    try {
      await client.close();
    } catch {
      // A client that never connected can fail to close; the probe result already stands.
    }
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
    const authority = match[1];
    const host = authority.slice(authority.lastIndexOf("@") + 1).split(",")[0];
    const options = new URLSearchParams(match[2] ?? "");
    const requestedSet = options.get("replicaSet");
    const probe = await probeSetName(host, options);
    if (!probe.reachable) {
      return {
        kind: "unreachable",
        message: `Nothing is listening at ${host}. Run terreno dev to start MongoDB, or check the host and port in your connection string (${host}). See ${DEPLOYMENT_BASELINE_URL}`,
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
